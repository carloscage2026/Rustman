use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use nsh_core::prelude::*;
use tokio_util::sync::CancellationToken;

use super::cookies::{self, Jar};
use super::runtime;
use super::transport::{self, Failure};

const DEFAULT_MAX_BODY_BYTES: usize = 100 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS: u32 = 20;

/// One header line.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct HttpHeader {
    pub name: String,
    pub value: String,
}

/// A request for `HttpEngine.execute`.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct HttpRequestInit {
    /// Identifies the request for `HttpEngine.cancel`.
    pub request_id: String,
    pub method: String,
    pub url: String,
    pub headers: Vec<HttpHeader>,
    /// Follow 3xx responses that have a `Location`, or return them as they are.
    pub follow_redirects: bool,
    /// Redirects to follow at most (default 20).
    pub max_redirects: Option<u32>,
    /// Limit for the whole exchange (redirects and body included) in ms; none or 0: no limit.
    pub timeout_ms: Option<f64>,
    /// The cookie jar the request reads and writes; none: only the request's own `Cookie` header.
    pub jar_id: Option<String>,
    /// Largest body to accept, as received and as decoded (default 100 MiB).
    pub max_body_bytes: Option<f64>,
    /// Add the default `Accept` (any type), `Accept-Encoding` (gzip, deflate, br) and `User-Agent` (Rustman) headers the request lacks (default true).
    pub default_headers: Option<bool>,
    /// Request-dependent auth as JSON (`{ "type": "digest" | "awsv4" | "hawk" | "oauth1", ... }`), signed per hop to the request's origin.
    pub auth_json: Option<String>,
}

/// Phases of the final hop, in ms.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct HttpTimings {
    /// Name resolution, when a new connection was made.
    pub dns_ms: Option<f64>,
    /// TCP, TLS and proxy setup of a new connection, after DNS.
    pub connect_ms: Option<f64>,
    /// From the connection being ready to the response headers: sending the request and the server's work.
    pub ttfb_ms: f64,
    /// Reading the body.
    pub download_ms: f64,
    /// The whole exchange, redirects included.
    pub total_ms: f64,
    /// The final hop used a pooled connection.
    pub reused_connection: bool,
}

/// A redirect the request followed: its status and the URL that answered with it.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct HttpRedirect {
    pub status: u32,
    pub url: String,
}

/// The final response of `HttpEngine.execute`.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct HttpResponseOut {
    pub status: u32,
    pub status_text: String,
    /// The URL of the final hop.
    pub url: String,
    pub redirected: bool,
    pub redirects: Vec<HttpRedirect>,
    /// `HTTP/1.1`, `HTTP/2`, ...
    pub http_version: String,
    /// Header lines as received, names in lowercase; each `Set-Cookie` is its own line.
    pub headers: Vec<HttpHeader>,
    /// The body, decoded per `Content-Encoding`.
    pub body: Vec<u8>,
    /// Body bytes as received, before decoding.
    pub wire_bytes: f64,
    pub timings: HttpTimings,
}

/// A cookie of a jar.
#[derive(Debug, Clone, Default, PartialEq, JsObject)]
pub struct HttpCookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    /// Sent to `domain` only (the cookie had no `Domain` attribute).
    pub host_only: bool,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    pub same_site: Option<String>,
    /// Unix time in ms; none: a session cookie.
    pub expires_ms: Option<f64>,
}

impl From<transport::Output> for HttpResponseOut {
    fn from(out: transport::Output) -> Self {
        HttpResponseOut {
            status: u32::from(out.status),
            status_text: out.status_text,
            url: out.url,
            redirected: !out.redirects.is_empty(),
            redirects: out
                .redirects
                .into_iter()
                .map(|(status, url)| HttpRedirect { status: u32::from(status), url })
                .collect(),
            http_version: out.version,
            headers: out
                .headers
                .into_iter()
                .map(|(name, value)| HttpHeader { name, value })
                .collect(),
            body: out.body,
            wire_bytes: out.wire_bytes as f64,
            timings: HttpTimings {
                dns_ms: out.timings.dns_ms,
                connect_ms: out.timings.connect_ms,
                ttfb_ms: out.timings.ttfb_ms,
                download_ms: out.timings.download_ms,
                total_ms: out.timings.total_ms,
                reused_connection: out.timings.reused,
            },
        }
    }
}

