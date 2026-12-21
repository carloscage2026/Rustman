//! Sends one request: redirects hop by hop (each hop reads and writes the
//! cookie jar and is checked against nsh.json's network grant), a total
//! timeout and cancellation, a body cap, body decoding and timings.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use reqwest::header::{
    ACCEPT, ACCEPT_ENCODING, AUTHORIZATION, CONTENT_ENCODING, COOKIE, HeaderMap, HeaderName,
    HeaderValue, LOCATION, SET_COOKIE, USER_AGENT,
};
use reqwest::{Method, Version};
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::auth::dynamic::{self, DynamicAuth};

use super::cookies::{self, Jar};
use super::decode::{self, DecodeError};
use super::timing::{HOP_TIMING, HopTiming};

pub const DEFAULT_USER_AGENT: &str = "Rustman";

/// Whether nsh.json's network grant allows `(method, url)`; checked for every hop.
pub type AllowFn = Arc<dyn Fn(&str, &str) -> bool + Send + Sync>;

/// Headers that describe a body, dropped when a redirect turns the request into a GET.
const BODY_HEADERS: [&str; 5] = [
    "content-type",
    "content-length",
    "content-encoding",
    "content-language",
    "content-location",
];

pub struct Input {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Bytes>,
    pub follow_redirects: bool,
    pub max_redirects: u32,
    pub timeout: Option<Duration>,
    pub jar: Option<Jar>,
    pub max_body_bytes: usize,
    pub default_headers: bool,
    /// Signed per hop to the request's own origin (never to redirect targets elsewhere).
    pub auth: Option<DynamicAuth>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Timings {
    pub dns_ms: Option<f64>,
    pub connect_ms: Option<f64>,
    pub ttfb_ms: f64,
    pub download_ms: f64,
    pub total_ms: f64,
    pub reused: bool,
}

#[derive(Debug)]
pub struct Output {
    pub status: u16,
    pub status_text: String,
    pub url: String,
    pub redirects: Vec<(u16, String)>,
    pub version: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    pub wire_bytes: usize,
    pub timings: Timings,
}

#[derive(Debug, PartialEq)]
pub enum Failure {
    Aborted,
    Timeout(u64),
    AccessDenied(String),
    InvalidUrl(String),
    InvalidHeader(String),
    TooManyRedirects(u32),
    BodyTooLarge(usize),
    Network(String),
    Auth(String),
}

/// Runs the exchange until it completes, `cancel` fires or the timeout passes.
pub async fn send(
    client: reqwest::Client,
    allow: AllowFn,
    input: Input,
    cancel: CancellationToken,
) -> Result<Output, Failure> {
    let timeout = input.timeout;
    let work = run(client, allow, input);
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(Failure::Aborted),
        out = async move {
            match timeout {
                Some(limit) => tokio::time::timeout(limit, work)
                    .await
                    .unwrap_or(Err(Failure::Timeout(limit.as_millis() as u64))),
                None => work.await,
            }
        } => out,
    }
}

fn ms(d: Duration) -> f64 {
    (d.as_secs_f64() * 1000.0 * 100.0).round() / 100.0
}

fn version_label(version: Version) -> String {
    match version {
        Version::HTTP_09 => "HTTP/0.9",
        Version::HTTP_10 => "HTTP/1.0",
        Version::HTTP_11 => "HTTP/1.1",
        Version::HTTP_2 => "HTTP/2",
        Version::HTTP_3 => "HTTP/3",
        _ => "HTTP",
    }
    .to_string()
}

fn lossy(value: &HeaderValue) -> String {
    String::from_utf8_lossy(value.as_bytes()).into_owned()
}

pub fn parse_http_url(raw: &str) -> Result<Url, Failure> {
    let trimmed = raw.trim();
    let url = Url::parse(trimmed).map_err(|e| Failure::InvalidUrl(format!("Invalid request URL \"{trimmed}\": {e}")))?;
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(Failure::InvalidUrl(format!(
                "Unsupported URL protocol \"{other}:\". Only http:// and https:// are supported."
            )));
        }
    }
    if url.host_str().is_none_or(str::is_empty) {
        return Err(Failure::InvalidUrl(format!("Invalid request URL \"{trimmed}\"")));
    }
    Ok(url)
}

pub fn build_headers(pairs: &[(String, String)], defaults: bool) -> Result<HeaderMap, Failure> {
    let mut map = HeaderMap::new();
    for (name, value) in pairs {
        let name = name.trim();
        if name.is_empty() {
            continue;
        }
        let header_name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| Failure::InvalidHeader(format!("Invalid header name \"{name}\"")))?;
        let header_value = HeaderValue::from_bytes(value.as_bytes())
            .map_err(|_| Failure::InvalidHeader(format!("Invalid value for header \"{name}\"")))?;
        map.append(header_name, header_value);
    }
    if defaults {
        if !map.contains_key(ACCEPT) {
            map.insert(ACCEPT, HeaderValue::from_static("*/*"));
        }
        if !map.contains_key(ACCEPT_ENCODING) {
            map.insert(ACCEPT_ENCODING, HeaderValue::from_static("gzip, deflate, br"));
        }
        if !map.contains_key(USER_AGENT) {
            map.insert(USER_AGENT, HeaderValue::from_static(DEFAULT_USER_AGENT));
        }
    }
    Ok(map)
}

