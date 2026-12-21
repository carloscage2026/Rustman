//! Auth that depends on the final request (Digest, AWS SigV4, Hawk, OAuth
//! 1.0a): signed by the transport for every hop to the original origin, so
//! the signature covers the body as sent.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

use serde::Deserialize;
use url::Url;

use super::digest::{self, Challenge};
use super::hawk::{self, HawkCredentials, HawkOptions};
use super::oauth1::{self, OAuth1Config};
use super::sigv4::{self, Credentials, SignInput};
use super::util::now_unix;

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DigestSpec {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AwsSpec {
    pub access_key: String,
    pub secret_key: String,
    pub session_token: String,
    pub region: String,
    pub service: String,
    /// Sign `UNSIGNED-PAYLOAD` instead of the body's hash.
    pub unsigned_payload: bool,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HawkSpec {
    pub id: String,
    pub key: String,
    pub algorithm: String,
    pub ext: String,
    pub app: String,
    pub dlg: String,
    pub include_payload_hash: bool,
    pub timestamp: Option<u64>,
    pub nonce: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OAuth1Spec {
    pub consumer_key: String,
    pub consumer_secret: String,
    pub token: String,
    pub token_secret: String,
    pub signature_method: String,
    pub private_key: String,
    pub realm: String,
    pub callback: String,
    pub verifier: String,
    pub version: String,
    /// `header` (default), `query` or `body` (form bodies only).
    pub add_params_to: String,
    pub include_body_hash: bool,
    pub timestamp: Option<u64>,
    pub nonce: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum DynamicAuth {
    Digest(DigestSpec),
    Awsv4(AwsSpec),
    Hawk(HawkSpec),
    Oauth1(OAuth1Spec),
}

/// A request after signing: headers to set (replacing same-named ones), and
/// the URL and body when OAuth 1.0a parameters went there.
#[derive(Debug, Clone, Default)]
pub struct Signed {
    pub headers: Vec<(String, String)>,
    pub url: Option<Url>,
    pub body: Option<Vec<u8>>,
}

fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(n, _)| n.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

fn is_form(headers: &[(String, String)]) -> bool {
    header(headers, "content-type").is_some_and(|ct| {
        ct.to_ascii_lowercase()
            .starts_with("application/x-www-form-urlencoded")
    })
}

/// Signs with AWS SigV4, Hawk or OAuth 1.0a. `body` is `None` when it cannot
/// be read up front. Digest needs a challenge; see `DigestState`.
pub fn sign(
    auth: &DynamicAuth,
    method: &str,
    url: &Url,
    headers: &[(String, String)],
    body: Option<&[u8]>,
) -> Result<Signed, String> {
    match auth {
        DynamicAuth::Digest(_) => Err("HTTP Digest authentication needs Rustman's HTTP engine (Settings → HTTP engine).".into()),
        DynamicAuth::Awsv4(spec) => {
            if spec.access_key.is_empty() || spec.secret_key.is_empty() {
                return Err("AWS Signature needs an access key and a secret key".into());
            }
            let region = if spec.region.is_empty() { "us-east-1" } else { spec.region.as_str() };
            let service = if spec.service.is_empty() { "execute-api" } else { spec.service.as_str() };
            let creds = Credentials {
                access_key: spec.access_key.clone(),
                secret_key: spec.secret_key.clone(),
                session_token: (!spec.session_token.is_empty()).then(|| spec.session_token.clone()),
            };
            let input = SignInput {
                method,
                url,
                headers,
                body: if spec.unsigned_payload { None } else { body.or(Some(b"")) },
                region,
                service,
                unix_time: now_unix(),
            };
            Ok(Signed { headers: sigv4::sign(&input, &creds), ..Default::default() })
        }
        DynamicAuth::Hawk(spec) => {
            if spec.id.is_empty() || spec.key.is_empty() {
                return Err("Hawk needs an id and a key".into());
            }
            let algorithm = if spec.algorithm.is_empty() { "sha256".to_string() } else { spec.algorithm.clone() };
            let hash = match (spec.include_payload_hash, body) {
                (true, Some(bytes)) => Some(hawk::payload_hash(&algorithm, header(headers, "content-type").unwrap_or(""), bytes)),
                _ => None,
            };
            let opts = HawkOptions {
                ext: (!spec.ext.is_empty()).then(|| spec.ext.clone()),
                app: (!spec.app.is_empty()).then(|| spec.app.clone()),
                dlg: (!spec.dlg.is_empty()).then(|| spec.dlg.clone()),
                hash,
                timestamp: spec.timestamp.unwrap_or_else(now_unix),
                nonce: spec.nonce.clone().unwrap_or_else(hawk::new_nonce),
            };
            let creds = HawkCredentials { id: spec.id.clone(), key: spec.key.clone(), algorithm };
            Ok(Signed {
                headers: vec![("Authorization".into(), hawk::authorization(&creds, method, url, &opts))],
                ..Default::default()
            })
        }
        DynamicAuth::Oauth1(spec) => {
            let cfg = OAuth1Config {
                consumer_key: spec.consumer_key.clone(),
                consumer_secret: spec.consumer_secret.clone(),
                token: spec.token.clone(),
                token_secret: spec.token_secret.clone(),
                signature_method: spec.signature_method.clone(),
                private_key: spec.private_key.clone(),
                realm: spec.realm.clone(),
                callback: spec.callback.clone(),
                verifier: spec.verifier.clone(),
                version: if spec.version.is_empty() { "1.0".into() } else { spec.version.clone() },
                include_body_hash: spec.include_body_hash,
                timestamp: spec.timestamp.unwrap_or_else(now_unix),
                nonce: spec.nonce.clone().unwrap_or_else(oauth1::new_nonce),
            };
            let form = is_form(headers);
            let form_params: Vec<(String, String)> = match (form, body) {
                (true, Some(bytes)) => url::form_urlencoded::parse(bytes).into_owned().collect(),
                _ => Vec::new(),
            };
            let params = oauth1::signed_params(&cfg, method, url, &form_params, body)?;
            match spec.add_params_to.as_str() {
                "query" => {
                    let mut next = url.clone();
                    {
                        let mut pairs = next.query_pairs_mut();
                        for (k, v) in &params {
                            pairs.append_pair(k, v);
                        }
                    }
                    Ok(Signed { url: Some(next), ..Default::default() })
                }
                "body" if form => {
                    let mut bytes = body.unwrap_or(b"").to_vec();
                    let extra: String = url::form_urlencoded::Serializer::new(String::new())
                        .extend_pairs(params.iter())
                        .finish();
                    if !bytes.is_empty() {
                        bytes.push(b'&');
                    }
                    bytes.extend_from_slice(extra.as_bytes());
                    Ok(Signed { body: Some(bytes), ..Default::default() })
                }
                _ => Ok(Signed {
                    headers: vec![("Authorization".into(), oauth1::header_value(&cfg, &params))],
                    ..Default::default()
                }),
            }
        }
    }
}

/// Digest challenges by origin, with the nonce count already used, so later
/// requests answer without another 401 round trip.
static DIGEST_STATE: LazyLock<Mutex<HashMap<String, (Challenge, u32)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn origin_key(url: &Url) -> String {
    url.origin().ascii_serialization()
}

/// The request target Digest signs: path and query.
pub fn request_target(url: &Url) -> String {
    match url.query() {
        Some(q) => format!("{}?{q}", url.path()),
        None => url.path().to_string(),
    }
}

/// An `Authorization` for `url` from the origin's last challenge, if any.
pub fn digest_preemptive(spec: &DigestSpec, method: &str, url: &Url, body: &[u8]) -> Option<String> {
    let mut state = DIGEST_STATE.lock().unwrap_or_else(|p| p.into_inner());
    let (challenge, nc) = state.get_mut(&origin_key(url))?;
    *nc += 1;
    Some(digest::authorization(
        challenge,
        &spec.username,
        &spec.password,
        method,
        &request_target(url),
        body,
        *nc,
        &digest::new_cnonce(),
    ))
}

/// Answers a 401's Digest challenge; `None` when it has none.
pub fn digest_answer(
    spec: &DigestSpec,
    www_authenticate: &[String],
    method: &str,
    url: &Url,
    body: &[u8],
) -> Option<String> {
    let challenge = digest::parse_challenge(www_authenticate)?;
    let header = digest::authorization(
        &challenge,
        &spec.username,
        &spec.password,
        method,
        &request_target(url),
        body,
        1,
        &digest::new_cnonce(),
    );
    DIGEST_STATE
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(origin_key(url), (challenge, 1));
    Some(header)
}
