//! Transport tests against a small in-process HTTP/1.1 server.

use std::io::Write;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use cookie_store::CookieStore;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

use super::runtime::build_client;
use super::transport::{AllowFn, Failure, Input, Output, send};

#[derive(Debug, Clone)]
struct Req {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Req {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

#[derive(Debug, Clone, Default)]
struct Resp {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    delay_ms: u64,
}

fn resp(status: u16, body: &str) -> Resp {
    Resp { status, body: body.as_bytes().to_vec(), ..Default::default() }
}

fn redirect(status: u16, location: &str) -> Resp {
    Resp {
        status,
        headers: vec![("Location".into(), location.into())],
        ..Default::default()
    }
}

type Handler = Arc<dyn Fn(&Req) -> Resp + Send + Sync>;

struct Server {
    base: String,
    /// Connections accepted so far.
    connections: Arc<Mutex<u32>>,
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

async fn serve_connection(mut sock: TcpStream, handler: Handler) {
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let head_end = loop {
            if let Some(pos) = find(&buf, b"\r\n\r\n") {
                break pos;
            }
            let mut chunk = [0u8; 4096];
            match sock.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
            }
        };
        let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
        let mut lines = head.split("\r\n");
        let mut request_line = lines.next().unwrap_or("").split(' ');
        let method = request_line.next().unwrap_or("").to_string();
        let path = request_line.next().unwrap_or("").to_string();
        let headers: Vec<(String, String)> = lines
            .filter_map(|l| l.split_once(':'))
            .map(|(n, v)| (n.trim().to_string(), v.trim().to_string()))
            .collect();
        let length: usize = headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case("content-length"))
            .and_then(|(_, v)| v.parse().ok())
            .unwrap_or(0);
        let body_start = head_end + 4;
        while buf.len() < body_start + length {
            let mut chunk = [0u8; 4096];
            match sock.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
            }
        }
        let body = buf[body_start..body_start + length].to_vec();
        buf.drain(..body_start + length);

        let req = Req { method, path, headers, body };
        let out = handler(&req);
        if out.delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(out.delay_ms)).await;
        }
        let mut wire = format!("HTTP/1.1 {} Test\r\n", out.status).into_bytes();
        for (name, value) in &out.headers {
            wire.extend_from_slice(format!("{name}: {value}\r\n").as_bytes());
        }
        wire.extend_from_slice(format!("Content-Length: {}\r\n\r\n", out.body.len()).as_bytes());
        if req.method != "HEAD" {
            wire.extend_from_slice(&out.body);
        }
        if sock.write_all(&wire).await.is_err() {
            return;
        }
    }
}

async fn spawn_server(handler: impl Fn(&Req) -> Resp + Send + Sync + 'static) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    let handler: Handler = Arc::new(handler);
    let connections = Arc::new(Mutex::new(0));
    let counter = connections.clone();
    tokio::spawn(async move {
        while let Ok((sock, _)) = listener.accept().await {
            *counter.lock().unwrap() += 1;
            tokio::spawn(serve_connection(sock, handler.clone()));
        }
    });
    Server { base: format!("http://{addr}"), connections }
}

fn allow_all() -> AllowFn {
    Arc::new(|_, _| true)
}

fn input(method: &str, url: String) -> Input {
    Input {
        method: method.into(),
        url,
        headers: Vec::new(),
        body: None,
        follow_redirects: true,
        max_redirects: 20,
        timeout: Some(Duration::from_secs(10)),
        jar: None,
        max_body_bytes: 1 << 20,
        default_headers: true,
        auth: None,
    }
}

async fn run(input: Input) -> Result<Output, Failure> {
    send(build_client(true).unwrap(), allow_all(), input, CancellationToken::new()).await
}

fn header<'a>(out: &'a Output, name: &str) -> Option<&'a str> {
    out.headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
}

#[tokio::test]
async fn follows_redirects_with_fetch_method_rules_and_cookies() {
    let server = spawn_server(|req| match req.path.as_str() {
        "/start" => {
            let mut r = redirect(302, "/second");
            r.headers.push(("Set-Cookie".into(), "sid=abc; Path=/".into()));
            r
        }
        "/second" => redirect(303, "/final"),
        "/final" => resp(
            200,
            &format!(
                "{} cookie={} body={} type={}",
                req.method,
                req.header("cookie").unwrap_or("-"),
                req.body.len(),
                req.header("content-type").unwrap_or("-"),
            ),
        ),
        "/keep" => redirect(307, "/echo"),
        "/echo" => resp(200, &format!("{} {}", req.method, String::from_utf8_lossy(&req.body))),
        _ => resp(404, ""),
    })
    .await;

    let jar = Arc::new(Mutex::new(CookieStore::new()));
    let mut post = input("POST", format!("{}/start", server.base));
    post.body = Some(bytes::Bytes::from_static(b"payload"));
    post.headers.push(("Content-Type".into(), "text/plain".into()));
    post.jar = Some(jar.clone());
    let out = run(post).await.unwrap();
    assert_eq!(out.status, 200);
    assert_eq!(String::from_utf8_lossy(&out.body), "GET cookie=sid=abc body=0 type=-");
    assert_eq!(
        out.redirects.iter().map(|(s, _)| *s).collect::<Vec<_>>(),
        vec![302, 303]
    );
    assert!(out.url.ends_with("/final"));

    let mut keep = input("POST", format!("{}/keep", server.base));
    keep.body = Some(bytes::Bytes::from_static(b"same"));
    let out = run(keep).await.unwrap();
    assert_eq!(String::from_utf8_lossy(&out.body), "POST same");

    let mut manual = input("GET", format!("{}/start", server.base));
    manual.follow_redirects = false;
    let out = run(manual).await.unwrap();
    assert_eq!(out.status, 302);
    assert_eq!(header(&out, "location"), Some("/second"));
}

