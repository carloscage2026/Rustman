//! Hawk HTTP authentication (the `header` scheme of hapijs/hawk).

use url::Url;

use super::util::{b64, hex, hmac_sha1, hmac_sha256, random_bytes, sha1, sha256};

#[derive(Debug, Clone, Default)]
pub struct HawkCredentials {
    pub id: String,
    pub key: String,
    /// `sha256` (default) or `sha1`.
    pub algorithm: String,
}

#[derive(Debug, Clone, Default)]
pub struct HawkOptions {
    pub ext: Option<String>,
    pub app: Option<String>,
    pub dlg: Option<String>,
    /// Hash of the payload, from `payload_hash`; none: the request is sent without one.
    pub hash: Option<String>,
    pub timestamp: u64,
    pub nonce: String,
}

fn digest(algorithm: &str, data: &[u8]) -> Vec<u8> {
    if algorithm.eq_ignore_ascii_case("sha1") { sha1(data) } else { sha256(data) }
}

fn mac(algorithm: &str, key: &[u8], data: &[u8]) -> Vec<u8> {
    if algorithm.eq_ignore_ascii_case("sha1") { hmac_sha1(key, data) } else { hmac_sha256(key, data) }
}

/// `hash` for a payload with `content_type` (its parameters are ignored).
pub fn payload_hash(algorithm: &str, content_type: &str, payload: &[u8]) -> String {
    let mime = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    let mut data = format!("hawk.1.payload\n{mime}\n").into_bytes();
    data.extend_from_slice(payload);
    data.push(b'\n');
    b64(&digest(algorithm, &data))
}

pub fn new_nonce() -> String {
    hex(&random_bytes(6))
}

fn default_port(url: &Url) -> u16 {
    url.port_or_known_default().unwrap_or(80)
}

/// The `Authorization` value for `method` on `url`.
pub fn authorization(creds: &HawkCredentials, method: &str, url: &Url, opts: &HawkOptions) -> String {
    let mut resource = url.path().to_string();
    if let Some(q) = url.query() {
        resource.push('?');
        resource.push_str(q);
    }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let mut normalized = format!(
        "hawk.1.header\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n{}\n",
        opts.timestamp,
        opts.nonce,
        method.to_ascii_uppercase(),
        resource,
        host,
        default_port(url),
        opts.hash.as_deref().unwrap_or(""),
        opts.ext.as_deref().unwrap_or("").replace('\\', "\\\\").replace('\n', "\\n"),
    );
    if let Some(app) = opts.app.as_deref().filter(|a| !a.is_empty()) {
        normalized.push_str(&format!("{app}\n{}\n", opts.dlg.as_deref().unwrap_or("")));
    }
    let signature = b64(&mac(&creds.algorithm, creds.key.as_bytes(), normalized.as_bytes()));

    let mut header = format!(
        "Hawk id=\"{}\", ts=\"{}\", nonce=\"{}\"",
        creds.id, opts.timestamp, opts.nonce
    );
    if let Some(hash) = &opts.hash {
        header.push_str(&format!(", hash=\"{hash}\""));
    }
    if let Some(ext) = opts.ext.as_deref().filter(|e| !e.is_empty()) {
        header.push_str(&format!(", ext=\"{}\"", ext.replace('\\', "\\\\").replace('"', "\\\"")));
    }
    header.push_str(&format!(", mac=\"{signature}\""));
    if let Some(app) = opts.app.as_deref().filter(|a| !a.is_empty()) {
        header.push_str(&format!(", app=\"{app}\""));
        if let Some(dlg) = opts.dlg.as_deref().filter(|d| !d.is_empty()) {
            header.push_str(&format!(", dlg=\"{dlg}\""));
        }
    }
    header
}