fn to_js_error(failure: Failure) -> JsError {
    match failure {
        Failure::Aborted => JsError::Error("Request cancelled.".into()).with_code("ERR_ABORTED"),
        Failure::Timeout(ms) => {
            JsError::Error(format!("Request timed out after {ms} ms.")).with_code("ETIMEDOUT")
        }
        Failure::AccessDenied(url) => JsError::access_denied(
            format!("Requests to \"{url}\" are not granted by capabilities.network in nsh.json"),
            "network",
            url,
        ),
        Failure::InvalidUrl(message) => JsError::Error(message).with_code("ERR_INVALID_URL"),
        Failure::InvalidHeader(message) => JsError::Error(message).with_code("ERR_INVALID_HEADER"),
        Failure::TooManyRedirects(max) => {
            JsError::Error(format!("Too many redirects (more than {max})."))
                .with_code("ERR_TOO_MANY_REDIRECTS")
        }
        Failure::BodyTooLarge(max) => JsError::Error(format!(
            "The response body is larger than the {} MiB limit.",
            max / (1024 * 1024)
        ))
        .with_code("ERR_BODY_TOO_LARGE"),
        Failure::Network(message) => JsError::Error(message).with_code("ENETWORK"),
        Failure::Auth(message) => JsError::Error(message).with_code("ERR_AUTH"),
    }
}

/// Running requests by id, with the call that registered them (a later call
/// with the same id replaces the entry; only its own call removes it).
static RUNNING: LazyLock<Mutex<HashMap<String, (u64, CancellationToken)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT_CALL: AtomicU64 = AtomicU64::new(1);

fn running() -> MutexGuard<'static, HashMap<String, (u64, CancellationToken)>> {
    RUNNING.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn jar(id: &str) -> Result<Jar, JsError> {
    cookies::get(id).ok_or_else(|| {
        JsError::Error(format!("Unknown cookie jar \"{id}\"")).with_code("ERR_INVALID_ARG_VALUE")
    })
}

/// Rustman's HTTP engine: requests on the extension's own runtime, with cookie jars and timings.
#[module]
pub struct HttpEngine;

#[module]
impl HttpEngine {
    /// Sends `init` with `body` and resolves with the final response. Rejects with an error whose `code` is `ERR_ABORTED` (cancelled), `ETIMEDOUT`, `ERR_ACCESS_DENIED`, `ERR_INVALID_URL`, `ERR_INVALID_HEADER`, `ERR_TOO_MANY_REDIRECTS`, `ERR_BODY_TOO_LARGE` or `ENETWORK`.
    pub async fn execute(
        init: HttpRequestInit,
        body: Option<Vec<u8>>,
        sys: System,
    ) -> Result<HttpResponseOut, JsError> {
        let client = runtime::shared_client().map_err(JsError::Error)?;
        let cookie_jar = match init.jar_id.as_deref() {
            Some(id) => Some(jar(id)?),
            None => None,
        };
        let auth = match init.auth_json.as_deref().filter(|j| !j.trim().is_empty()) {
            Some(json) => Some(
                serde_json::from_str::<crate::auth::dynamic::DynamicAuth>(json).map_err(|e| {
                    JsError::Error(format!("Invalid auth: {e}")).with_code("ERR_INVALID_ARG_VALUE")
                })?,
            ),
            None => None,
        };
        let request_id = init.request_id;
        let input = transport::Input {
            method: init.method,
            url: init.url,
            headers: init.headers.into_iter().map(|h| (h.name, h.value)).collect(),
            body: body.map(bytes::Bytes::from),
            follow_redirects: init.follow_redirects,
            max_redirects: init.max_redirects.unwrap_or(DEFAULT_MAX_REDIRECTS),
            timeout: init
                .timeout_ms
                .filter(|ms| ms.is_finite() && *ms > 0.0)
                .map(|ms| Duration::from_millis(ms as u64)),
            jar: cookie_jar,
            max_body_bytes: init
                .max_body_bytes
                .filter(|b| b.is_finite() && *b > 0.0)
                .map(|b| b as usize)
                .unwrap_or(DEFAULT_MAX_BODY_BYTES),
            default_headers: init.default_headers.unwrap_or(true),
            auth,
        };

        let token = CancellationToken::new();
        let call = NEXT_CALL.fetch_add(1, Ordering::Relaxed);
        running().insert(request_id.clone(), (call, token.clone()));
        let access = sys.access.clone();
        let allow: transport::AllowFn = Arc::new(move |method, url| access.allows_http(method, url));
        let handle = runtime::runtime().spawn(transport::send(client, allow, input, token));
        let joined = handle.await;
        {
            let mut map = running();
            if map.get(&request_id).is_some_and(|(registered, _)| *registered == call) {
                map.remove(&request_id);
            }
        }
        match joined {
            Ok(Ok(out)) => Ok(out.into()),
            Ok(Err(failure)) => Err(to_js_error(failure)),
            Err(e) => Err(JsError::Error(format!("The HTTP task failed: {e}"))),
        }
    }

