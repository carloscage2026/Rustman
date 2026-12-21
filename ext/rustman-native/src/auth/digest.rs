//! HTTP Digest authentication (RFC 7616, with RFC 2617's MD5 defaults).

use md5::Md5;
use sha2::{Digest as _, Sha256, Sha512_256};

use super::util::{hex, random_bytes};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Challenge {
    pub realm: String,
    pub nonce: String,
    pub opaque: Option<String>,
    /// `MD5` (default), `MD5-sess`, `SHA-256`, `SHA-256-sess`, `SHA-512-256`, `SHA-512-256-sess`.
    pub algorithm: String,
    pub qop: Vec<String>,
    pub stale: bool,
    pub userhash: bool,
}

/// Splits `a=b, c="d, e"` into pairs, honoring quoted strings and escapes.
fn parse_params(text: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut chars = text.chars().peekable();
    loop {
        while matches!(chars.peek(), Some(c) if c.is_whitespace() || *c == ',') {
            chars.next();
        }
        let mut name = String::new();
        while let Some(&c) = chars.peek() {
            if c == '=' || c == ',' || c.is_whitespace() {
                break;
            }
            name.push(c);
            chars.next();
        }
        if name.is_empty() {
            break;
        }
        while matches!(chars.peek(), Some(c) if c.is_whitespace()) {
            chars.next();
        }
        let mut value = String::new();
        if chars.peek() == Some(&'=') {
            chars.next();
            while matches!(chars.peek(), Some(c) if c.is_whitespace()) {
                chars.next();
            }
            if chars.peek() == Some(&'"') {
                chars.next();
                while let Some(c) = chars.next() {
                    match c {
                        '\\' => {
                            if let Some(escaped) = chars.next() {
                                value.push(escaped);
                            }
                        }
                        '"' => break,
                        other => value.push(other),
                    }
                }
            } else {
                while let Some(&c) = chars.peek() {
                    if c == ',' {
                        break;
                    }
                    value.push(c);
                    chars.next();
                }
                value = value.trim().to_string();
            }
        }
        out.push((name.to_ascii_lowercase(), value));
    }
    out
}

fn strength(algorithm: &str) -> u8 {
    match algorithm.to_ascii_uppercase().trim_end_matches("-SESS") {
        "SHA-512-256" => 3,
        "SHA-256" => 2,
        "MD5" => 1,
        _ => 0,
    }
}

/// The strongest supported Digest challenge among `WWW-Authenticate` values.
pub fn parse_challenge(values: &[String]) -> Option<Challenge> {
    let mut best: Option<Challenge> = None;
    for value in values {
        // A header may hold several challenges; each Digest one starts with the scheme.
        let lower = value.to_ascii_lowercase();
        let mut starts: Vec<usize> = lower.match_indices("digest ").map(|(i, _)| i).collect();
        starts.retain(|&i| i == 0 || lower[..i].trim_end().ends_with(','));
        for (n, start) in starts.iter().enumerate() {
            let end = starts.get(n + 1).copied().unwrap_or(value.len());
            let params = parse_params(&value[start + 7..end]);
            let get = |key: &str| params.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone());
            let (Some(realm), Some(nonce)) = (get("realm"), get("nonce")) else {
                continue;
            };
            let algorithm = get("algorithm").unwrap_or_else(|| "MD5".to_string());
            if strength(&algorithm) == 0 {
                continue;
            }
            let challenge = Challenge {
                realm,
                nonce,
                opaque: get("opaque"),
                algorithm,
                qop: get("qop")
                    .map(|q| q.split(',').map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).collect())
                    .unwrap_or_default(),
                stale: get("stale").is_some_and(|s| s.eq_ignore_ascii_case("true")),
                userhash: get("userhash").is_some_and(|s| s.eq_ignore_ascii_case("true")),
            };
            if best.as_ref().is_none_or(|b| strength(&challenge.algorithm) > strength(&b.algorithm)) {
                best = Some(challenge);
            }
        }
    }
    best
}

fn h(algorithm: &str, data: &str) -> String {
    match algorithm.to_ascii_uppercase().trim_end_matches("-SESS") {
        "SHA-256" => hex(&Sha256::digest(data.as_bytes())),
        "SHA-512-256" => hex(&Sha512_256::digest(data.as_bytes())),
        _ => hex(&Md5::digest(data.as_bytes())),
    }
}

fn h_bytes(algorithm: &str, data: &[u8]) -> String {
    match algorithm.to_ascii_uppercase().trim_end_matches("-SESS") {
        "SHA-256" => hex(&Sha256::digest(data)),
        "SHA-512-256" => hex(&Sha512_256::digest(data)),
        _ => hex(&Md5::digest(data)),
    }
}

fn quote(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

pub fn new_cnonce() -> String {
    hex(&random_bytes(16))
}

/// The `Authorization` value answering `challenge` for `method` `uri`.
/// `uri` is the request target (path and query); `body` matters for `auth-int`.
pub fn authorization(
    challenge: &Challenge,
    username: &str,
    password: &str,
    method: &str,
    uri: &str,
    body: &[u8],
    nc: u32,
    cnonce: &str,
) -> String {
    let alg = challenge.algorithm.as_str();
    let qop = if challenge.qop.iter().any(|q| q == "auth") {
        Some("auth")
    } else if challenge.qop.iter().any(|q| q == "auth-int") {
        Some("auth-int")
    } else {
        None
    };
    let mut ha1 = h(alg, &format!("{username}:{}:{password}", challenge.realm));
    if alg.to_ascii_uppercase().ends_with("-SESS") {
        ha1 = h(alg, &format!("{ha1}:{}:{cnonce}", challenge.nonce));
    }
    let ha2 = if qop == Some("auth-int") {
        h(alg, &format!("{method}:{uri}:{}", h_bytes(alg, body)))
    } else {
        h(alg, &format!("{method}:{uri}"))
    };
    let nc_text = format!("{nc:08x}");
    let response = match qop {
        Some(q) => h(alg, &format!("{ha1}:{}:{nc_text}:{cnonce}:{q}:{ha2}", challenge.nonce)),
        None => h(alg, &format!("{ha1}:{}:{ha2}", challenge.nonce)),
    };
    let user = if challenge.userhash {
        h(alg, &format!("{username}:{}", challenge.realm))
    } else {
        username.to_string()
    };

    let mut parts = vec![
        format!("username={}", quote(&user)),
        format!("realm={}", quote(&challenge.realm)),
        format!("nonce={}", quote(&challenge.nonce)),
        format!("uri={}", quote(uri)),
        format!("algorithm={alg}"),
        format!("response={}", quote(&response)),
    ];
    if let Some(q) = qop {
        parts.push(format!("qop={q}"));
        parts.push(format!("nc={nc_text}"));
        parts.push(format!("cnonce={}", quote(cnonce)));
    }
    if let Some(opaque) = &challenge.opaque {
        parts.push(format!("opaque={}", quote(opaque)));
    }
    if challenge.userhash {
        parts.push("userhash=true".to_string());
    }
    format!("Digest {}", parts.join(", "))
}
