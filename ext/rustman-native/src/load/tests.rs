use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::executor::{LoadRun, Phase, Snapshot, raise_open_files_limit};
use super::plan::{PlanInput, Step, Template, compile, target_at};
use crate::http::transport::AllowFn;

struct TestServer {
    base: String,
    requests: Arc<AtomicU64>,
    /// `x-token` header values seen.
    tokens: Arc<Mutex<Vec<String>>>,
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

/// A keep-alive HTTP/1.1 server that answers after `delay`: `/login` with a
/// token, `/fail` with 500, anything else with `{"ok":true}`.
async fn serve(mut sock: TcpStream, delay: Duration, requests: Arc<AtomicU64>, tokens: Arc<Mutex<Vec<String>>>) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let head_end = loop {
            if let Some(i) = find(&buf, b"\r\n\r\n") {
                break i;
            }
            match sock.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
            }
        };
        let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
        let content_length = head
            .lines()
            .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
            .unwrap_or(0);
        while buf.len() < head_end + 4 + content_length {
            match sock.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
            }
        }
        buf.drain(..head_end + 4 + content_length);
        requests.fetch_add(1, Ordering::SeqCst);
        let path = head.split_whitespace().nth(1).unwrap_or("/").to_string();
        if let Some(token) = head.lines().find_map(|l| {
            let lower = l.to_ascii_lowercase();
            lower.starts_with("x-token:").then(|| l[8..].trim().to_string())
        }) {
            tokens.lock().unwrap().push(token);
        }
        tokio::time::sleep(delay).await;
        let (status, body) = if path.starts_with("/login") {
            ("200 OK", r#"{"token":"tok-42"}"#.to_string())
        } else if path.starts_with("/fail") {
            ("500 Internal Server Error", r#"{"ok":false}"#.to_string())
        } else {
            ("200 OK", r#"{"ok":true}"#.to_string())
        };
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        if sock.write_all(response.as_bytes()).await.is_err() {
            return;
        }
    }
}

async fn test_server(delay: Duration) -> TestServer {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    let requests = Arc::new(AtomicU64::new(0));
    let tokens = Arc::new(Mutex::new(Vec::new()));
    let (r, t) = (requests.clone(), tokens.clone());
    tokio::spawn(async move {
        while let Ok((sock, _)) = listener.accept().await {
            tokio::spawn(serve(sock, delay, r.clone(), t.clone()));
        }
    });
    TestServer { base: format!("http://{addr}"), requests, tokens }
}

fn allow_all() -> AllowFn {
    Arc::new(|_, _| true)
}

fn plan(json: serde_json::Value) -> super::plan::CompiledPlan {
    compile(serde_json::from_value::<PlanInput>(json).unwrap()).unwrap()
}

async fn wait_finished(run: &Arc<LoadRun>, limit: Duration) -> Snapshot {
    let deadline = tokio::time::Instant::now() + limit;
    loop {
        let snap = run.snapshot(0);
        if matches!(snap.phase, Phase::Finished | Phase::Aborted) {
            return snap;
        }
        assert!(tokio::time::Instant::now() < deadline, "load test did not finish: {snap:?}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[test]
fn templates_and_ramps() {
    let t = Template::parse("{{base}}/users/{{ id }}?x={{bad name}}&y={{");
    let rendered = t.render(|n| match n {
        "base" => Some("http://h".into()),
        "id" => Some("7".into()),
        _ => None,
    });
    assert_eq!(rendered, "http://h/users/7?x={{bad name}}&y={{");
    let stages = vec![
        super::plan::Stage { duration_sec: 10.0, target: 100.0 },
        super::plan::Stage { duration_sec: 10.0, target: 100.0 },
        super::plan::Stage { duration_sec: 5.0, target: 0.0 },
    ];
    assert_eq!(target_at(&stages, 0.0), 0.0);
    assert_eq!(target_at(&stages, 5.0), 50.0);
    assert_eq!(target_at(&stages, 15.0), 100.0);
    assert_eq!(target_at(&stages, 22.5), 50.0);
    assert_eq!(target_at(&stages, 99.0), 0.0);
    assert!(raise_open_files_limit() >= 256);

    let too_long = compile(
        serde_json::from_value::<PlanInput>(serde_json::json!({
            "model": "vus",
            "stages": [{ "durationSec": 7201.0, "target": 1.0 }],
            "steps": [{ "kind": "request", "id": "a", "name": "A", "method": "GET", "url": "http://x" }]
        }))
        .unwrap(),
    );
    assert!(too_long.unwrap_err().contains("at most 120 minutes"));
    let no_requests = compile(
        serde_json::from_value::<PlanInput>(serde_json::json!({
            "model": "vus",
            "stages": [{ "durationSec": 1.0, "target": 1.0 }],
            "steps": [{ "kind": "delay", "id": "d", "ms": 10 }]
        }))
        .unwrap(),
    );
    assert!(no_requests.unwrap_err().contains("at least one request"));
}

/// Plans exactly as `src/loadtest/compile.ts` emits them (its test cases).
#[test]
fn plans_from_the_app_compile() {
    const COLLECTION: &str = r#"{"model":"vus","stages":[{"durationSec":30,"target":50}],"gracefulStopSec":10,"http":{"timeoutMs":5000,"keepAlive":true,"followRedirects":true,"perVuCookies":false,"maxBodyBytes":10485760},"steps":[{"kind":"request","id":"login","name":"Login","method":"POST","url":"https://api.shop.test/login","headers":[{"name":"Content-Type","value":"application/json"}],"body":"{\"user\":\"{{user}}\",\"n\":\"{{$randomInt}}\"}","assertions":[],"extractors":[{"id":"x","source":"jsonpath","expression":"$.token","group":null,"defaultValue":null,"varName":"token"}],"thinkTimeMs":100},{"kind":"request","id":"orders","name":"Orders","method":"GET","url":"https://api.shop.test/orders/77?page=2","headers":[{"name":"X-Token","value":"{{token}}"},{"name":"X-Env","value":"e"},{"name":"Cookie","value":"sid=s1"},{"name":"Authorization","value":"Bearer secret-1"}],"assertions":[{"id":"a","source":"status","target":null,"op":"eq","expected":"200"}],"extractors":[],"thinkTimeMs":100}],"variables":{},"data":{"rows":[{"user":"ann","pass":"1"},{"user":"bob","pass":"2"}],"mode":"random"},"thresholds":[{"id":"t","metric":"p95","op":"<","value":300,"abortOnFail":true}]}"#;
    const SIGNED: &str = r#"{"model":"vus","stages":[{"durationSec":30,"target":50}],"gracefulStopSec":10,"http":{"timeoutMs":5000,"keepAlive":true,"followRedirects":true,"perVuCookies":false,"maxBodyBytes":10485760},"steps":[{"kind":"request","id":"me","name":"Me","method":"GET","url":"https://api.shop.test/me","headers":[{"name":"Authorization","value":"{{__auth_1}}"}],"assertions":[],"extractors":[],"thinkTimeMs":100},{"kind":"request","id":"dig","name":"Digest","method":"GET","url":"http://10.0.0.5/secure","headers":[],"assertions":[],"extractors":[],"auth":{"type":"digest","username":"u","password":"p"},"thinkTimeMs":100}],"variables":{"__auth_1":"Bearer tok-1"},"thresholds":[{"id":"t","metric":"p95","op":"<","value":300,"abortOnFail":true}]}"#;
    let collection = compile(serde_json::from_str::<PlanInput>(COLLECTION).unwrap()).unwrap();
    assert_eq!(
        collection.request_steps,
        vec![("login".to_string(), "Login".to_string()), ("orders".to_string(), "Orders".to_string())]
    );
    assert_eq!(collection.max_vus, 50);
    assert_eq!(collection.data.as_ref().unwrap().rows.len(), 2);
    assert!(collection.thresholds[0].abort_on_fail);
    let Step::Request(login) = &collection.steps[0] else { panic!("not a request") };
    assert_eq!(login.extractors[0].var_name, "token");
    assert!(login.needs_body);
    assert_eq!(login.think_time_ms, 100);

    let signed = compile(serde_json::from_str::<PlanInput>(SIGNED).unwrap()).unwrap();
    let Step::Request(digest) = &signed.steps[1] else { panic!("not a request") };
    assert!(digest.auth.is_some());
    assert_eq!(signed.variables.get("__auth_1").map(String::as_str), Some("Bearer tok-1"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_test_whose_requests_cannot_be_sent_stops() {
    let run = LoadRun::start(
        "t0".into(),
        plan(serde_json::json!({
            "model": "vus",
            // A slow ramp: one VU for the first second, whose requests fail at once without any I/O.
            "stages": [{ "durationSec": 10.0, "target": 10.0 }, { "durationSec": 30.0, "target": 10.0 }],
            "steps": [{ "kind": "request", "id": "a", "name": "A", "method": "GET", "url": "{{baseUrl}}/posts" }]
        })),
        allow_all(),
    )
    .unwrap();
    let snap = wait_finished(&run, Duration::from_secs(6)).await;
    assert_eq!(snap.phase, Phase::Aborted);
    // The ticker ran (it rolls buckets and checks for aborts).
    assert!(!snap.buckets.is_empty());
    let reason = snap.stop_reason.unwrap_or_default();
    assert!(reason.starts_with("No request could be sent ("), "{reason}");
    assert!(snap.elapsed_sec < 3.0);
    assert!(snap.errors.iter().all(|(kind, _)| kind == "invalid"), "{:?}", snap.errors);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn closed_model_measures_latency_and_carries_extracted_values() {
    let server = test_server(Duration::from_millis(50)).await;
    let run = LoadRun::start(
        "t1".into(),
        plan(serde_json::json!({
            "model": "vus",
            "stages": [{ "durationSec": 0.2, "target": 4.0 }, { "durationSec": 1.8, "target": 4.0 }],
            "steps": [
                { "kind": "request", "id": "login", "name": "Login", "method": "POST", "url": format!("{}/login", server.base),
                  "body": "{\"vu\":\"{{$vu}}\"}",
                  "assertions": [{ "id": "a1", "source": "status", "op": "eq", "expected": "200" }],
                  "extractors": [{ "id": "e1", "source": "jsonpath", "expression": "$.token", "varName": "token" }] },
                { "kind": "request", "id": "orders", "name": "Orders", "method": "GET", "url": format!("{}/orders?i={{{{$iteration}}}}", server.base),
                  "headers": [{ "name": "X-Token", "value": "{{token}}" }],
                  "assertions": [{ "id": "a2", "source": "jsonpath", "target": "$.ok", "op": "eq", "expected": "true" }] }
            ]
        })),
        allow_all(),
    )
    .unwrap();
    let snap = wait_finished(&run, Duration::from_secs(10)).await;
    assert_eq!(snap.phase, Phase::Finished);
    // 4 VUs × 2 s / (2 × 50 ms) ≈ 80 iterations.
    assert!(snap.requests >= 80 && snap.requests <= 200, "requests {}", snap.requests);
    assert_eq!(snap.failed, 0);
    assert!(snap.latency.p50 >= 45.0 && snap.latency.p50 <= 120.0, "p50 {}", snap.latency.p50);
    assert_eq!(snap.checks_failed, 0);
    assert_eq!(snap.checks_passed, snap.requests);
    assert_eq!(snap.steps.len(), 2);
    assert_eq!(snap.steps[0].name, "Login");
    assert!(server.tokens.lock().unwrap().iter().all(|t| t == "tok-42"));
    assert!(!server.tokens.lock().unwrap().is_empty());
    assert!(snap.buckets.len() >= 2);
    assert_eq!(snap.status_codes, vec![("200".to_string(), snap.requests)]);
    assert_eq!(server.requests.load(Ordering::SeqCst), snap.requests);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn open_model_keeps_the_rate_and_counts_dropped_iterations() {
    let server = test_server(Duration::from_millis(5)).await;
    let run = LoadRun::start(
        "t2".into(),
        plan(serde_json::json!({
            "model": "arrival",
            "stages": [{ "durationSec": 2.0, "target": 100.0 }],
            "preAllocatedVus": 5,
            "maxVus": 20,
            "steps": [{ "kind": "request", "id": "a", "name": "A", "method": "GET", "url": format!("{}/a", server.base) }]
        })),
        allow_all(),
    )
    .unwrap();
    let snap = wait_finished(&run, Duration::from_secs(10)).await;
    // 0 → 100/s linearly over 2 s: about 100 iterations.
    assert!(snap.requests >= 90 && snap.requests <= 110, "requests {}", snap.requests);
    assert_eq!(snap.dropped_iterations, 0);

    // One VU, 200 ms responses, 20 iterations/s: most are dropped.
    let slow = test_server(Duration::from_millis(200)).await;
    let run = LoadRun::start(
        "t3".into(),
        plan(serde_json::json!({
            "model": "arrival",
            "stages": [{ "durationSec": 0.01, "target": 20.0 }, { "durationSec": 1.0, "target": 20.0 }],
            "preAllocatedVus": 1,
            "maxVus": 1,
            "steps": [{ "kind": "request", "id": "a", "name": "A", "method": "GET", "url": format!("{}/a", slow.base) }]
        })),
        allow_all(),
    )
    .unwrap();
    let snap = wait_finished(&run, Duration::from_secs(10)).await;
    assert!(snap.dropped_iterations >= 10, "dropped {}", snap.dropped_iterations);
    assert!(snap.requests <= 8, "requests {}", snap.requests);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn thresholds_abort_and_stops_are_graceful() {
    let server = test_server(Duration::from_millis(20)).await;
    let run = LoadRun::start(
        "t4".into(),
        plan(serde_json::json!({
            "model": "vus",
            "stages": [{ "durationSec": 0.1, "target": 10.0 }, { "durationSec": 20.0, "target": 10.0 }],
            "thresholds": [
                { "id": "th1", "metric": "errorRate", "op": "<", "value": 5.0, "abortOnFail": true },
                { "id": "th2", "metric": "p95", "op": "<", "value": 10000.0 }
            ],
            "steps": [{ "kind": "request", "id": "f", "name": "Fail", "method": "GET", "url": format!("{}/fail", server.base) }]
        })),
        allow_all(),
    )
    .unwrap();
    let snap = wait_finished(&run, Duration::from_secs(15)).await;
    assert_eq!(snap.phase, Phase::Aborted);
    assert!(snap.stop_reason.as_deref().unwrap_or("").starts_with("Threshold errorRate < 5 failed"), "{:?}", snap.stop_reason);
    assert!(snap.elapsed_sec < 10.0);
    assert!(!snap.thresholds[0].ok);
    assert!(snap.thresholds[1].ok);
    assert_eq!(snap.errors.len(), 0);
    assert_eq!(snap.status_codes, vec![("500".to_string(), snap.requests)]);

    // A user stop lets running requests finish.
    let run = LoadRun::start(
        "t5".into(),
        plan(serde_json::json!({
            "model": "vus",
            "stages": [{ "durationSec": 0.05, "target": 3.0 }, { "durationSec": 30.0, "target": 3.0 }],
            "steps": [{ "kind": "request", "id": "a", "name": "A", "method": "GET", "url": format!("{}/a", server.base) }]
        })),
        allow_all(),
    )
    .unwrap();
    tokio::time::sleep(Duration::from_millis(600)).await;
    run.stop(true, Some("Stopped by the user.".into()));
    let snap = wait_finished(&run, Duration::from_secs(5)).await;
    assert_eq!(snap.phase, Phase::Finished);
    assert_eq!(snap.stop_reason.as_deref(), Some("Stopped by the user."));
    assert!(snap.requests > 0);
    assert_eq!(snap.failed, 0);

    // Connection errors are counted by kind.
    let run = LoadRun::start(
        "t6".into(),
        plan(serde_json::json!({
            "model": "vus",
            "maxIterations": 3,
            "stages": [{ "durationSec": 5.0, "target": 1.0 }],
            "http": { "timeoutMs": 2000 },
            "steps": [{ "kind": "request", "id": "a", "name": "A", "method": "GET", "url": "http://127.0.0.1:9/" }]
        })),
        allow_all(),
    )
    .unwrap();
    let snap = wait_finished(&run, Duration::from_secs(10)).await;
    assert_eq!(snap.requests, 3);
    assert_eq!(snap.failed, 3);
    assert_eq!(snap.errors.iter().map(|(_, n)| *n).sum::<u64>(), 3);
    assert_eq!(snap.stop_reason.as_deref(), Some("Ran its iterations."));
}

/// `cargo test --release load::tests::throughput -- --ignored --nocapture`
#[tokio::test(flavor = "multi_thread")]
#[ignore = "a benchmark: run by hand in release mode"]
async fn throughput() {
    let server = test_server(Duration::from_millis(0)).await;
    for (vus, secs) in [(50u32, 3.0f64), (200, 3.0)] {
        let run = LoadRun::start(
            format!("bench-{vus}"),
            plan(serde_json::json!({
                "model": "vus",
                "stages": [{ "durationSec": 0.1, "target": vus as f64 }, { "durationSec": secs, "target": vus as f64 }],
                "steps": [{ "kind": "request", "id": "a", "name": "A", "method": "GET", "url": format!("{}/a", server.base),
                            "assertions": [{ "id": "s", "source": "status", "op": "eq", "expected": "200" }] }]
            })),
            allow_all(),
        )
        .unwrap();
        let snap = wait_finished(&run, Duration::from_secs(30)).await;
        println!(
            "{vus} VUs: {} requests, {:.0} req/s, p50 {} ms, p99 {} ms, failed {} {:?} {:?}",
            snap.requests, snap.rps, snap.latency.p50, snap.latency.p99, snap.failed, snap.errors, snap.error_examples
        );
        assert!(snap.failed * 100 <= snap.requests, "more than 1% failed");
    }
}
