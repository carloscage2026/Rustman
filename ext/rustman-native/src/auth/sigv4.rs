//! AWS Signature Version 4 for request headers.

use url::Url;

use super::util::{amz_date, encode, hex, hmac_sha256, sha256};

pub const UNSIGNED_PAYLOAD: &str = "UNSIGNED-PAYLOAD";

/// Headers that intermediaries or the HTTP stack may change (aws4's list).
const UNSIGNED_HEADERS: [&str; 8] = [
    "authorization",
    "connection",
    "user-agent",
    "expect",
    "x-amzn-trace-id",
    "presigned-expires",
    "range",
    "content-length",
];

#[derive(Debug, Clone, Default)]
pub struct Credentials {
    pub access_key: String,
    pub secret_key: String,
    pub session_token: Option<String>,
}

pub struct SignInput<'a> {
    pub method: &'a str,
    pub url: &'a Url,
    pub headers: &'a [(String, String)],
    /// `None`: sign `UNSIGNED-PAYLOAD` (bodies that cannot be hashed up front).
    pub body: Option<&'a [u8]>,
    pub region: &'a str,
    pub service: &'a str,
    pub unix_time: u64,
}

/// `host[:port]` as the HTTP stack sends it.
pub fn host_header(url: &Url) -> String {
    let host = url.host_str().unwrap_or("");
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    }
}

fn canonical_uri(url: &Url, service: &str) -> String {
    let path = if url.path().is_empty() { "/" } else { url.path() };
    if service == "s3" {
        // S3 paths are encoded once; the URL's path already is.
        return path.to_string();
    }
    // Other services encode each (already encoded) segment again.
    path.split('/').map(encode).collect::<Vec<_>>().join("/")
}

fn canonical_query(url: &Url) -> String {
    let mut pairs: Vec<(String, String)> = url
        .query_pairs()
        .map(|(k, v)| (encode(&k), encode(&v)))
        .collect();
    pairs.sort();
    pairs
        .into_iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&")
}

fn normalize_value(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The headers to add to the request: `Authorization`, `X-Amz-Date`, and
/// `X-Amz-Content-Sha256` / `X-Amz-Security-Token` when they apply.
pub fn sign(input: &SignInput<'_>, creds: &Credentials) -> Vec<(String, String)> {
    let date_time = amz_date(input.unix_time);
    let date = &date_time[..8];
    let payload_hash = match input.body {
        Some(body) => hex(&sha256(body)),
        None => UNSIGNED_PAYLOAD.to_string(),
    };

    let mut added: Vec<(String, String)> = vec![("X-Amz-Date".into(), date_time.clone())];
    if input.service == "s3" || input.body.is_none() {
        added.push(("X-Amz-Content-Sha256".into(), payload_hash.clone()));
    }
    if let Some(token) = creds.session_token.as_ref().filter(|t| !t.is_empty()) {
        added.push(("X-Amz-Security-Token".into(), token.clone()));
    }

    // Lowercase names, values joined per name in order, sorted by name.
    let mut signed: Vec<(String, Vec<String>)> = Vec::new();
    let mut push = |name: &str, value: &str| {
        let lower = name.trim().to_ascii_lowercase();
        if lower.is_empty() || UNSIGNED_HEADERS.contains(&lower.as_str()) {
            return;
        }
        match signed.iter_mut().find(|(n, _)| *n == lower) {
            Some((_, values)) => values.push(normalize_value(value)),
            None => signed.push((lower, vec![normalize_value(value)])),
        }
    };
    let has_host = input.headers.iter().any(|(n, _)| n.eq_ignore_ascii_case("host"));
    if !has_host {
        push("host", &host_header(input.url));
    }
    // The headers we add replace any of the same name the request carries.
    for (name, value) in input.headers {
        if added.iter().any(|(n, _)| n.eq_ignore_ascii_case(name)) {
            continue;
        }
        push(name, value);
    }
    for (name, value) in &added {
        push(name, value);
    }
    signed.sort_by(|a, b| a.0.cmp(&b.0));

    let canonical_headers: String = signed
        .iter()
        .map(|(name, values)| format!("{name}:{}\n", values.join(",")))
        .collect();
    let signed_headers = signed.iter().map(|(n, _)| n.as_str()).collect::<Vec<_>>().join(";");

    let canonical_request = format!(
        "{}\n{}\n{}\n{canonical_headers}\n{signed_headers}\n{payload_hash}",
        input.method.to_ascii_uppercase(),
        canonical_uri(input.url, input.service),
        canonical_query(input.url),
    );
    let scope = format!("{date}/{}/{}/aws4_request", input.region, input.service);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{date_time}\n{scope}\n{}",
        hex(&sha256(canonical_request.as_bytes()))
    );

    let k_date = hmac_sha256(format!("AWS4{}", creds.secret_key).as_bytes(), date.as_bytes());
    let k_region = hmac_sha256(&k_date, input.region.as_bytes());
    let k_service = hmac_sha256(&k_region, input.service.as_bytes());
    let k_signing = hmac_sha256(&k_service, b"aws4_request");
    let signature = hex(&hmac_sha256(&k_signing, string_to_sign.as_bytes()));

    added.push((
        "Authorization".into(),
        format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
            creds.access_key
        ),
    ));
    added
}