    /// Cancels request `requestId`; returns whether it was running.
    pub fn cancel(request_id: String) -> bool {
        match running().get(&request_id) {
            Some((_, token)) => {
                token.cancel();
                true
            }
            None => false,
        }
    }

    /// Makes a cookie jar (a copy of jar `copyFrom` when given) and returns its id.
    pub async fn create_jar(copy_from: Option<String>) -> Result<String, JsError> {
        cookies::create(copy_from.as_deref()).map_err(JsError::Error)
    }

    /// Forgets jar `jarId`; the `workspace` jar is emptied instead.
    pub async fn drop_jar(jar_id: String) -> Result<bool, JsError> {
        Ok(cookies::drop_jar(&jar_id))
    }

    /// The jar's unexpired cookies, sorted by domain, path and name.
    pub async fn list_cookies(jar_id: String) -> Result<Vec<HttpCookie>, JsError> {
        Ok(cookies::list(&jar(&jar_id)?)
            .into_iter()
            .map(|c| HttpCookie {
                name: c.name,
                value: c.value,
                domain: c.domain,
                host_only: c.host_only,
                path: c.path,
                secure: c.secure,
                http_only: c.http_only,
                same_site: c.same_site,
                expires_ms: c.expires_ms,
            })
            .collect())
    }

    /// Stores `setCookie` (a `Set-Cookie` header value) as if `url` had sent it.
    pub async fn set_cookie(jar_id: String, url: String, set_cookie: String) -> Result<(), JsError> {
        cookies::set(&jar(&jar_id)?, &url, &set_cookie).map_err(JsError::Error)
    }

    /// Deletes one cookie; returns whether it existed.
    pub async fn delete_cookie(
        jar_id: String,
        domain: String,
        path: String,
        name: String,
    ) -> Result<bool, JsError> {
        Ok(cookies::remove(&jar(&jar_id)?, &domain, &path, &name))
    }

    /// Deletes every cookie of the jar, or those of `domain`; returns how many.
    pub async fn clear_cookies(jar_id: String, domain: Option<String>) -> Result<u32, JsError> {
        Ok(cookies::clear(&jar(&jar_id)?, domain.as_deref()))
    }

    /// The jar as JSON (session cookies included, expired ones left out).
    pub async fn export_jar(jar_id: String) -> Result<String, JsError> {
        cookies::export_json(&jar(&jar_id)?).map_err(JsError::Error)
    }

    /// Replaces the jar's cookies with those of `json` (from `exportJar`); returns how many it holds.
    pub async fn import_jar(jar_id: String, json: String) -> Result<u32, JsError> {
        cookies::import_json(&jar(&jar_id)?, &json).map_err(JsError::Error)
    }

    /// The `Cookie` header value the jar sends to `url` (`ws:` and `wss:` match as `http:` and `https:`).
    pub async fn cookie_header(jar_id: String, url: String) -> Result<String, JsError> {
        cookies::header_for(&jar(&jar_id)?, &url).map_err(JsError::Error)
    }
}