#[tokio::test]
async fn drops_authorization_across_origins_and_checks_the_grant_per_hop() {
    let target = spawn_server(|req| resp(200, req.header("authorization").unwrap_or("none"))).await;
    let target_base = target.base.clone();
    let origin = spawn_server(move |req| match req.path.as_str() {
        "/same" => redirect(302, "/echo"),
        "/echo" => resp(200, req.header("authorization").unwrap_or("none")),
        _ => redirect(302, &format!("{target_base}/elsewhere")),
    })
    .await;

    let with_auth = |path: &str| {
        let mut i = input("GET", format!("{}{path}", origin.base));
        i.headers.push(("Authorization".into(), "Bearer t".into()));
        i
    };
    assert_eq!(run(with_auth("/same")).await.unwrap().body, b"Bearer t");
    assert_eq!(run(with_auth("/away")).await.unwrap().body, b"none");

    let origin_base = origin.base.clone();
    let only_origin: AllowFn = Arc::new(move |_, url| url.starts_with(&origin_base));
    let denied = send(
        build_client(true).unwrap(),
        only_origin,
        with_auth("/away"),
        CancellationToken::new(),
    )
    .await;
    assert!(matches!(denied, Err(Failure::AccessDenied(url)) if url.starts_with(&target.base)));
}

#[tokio::test]
async fn limits_redirects_and_body_size() {
    let server = spawn_server(|req| match req.path.as_str() {
        "/loop" => redirect(302, "/loop"),
        _ => resp(200, &"x".repeat(2048)),
    })
    .await;

    let mut looping = input("GET", format!("{}/loop", server.base));
    looping.max_redirects = 3;
    assert_eq!(run(looping).await.err(), Some(Failure::TooManyRedirects(3)));

    let mut big = input("GET", format!("{}/big", server.base));
    big.max_body_bytes = 1024;
    assert_eq!(run(big).await.err(), Some(Failure::BodyTooLarge(1024)));
}

#[tokio::test]
async fn decodes_gzip_bodies_and_keeps_their_headers() {
    let text = "{\"items\":[1,2,3]}".repeat(100);
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    enc.write_all(text.as_bytes()).unwrap();
    let gz = enc.finish().unwrap();
    let gz_len = gz.len();
    let server = spawn_server(move |req| Resp {
        status: 200,
        headers: vec![
            ("Content-Encoding".into(), "gzip".into()),
            ("X-Accept-Encoding".into(), req.header("accept-encoding").unwrap_or("-").into()),
        ],
        body: gz.clone(),
        delay_ms: 0,
    })
    .await;

    let out = run(input("GET", format!("{}/gz", server.base))).await.unwrap();
    assert_eq!(String::from_utf8(out.body.clone()).unwrap(), text);
    assert_eq!(out.wire_bytes, gz_len);
    assert_eq!(header(&out, "content-encoding"), Some("gzip"));
    assert_eq!(header(&out, "x-accept-encoding"), Some("gzip, deflate, br"));
    assert_eq!(out.version, "HTTP/1.1");
}

#[tokio::test]
async fn times_out_and_cancels() {
    let server = spawn_server(|_| Resp { delay_ms: 2000, ..resp(200, "late") }).await;

    let mut slow = input("GET", format!("{}/slow", server.base));
    slow.timeout = Some(Duration::from_millis(150));
    assert_eq!(run(slow).await.err(), Some(Failure::Timeout(150)));

    let token = CancellationToken::new();
    let canceller = token.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        canceller.cancel();
    });
    let cancelled = send(
        build_client(true).unwrap(),
        allow_all(),
        input("GET", format!("{}/slow", server.base)),
        token,
    )
    .await;
    assert_eq!(cancelled.err(), Some(Failure::Aborted));
}

