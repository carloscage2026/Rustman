//! The extension's own tokio runtime and the shared HTTP client.

use std::sync::{Arc, OnceLock};
use std::time::Duration;

use tokio::runtime::{Builder, Runtime};

use super::timing::{ConnectTimingLayer, TimedResolver};

static RUNTIME: OnceLock<Runtime> = OnceLock::new();
static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

/// A multi-threaded runtime for requests. nsh's shared background runtime
/// has two workers, too few for load tests, and engine-thread tasks must not
/// do network I/O themselves.
pub fn runtime() -> &'static Runtime {
    RUNTIME.get_or_init(|| {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 32);
        Builder::new_multi_thread()
            .worker_threads(workers)
            .thread_name("rustman-http")
            .enable_all()
            .build()
            .expect("failed to start the rustman-http runtime")
    })
}

/// Installs ring as rustls' process-wide provider unless something already
/// installed one (`rustls-no-provider` leaves the choice to the app).
///
/// rustls deprecates ring's provider because it has no post-quantum key
/// exchange; its classical suites (X25519, ECDHE) are what most HTTP clients
/// negotiate, and aws-lc-rs would complicate the Windows build.
#[allow(deprecated)]
fn ensure_crypto_provider() {
    static ONCE: OnceLock<()> = OnceLock::new();
    ONCE.get_or_init(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

/// Builds a client: redirects are followed by the transport (so every hop
/// reads and writes the cookie jar and is checked against the network
/// grant), and bodies arrive as sent (no automatic decompression).
pub fn build_client(retries: bool) -> Result<reqwest::Client, String> {
    build_client_with(retries, true)
}

/// As `build_client`; without `keep_alive` every request opens a connection of its own.
pub fn build_client_with(retries: bool, keep_alive: bool) -> Result<reqwest::Client, String> {
    ensure_crypto_provider();
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .dns_resolver(Arc::new(TimedResolver))
        .connector_layer(ConnectTimingLayer)
        .tcp_nodelay(true)
        .pool_idle_timeout(Duration::from_secs(90));
    if !retries {
        builder = builder.retry(reqwest::retry::never());
    }
    if !keep_alive {
        builder = builder.pool_max_idle_per_host(0);
    }
    builder.build().map_err(|e| format!("Failed to start the HTTP client: {e}"))
}

/// The client of manual sends and runs.
pub fn shared_client() -> Result<reqwest::Client, String> {
    CLIENT.get_or_init(|| build_client(true)).clone()
}