/// The error's message with its innermost cause (the OS or TLS reason).
fn describe(err: &reqwest::Error) -> String {
    let mut message = err.to_string();
    let mut root: Option<String> = None;
    let mut source = std::error::Error::source(err);
    while let Some(cause) = source {
        root = Some(cause.to_string());
        source = cause.source();
    }
    if let Some(root) = root
        && !message.contains(&root)
    {
        message = format!("{message}: {root}");
    }
    message
}

fn network_failure(err: reqwest::Error) -> Failure {
    Failure::Network(describe(&err))
}

/// The method a redirect with `status` continues with (fetch's rules): 303
/// turns anything but HEAD into GET; 301 and 302 turn POST into GET.
pub fn redirect_method(status: u16, method: &Method) -> Option<Method> {
    let to_get = (status == 303 && method != Method::HEAD)
        || ((status == 301 || status == 302) && method == Method::POST);
    to_get.then_some(Method::GET)
}

async fn run(client: reqwest::Client, allow: AllowFn, input: Input) -> Result<Output, Failure> {
    let started = Instant::now();
    let method_name = input.method.trim().to_ascii_uppercase();
    let mut method = Method::from_bytes(method_name.as_bytes())
        .map_err(|_| Failure::InvalidHeader(format!("Invalid HTTP method \"{}\"", input.method)))?;
    let mut url = parse_http_url(&input.url)?;
    let mut headers = build_headers(&input.headers, input.default_headers)?;
    let mut body = input.body;
    let mut redirects: Vec<(u16, String)> = Vec::new();
    let auth_origin = url.origin();
    // A Digest answer to the 401 of the previous attempt at this hop.
    let mut digest_retry: Option<String> = None;
    let mut digest_retried = false;

    loop {
        if !allow(method.as_str(), url.as_str()) {
            return Err(Failure::AccessDenied(url.to_string()));
        }

        let mut hop_headers = headers.clone();
        if let Some(jar) = &input.jar {
            let pairs = cookies::request_pairs(jar, &url);
            let explicit: Vec<String> = hop_headers.get_all(COOKIE).iter().map(lossy).collect();
            let explicit = (!explicit.is_empty()).then(|| explicit.join("; "));
            hop_headers.remove(COOKIE);
            if let Some(merged) = cookies::merge_header(explicit.as_deref(), &pairs) {
                let value = HeaderValue::from_str(&merged)
                    .map_err(|_| Failure::InvalidHeader("Invalid Cookie header".to_string()))?;
                hop_headers.insert(COOKIE, value);
            }
        }

        let mut hop_url = url.clone();
        let mut hop_body = body.clone();
        if let Some(auth) = input.auth.as_ref().filter(|_| url.origin() == auth_origin) {
            match auth {
                DynamicAuth::Digest(spec) => {
                    let answer = match digest_retry.take() {
                        Some(header) => Some(header),
                        None => dynamic::digest_preemptive(spec, method.as_str(), &url, body.as_deref().unwrap_or(&[])),
                    };
                    if let Some(value) = answer {
                        let value = HeaderValue::from_str(&value)
                            .map_err(|_| Failure::Auth("Invalid Digest credentials".into()))?;
                        hop_headers.insert(AUTHORIZATION, value);
                    }
                }
                other => {
                    let pairs: Vec<(String, String)> = hop_headers
                        .iter()
                        .map(|(n, v)| (n.as_str().to_string(), lossy(v)))
                        .collect();
                    let signed = dynamic::sign(other, method.as_str(), &url, &pairs, body.as_deref())
                        .map_err(Failure::Auth)?;
                    for (name, value) in signed.headers {
                        let name = HeaderName::from_bytes(name.as_bytes())
                            .map_err(|_| Failure::Auth(format!("Invalid signed header \"{name}\"")))?;
                        let value = HeaderValue::from_str(&value)
                            .map_err(|_| Failure::Auth("Invalid signed header value".into()))?;
                        hop_headers.insert(name, value);
                    }
                    if let Some(signed_url) = signed.url {
                        hop_url = signed_url;
                    }
                    if let Some(signed_body) = signed.body {
                        hop_body = Some(Bytes::from(signed_body));
                    }
                }
            }
        }

        let mut builder = client.request(method.clone(), hop_url).headers(hop_headers);
        if let Some(bytes) = &hop_body {
            builder = builder.body(bytes.clone());
        }
        let request = builder.build().map_err(network_failure)?;

        let cell = Arc::new(Mutex::new(HopTiming::default()));
        let hop_started = Instant::now();
        let response = HOP_TIMING
            .scope(cell.clone(), client.execute(request))
            .await
            .map_err(network_failure)?;
        let headers_at = Instant::now();

        if let Some(jar) = &input.jar {
            let values: Vec<String> = response.headers().get_all(SET_COOKIE).iter().map(lossy).collect();
            cookies::store_response(jar, &url, &values);
        }

        let status = response.status().as_u16();
        if status == 401
            && !digest_retried
            && let Some(DynamicAuth::Digest(spec)) = input.auth.as_ref().filter(|_| url.origin() == auth_origin)
        {
            let challenges: Vec<String> = response
                .headers()
                .get_all(reqwest::header::WWW_AUTHENTICATE)
                .iter()
                .map(lossy)
                .collect();
            if let Some(answer) =
                dynamic::digest_answer(spec, &challenges, method.as_str(), &url, body.as_deref().unwrap_or(&[]))
            {
                digest_retried = true;
                digest_retry = Some(answer);
                drop(response);
                continue;
            }
        }
        let location = response.headers().get(LOCATION).map(lossy);
        if input.follow_redirects
            && matches!(status, 301 | 302 | 303 | 307 | 308)
            && let Some(location) = location
        {
            if redirects.len() as u32 >= input.max_redirects {
                return Err(Failure::TooManyRedirects(input.max_redirects));
            }
            let next = url
                .join(location.trim())
                .map_err(|_| Failure::InvalidUrl(format!("Invalid redirect location \"{location}\"")))?;
            if next.scheme() != "http" && next.scheme() != "https" {
                return Err(Failure::InvalidUrl(format!("Unsupported redirect to \"{next}\"")));
            }
            redirects.push((status, url.to_string()));
            if let Some(next_method) = redirect_method(status, &method) {
                method = next_method;
                body = None;
                for name in BODY_HEADERS {
                    headers.remove(name);
                }
            }
            if url.origin() != next.origin() {
                headers.remove(AUTHORIZATION);
            }
            drop(response);
            url = next;
            digest_retried = false;
            continue;
        }

        let version = version_label(response.version());
        let status_text = response.status().canonical_reason().unwrap_or("").to_string();
        let out_headers: Vec<(String, String)> = response
            .headers()
            .iter()
            .map(|(name, value)| (name.as_str().to_string(), lossy(value)))
            .collect();
        let content_encoding = response.headers().get(CONTENT_ENCODING).map(lossy);

        let mut response = response;
        let mut raw: Vec<u8> = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(network_failure)? {
            if raw.len() + chunk.len() > input.max_body_bytes {
                return Err(Failure::BodyTooLarge(input.max_body_bytes));
            }
            raw.extend_from_slice(&chunk);
        }
        let done = Instant::now();
        let wire_bytes = raw.len();
        let skip_decode = method == Method::HEAD || status == 204 || status == 304;
        let body_bytes = if skip_decode {
            raw
        } else {
            match decode::decode_body(raw, content_encoding.as_deref(), input.max_body_bytes) {
                Ok((bytes, _)) => bytes,
                Err(DecodeError::TooLarge) => return Err(Failure::BodyTooLarge(input.max_body_bytes)),
            }
        };

        let hop = *cell.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let connect_total = hop.connect.unwrap_or_default();
        let timings = Timings {
            dns_ms: hop.dns.map(ms),
            connect_ms: hop
                .connect
                .map(|c| ms(c.saturating_sub(hop.dns.unwrap_or_default()))),
            ttfb_ms: ms(headers_at.duration_since(hop_started).saturating_sub(connect_total)),
            download_ms: ms(done.duration_since(headers_at)),
            total_ms: ms(done.duration_since(started)),
            reused: hop.connect.is_none(),
        };

        return Ok(Output {
            status,
            status_text,
            url: url.to_string(),
            redirects,
            version,
            headers: out_headers,
            body: body_bytes,
            wire_bytes,
            timings,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redirect_methods_follow_fetch() {
        assert_eq!(redirect_method(303, &Method::PUT), Some(Method::GET));
        assert_eq!(redirect_method(303, &Method::HEAD), None);
        assert_eq!(redirect_method(302, &Method::POST), Some(Method::GET));
        assert_eq!(redirect_method(301, &Method::DELETE), None);
        assert_eq!(redirect_method(307, &Method::POST), None);
        assert_eq!(redirect_method(308, &Method::PATCH), None);
    }

    #[test]
    fn urls_must_be_http_with_a_host() {
        assert!(parse_http_url(" https://api.test/x ").is_ok());
        assert!(matches!(parse_http_url("ftp://api.test/x"), Err(Failure::InvalidUrl(_))));
        assert!(matches!(parse_http_url("not a url"), Err(Failure::InvalidUrl(_))));
    }

    #[test]
    fn default_headers_never_override_the_request() {
        let map = build_headers(
            &[("User-Agent".into(), "mine".into()), ("X-Two".into(), "a".into()), ("x-two".into(), "b".into())],
            true,
        )
        .unwrap();
        assert_eq!(map.get(USER_AGENT).unwrap(), "mine");
        assert_eq!(map.get(ACCEPT).unwrap(), "*/*");
        assert_eq!(map.get_all("x-two").iter().count(), 2);
        assert!(matches!(
            build_headers(&[("Bad Name".into(), "v".into())], false),
            Err(Failure::InvalidHeader(_))
        ));
    }
}