#[tokio::test]
async fn reports_connect_timings_and_reused_connections() {
    let server = spawn_server(|_| resp(200, "ok")).await;
    let client = build_client(true).unwrap();
    let url = format!("{}/t", server.base);

    let first = send(client.clone(), allow_all(), input("GET", url.clone()), CancellationToken::new())
        .await
        .unwrap();
    assert!(!first.timings.reused);
    assert!(first.timings.connect_ms.is_some());
    // An IP literal needs no name resolution.
    assert!(first.timings.dns_ms.is_none());

    let second = send(client, allow_all(), input("GET", url), CancellationToken::new())
        .await
        .unwrap();
    assert!(second.timings.reused);
    assert!(second.timings.connect_ms.is_none());
    assert_eq!(*server.connections.lock().unwrap(), 1);
    assert!(second.timings.total_ms >= second.timings.ttfb_ms);
}

/// Needs the internet: `cargo test --lib live_https -- --ignored`. Checks
/// rustls on ring with the platform verifier, ALPN and decoding end to end.
#[tokio::test]
#[ignore]
async fn live_https_request_verifies_tls_and_negotiates_http2() {
    let out = run(input("GET", "https://www.example.com/".into())).await.unwrap();
    assert_eq!(out.status, 200);
    assert!(String::from_utf8_lossy(&out.body).contains("Example Domain"));
    assert!(out.timings.dns_ms.is_some());
    assert!(out.timings.connect_ms.is_some());
    eprintln!("version={} timings={:?}", out.version, out.timings);

    let bad = run(input("GET", "https://expired.badssl.com/".into())).await;
    assert!(matches!(bad, Err(Failure::Network(ref m)) if m.to_lowercase().contains("certificate")), "{bad:?}");
}

#[tokio::test]
async fn answers_digest_challenges_and_reuses_the_nonce() {
    use crate::auth::dynamic::{DigestSpec, DynamicAuth};
    let seen = Arc::new(Mutex::new(Vec::<String>::new()));
    let log = seen.clone();
    let server = spawn_server(move |req| {
        let auth = req.header("authorization").unwrap_or("").to_string();
        log.lock().unwrap().push(auth.clone());
        if auth.starts_with("Digest ") && auth.contains("username=\"alice\"") && auth.contains("response=") {
            resp(200, "welcome")
        } else {
            Resp {
                status: 401,
                headers: vec![(
                    "WWW-Authenticate".into(),
                    "Digest realm=\"r\", qop=\"auth\", nonce=\"n1\", algorithm=SHA-256".into(),
                )],
                ..Default::default()
            }
        }
    })
    .await;
    let mut req = input("GET", format!("{}/secret?x=1", server.base));
    req.auth = Some(DynamicAuth::Digest(DigestSpec { username: "alice".into(), password: "pw".into() }));
    let mut again = input("GET", format!("{}/secret?x=1", server.base));
    again.auth = req.auth.clone();

    let out = run(req).await.unwrap();
    assert_eq!(out.status, 200);
    assert_eq!(out.body, b"welcome");
    let first_round: Vec<String> = seen.lock().unwrap().clone();
    assert_eq!(first_round.len(), 2, "one challenge, one answer");
    assert!(first_round[1].contains("uri=\"/secret?x=1\""));
    assert!(first_round[1].contains("nc=00000001"));

    // The next request answers the cached challenge without a 401.
    let out = run(again).await.unwrap();
    assert_eq!(out.status, 200);
    let all = seen.lock().unwrap().clone();
    assert_eq!(all.len(), 3);
    assert!(all[2].contains("nc=00000002"));
}

#[tokio::test]
async fn signs_each_hop_to_the_original_origin_only() {
    use crate::auth::dynamic::{AwsSpec, DynamicAuth};
    let other = spawn_server(|req| resp(200, req.header("authorization").unwrap_or("none"))).await;
    let other_base = other.base.clone();
    let origin = spawn_server(move |req| match req.path.as_str() {
        "/go" => redirect(302, &format!("{other_base}/elsewhere")),
        _ => resp(200, req.header("authorization").unwrap_or("none")),
    })
    .await;
    let aws = Some(DynamicAuth::Awsv4(AwsSpec {
        access_key: "AKID".into(),
        secret_key: "secret".into(),
        region: "eu-west-1".into(),
        service: "execute-api".into(),
        ..Default::default()
    }));
    let mut direct = input("POST", format!("{}/sign", origin.base));
    direct.body = Some(bytes::Bytes::from_static(b"{}"));
    direct.auth = aws.clone();
    let body = String::from_utf8(run(direct).await.unwrap().body).unwrap();
    assert!(body.starts_with("AWS4-HMAC-SHA256 Credential=AKID/"), "{body}");
    assert!(body.contains("/eu-west-1/execute-api/aws4_request"));

    let mut away = input("GET", format!("{}/go", origin.base));
    away.auth = aws;
    assert_eq!(run(away).await.unwrap().body, b"none");
}
