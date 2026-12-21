//! A one-shot loopback HTTP listener for OAuth 2.0 redirects (RFC 8252
//! §7.3): it answers the browser's request to the redirect URI with a short
//! page and hands the full URL (with `code` and `state`) to the app.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

struct Pending {
    result: oneshot::Receiver<Result<String, String>>,
    cancel: CancellationToken,
}

static PENDING: LazyLock<Mutex<HashMap<String, Pending>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT: AtomicU64 = AtomicU64::new(1);

const DONE_PAGE: &str = "<!doctype html><html><head><meta charset=\"utf-8\"><title>Rustman</title></head>\
<body style=\"font-family:-apple-system,system-ui,sans-serif;padding:48px;text-align:center\">\
<h2>Authorization received</h2><p>You can close this window and return to Rustman.</p></body></html>";

fn pending() -> std::sync::MutexGuard<'static, HashMap<String, Pending>> {
    PENDING.lock().unwrap_or_else(|p| p.into_inner())
}

/// Binds `127.0.0.1:port` (0: any free port) and waits in the background for
/// one request to `path`. Returns the listener id and the bound port.
pub async fn start(port: u16, path: String, timeout: Duration) -> Result<(String, u16), String> {
    let listener = TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| format!("Cannot listen on 127.0.0.1:{port} for the OAuth redirect: {e}"))?;
    let bound = listener.local_addr().map_err(|e| e.to_string())?.port();
    let id = format!("cb-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    let (tx, rx) = oneshot::channel();
    let cancel = CancellationToken::new();
    pending().insert(id.clone(), Pending { result: rx, cancel: cancel.clone() });

    let wanted = if path.starts_with('/') { path } else { format!("/{path}") };
    tokio::spawn(async move {
        let serve = async {
            loop {
                let (mut sock, _) = listener.accept().await.map_err(|e| e.to_string())?;
                let mut buf = vec![0u8; 16 * 1024];
                let mut len = 0;
                // Read the request line and headers (the browser sends no body).
                while len < buf.len() {
                    let n = sock.read(&mut buf[len..]).await.map_err(|e| e.to_string())?;
                    if n == 0 {
                        break;
                    }
                    len += n;
                    if buf[..len].windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                let head = String::from_utf8_lossy(&buf[..len]).into_owned();
                let target = head.split_whitespace().nth(1).unwrap_or("").to_string();
                let target_path = target.split('?').next().unwrap_or("");
                if target_path != wanted {
                    let _ = sock
                        .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                        .await;
                    continue;
                }
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{DONE_PAGE}",
                    DONE_PAGE.len()
                );
                let _ = sock.write_all(response.as_bytes()).await;
                let _ = sock.shutdown().await;
                return Ok(format!("http://127.0.0.1:{bound}{target}"));
            }
        };
        let outcome = tokio::select! {
            _ = cancel.cancelled() => Err("The authorization was cancelled.".to_string()),
            _ = tokio::time::sleep(timeout) => Err("No authorization arrived in time; try again or paste the redirect URL.".to_string()),
            out = serve => out,
        };
        let _ = tx.send(outcome);
    });
    Ok((id, bound))
}

/// The redirect URL the browser requested, once it arrives.
pub async fn wait(id: &str) -> Result<String, String> {
    let rx = pending()
        .remove(id)
        .map(|p| p.result)
        .ok_or_else(|| format!("Unknown callback listener \"{id}\""))?;
    rx.await.map_err(|_| "The callback listener stopped.".to_string())?
}

pub fn cancel(id: &str) -> bool {
    match pending().get(id) {
        Some(p) => {
            p.cancel.cancel();
            true
        }
        None => false,
    }
}
