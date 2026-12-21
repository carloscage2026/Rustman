//! OAuth 1.0a request signing (RFC 5849).

use rsa::pkcs1v15::SigningKey;
use rsa::signature::{SignatureEncoding, Signer};
use url::Url;

use super::keys::parse_rsa_private_key;
use super::util::{b64, encode, hex, hmac_sha1, hmac_sha256, hmac_sha512, random_bytes, sha1};

#[derive(Debug, Clone, Default)]
pub struct OAuth1Config {
    pub consumer_key: String,
    pub consumer_secret: String,
    pub token: String,
    pub token_secret: String,
    /// `HMAC-SHA1` (default), `HMAC-SHA256`, `HMAC-SHA512`, `RSA-SHA1`, `RSA-SHA256`, `RSA-SHA512`, `PLAINTEXT`.
    pub signature_method: String,
    /// PEM, for the RSA methods.
    pub private_key: String,
    pub realm: String,
    pub callback: String,
    pub verifier: String,
    /// `oauth_version` (optional in RFC 5849; usually "1.0"); empty: left out.
    pub version: String,
    /// Add `oauth_body_hash` for bodies that are not form-encoded.
    pub include_body_hash: bool,
    pub timestamp: u64,
    pub nonce: String,
}

pub fn new_nonce() -> String {
    hex(&random_bytes(16))
}

/// `scheme://host[:port]/path`, lowercased, with default ports left out.
fn base_string_uri(url: &Url) -> String {
    let scheme = url.scheme().to_ascii_lowercase();
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let port = match url.port() {
        Some(p) => format!(":{p}"),
        None => String::new(),
    };
    let path = if url.path().is_empty() { "/" } else { url.path() };
    format!("{scheme}://{host}{port}{path}")
}

/// The `oauth_*` protocol parameters, before the signature.
pub fn protocol_params(cfg: &OAuth1Config, body_hash: Option<String>) -> Vec<(String, String)> {
    let mut params = vec![
        ("oauth_consumer_key".to_string(), cfg.consumer_key.clone()),
        ("oauth_nonce".to_string(), cfg.nonce.clone()),
        ("oauth_signature_method".to_string(), method_name(cfg)),
        ("oauth_timestamp".to_string(), cfg.timestamp.to_string()),
    ];
    if !cfg.token.is_empty() {
        params.push(("oauth_token".to_string(), cfg.token.clone()));
    }
    if !cfg.callback.is_empty() {
        params.push(("oauth_callback".to_string(), cfg.callback.clone()));
    }
    if !cfg.verifier.is_empty() {
        params.push(("oauth_verifier".to_string(), cfg.verifier.clone()));
    }
    if !cfg.version.is_empty() {
        params.push(("oauth_version".to_string(), cfg.version.clone()));
    }
    if let Some(hash) = body_hash {
        params.push(("oauth_body_hash".to_string(), hash));
    }
    params
}

fn method_name(cfg: &OAuth1Config) -> String {
    if cfg.signature_method.trim().is_empty() {
        "HMAC-SHA1".to_string()
    } else {
        cfg.signature_method.trim().to_ascii_uppercase()
    }
}

/// The signature base string of RFC 5849 §3.4.1. `form_params` are the
/// pairs of an `application/x-www-form-urlencoded` body.
pub fn base_string(
    method: &str,
    url: &Url,
    form_params: &[(String, String)],
    oauth_params: &[(String, String)],
) -> String {
    let mut all: Vec<(String, String)> = url
        .query_pairs()
        .map(|(k, v)| (encode(&k), encode(&v)))
        .chain(form_params.iter().map(|(k, v)| (encode(k), encode(v))))
        .chain(oauth_params.iter().map(|(k, v)| (encode(k), encode(v))))
        .collect();
    all.sort();
    let normalized = all
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&");
    format!(
        "{}&{}&{}",
        method.to_ascii_uppercase(),
        encode(&base_string_uri(url)),
        encode(&normalized)
    )
}

/// Signs a base string with the configured method.
pub fn signature(cfg: &OAuth1Config, base: &str) -> Result<String, String> {
    let key = format!("{}&{}", encode(&cfg.consumer_secret), encode(&cfg.token_secret));
    Ok(match method_name(cfg).as_str() {
        "HMAC-SHA1" => b64(&hmac_sha1(key.as_bytes(), base.as_bytes())),
        "HMAC-SHA256" => b64(&hmac_sha256(key.as_bytes(), base.as_bytes())),
        "HMAC-SHA512" => b64(&hmac_sha512(key.as_bytes(), base.as_bytes())),
        "PLAINTEXT" => key,
        "RSA-SHA1" => {
            let pk = parse_rsa_private_key(&cfg.private_key)?;
            b64(&SigningKey::<sha1::Sha1>::new(pk).sign(base.as_bytes()).to_bytes())
        }
        "RSA-SHA256" => {
            let pk = parse_rsa_private_key(&cfg.private_key)?;
            b64(&SigningKey::<sha2::Sha256>::new(pk).sign(base.as_bytes()).to_bytes())
        }
        "RSA-SHA512" => {
            let pk = parse_rsa_private_key(&cfg.private_key)?;
            b64(&SigningKey::<sha2::Sha512>::new(pk).sign(base.as_bytes()).to_bytes())
        }
        other => return Err(format!("Unsupported OAuth 1.0 signature method \"{other}\"")),
    })
}

/// `oauth_body_hash` (base64 SHA-1 of the body).
pub fn body_hash(body: &[u8]) -> String {
    b64(&sha1(body))
}

/// The protocol parameters with `oauth_signature` for a request.
pub fn signed_params(
    cfg: &OAuth1Config,
    method: &str,
    url: &Url,
    form_params: &[(String, String)],
    body_for_hash: Option<&[u8]>,
) -> Result<Vec<(String, String)>, String> {
    let hash = if cfg.include_body_hash && form_params.is_empty() {
        body_for_hash.map(body_hash)
    } else {
        None
    };
    let mut params = protocol_params(cfg, hash);
    let base = base_string(method, url, form_params, &params);
    params.push(("oauth_signature".to_string(), signature(cfg, &base)?));
    Ok(params)
}

/// `OAuth realm="…", oauth_…="…"` from signed parameters.
pub fn header_value(cfg: &OAuth1Config, params: &[(String, String)]) -> String {
    let mut parts = Vec::new();
    if !cfg.realm.is_empty() {
        parts.push(format!("realm=\"{}\"", encode(&cfg.realm)));
    }
    for (k, v) in params {
        parts.push(format!("{}=\"{}\"", encode(k), encode(v)));
    }
    format!("OAuth {}", parts.join(", "))
}
