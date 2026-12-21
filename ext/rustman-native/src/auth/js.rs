use std::time::Duration;

use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

use super::dynamic::{self, DynamicAuth};
use super::jwt::{self, JwtConfig};
use super::loopback;
use crate::http::runtime::runtime;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct JwtInput {
    algorithm: String,
    secret: String,
    secret_base64: bool,
    private_key: String,
    header: String,
    payload: String,
    auto_iat: bool,
    expires_in: u64,
    auto_jti: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct SignRequest {
    method: String,
    url: String,
    headers: Vec<(String, String)>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct SignOutput {
    headers: Vec<(String, String)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_text: Option<String>,
}

/// The listener `OAuthCallback.start` opened.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct CallbackListener {
    pub id: String,
    pub port: u32,
}

/// JWT generation and request signing outside the HTTP engine.
#[module]
pub struct AuthSigner;

#[module]
impl AuthSigner {
    /// A signed JWT for `configJson` (`{ algorithm, secret, secretBase64, privateKey, header, payload, autoIat, expiresIn, autoJti }`).
    pub async fn jwt(config_json: String) -> Result<String, JsError> {
        let input: JwtInput = serde_json::from_str(&config_json)
            .map_err(|e| JsError::Error(format!("Invalid JWT settings: {e}")))?;
        blocking(move || {
            jwt::token(&JwtConfig {
                algorithm: input.algorithm,
                secret: input.secret,
                secret_base64: input.secret_base64,
                private_key: input.private_key,
                header: input.header,
                payload: input.payload,
                auto_iat: input.auto_iat,
                expires_in: input.expires_in,
                auto_jti: input.auto_jti,
                now: 0,
            })
        })
        .await
        .map_err(|e| JsError::Error(e.to_string()))?
        .map_err(|e| JsError::Error(e).with_code("ERR_AUTH"))
    }

    /// Signs a request with AWS SigV4, Hawk or OAuth 1.0a for the system network stack (`authJson` as for `HttpEngine`; `requestJson`: `{ method, url, headers: [[name, value]] }`). Returns `{ headers, url?, bodyText? }` as JSON.
    pub async fn sign(auth_json: String, request_json: String, body: Option<Vec<u8>>) -> Result<String, JsError> {
        let auth: DynamicAuth = serde_json::from_str(&auth_json)
            .map_err(|e| JsError::Error(format!("Invalid auth: {e}")))?;
        let req: SignRequest = serde_json::from_str(&request_json)
            .map_err(|e| JsError::Error(format!("Invalid request: {e}")))?;
        let url = url::Url::parse(&req.url).map_err(|e| JsError::Error(format!("Invalid URL: {e}")))?;
        let signed = dynamic::sign(&auth, &req.method, &url, &req.headers, body.as_deref())
            .map_err(|e| JsError::Error(e).with_code("ERR_AUTH"))?;
        let out = SignOutput {
            headers: signed.headers,
            url: signed.url.map(|u| u.to_string()),
            body_text: signed.body.map(|b| String::from_utf8_lossy(&b).into_owned()),
        };
        serde_json::to_string(&out).map_err(|e| JsError::Error(e.to_string()))
    }
}

/// Loopback listeners for OAuth 2.0 redirects.
#[module]
pub struct OAuthCallback;

#[module]
impl OAuthCallback {
    /// Listens on `127.0.0.1:port` (0: any free port) for one request to `path`, for at most `timeoutMs`.
    pub async fn start(port: u32, path: String, timeout_ms: f64) -> Result<CallbackListener, JsError> {
        let port = u16::try_from(port).map_err(|_| JsError::Error(format!("Invalid port {port}")))?;
        let timeout = Duration::from_millis(if timeout_ms.is_finite() && timeout_ms > 0.0 { timeout_ms as u64 } else { 300_000 });
        let handle = runtime().spawn(async move { loopback::start(port, path, timeout).await });
        let (id, bound) = handle
            .await
            .map_err(|e| JsError::Error(e.to_string()))?
            .map_err(JsError::Error)?;
        Ok(CallbackListener { id, port: u32::from(bound) })
    }

    /// The full redirect URL the browser requested (with `code` and `state`).
    pub async fn wait(id: String) -> Result<String, JsError> {
        runtime()
            .spawn(async move { loopback::wait(&id).await })
            .await
            .map_err(|e| JsError::Error(e.to_string()))?
            .map_err(JsError::Error)
    }

    /// Stops listener `id`; returns whether it was waiting.
    pub fn cancel(id: String) -> bool {
        loopback::cancel(&id)
    }
}
