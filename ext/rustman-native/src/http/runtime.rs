//! The extension's own tokio runtime and the shared HTTP client.

use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use tokio::runtime::{Builder, Handle, Runtime};

use super::timing::{ConnectTimingLayer, TimedResolver};

static RUNTIME: OnceLock<Runtime> = OnceLock::new();
static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

/// Worker threads of the runtime for sends. The work is I/O, so two keep
/// up with collection runs and parallel blocks; each thread costs memory
/// (on Windows also every loaded DLL's per-thread setup).
const SEND_WORKERS: usize = 2;

/// The runtime of sends, collection runs, schedules and the OAuth loopback
/// (engine-thread tasks must not do network I/O themselves). Load tests run
/// on a runtime of their own (`acquire_load_runtime`).
pub fn runtime() -> &'static Runtime {
    RUNTIME.get_or_init(|| {
        Builder::new_multi_thread()
            .worker_threads(SEND_WORKERS)
            .thread_name("rustman-http")
            .enable_all()
            .build()
            .expect("failed to start the rustman-http runtime")
    })
}

/// A runtime that exists while something uses it: made by the first
/// `acquire`, shut down by the last `release`.
pub struct SharedRuntime {
    name: &'static str,
    inner: Mutex<Option<(Runtime, usize)>>,
}

impl SharedRuntime {
    pub const fn new(name: &'static str) -> Self {
        Self { name, inner: Mutex::new(None) }
    }

    /// A handle to the runtime, made now when nothing uses it: one worker per
    /// logical CPU. Pair with `release`.
    pub fn acquire(&self) -> Result<Handle, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            let workers = std::thread::available_parallelism()
                .map(|n| n.get())
                .unwrap_or(4)
                .clamp(2, 32);
            let rt = Builder::new_multi_thread()
                .worker_threads(workers)
                .thread_name(self.name)
                .enable_all()
                .build()
                .map_err(|e| format!("Failed to start the {} runtime: {e}", self.name))?;
            *guard = Some((rt, 0));
        }
        let (rt, users) = guard.as_mut().expect("made just above");
        *users += 1;
        Ok(rt.handle().clone())
    }

    /// One user is done; the last one shuts the runtime down, so its threads
    /// exist only while it is used.
    pub fn release(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let last = match guard.as_mut() {
            Some((_, users)) => {
                *users = users.saturating_sub(1);
                *users == 0
            }
            None => false,
        };
        if last && let Some((rt, _)) = guard.take() {
            // Callable from any context, including the runtime's own threads.
            rt.shutdown_background();
        }
    }

    /// Whether the runtime exists now.
    #[cfg(test)]
    pub fn is_running(&self) -> bool {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).is_some()
    }
}

/// The runtime of load tests (thousands of VUs need one worker per CPU).
static LOAD_RUNTIME: SharedRuntime = SharedRuntime::new("rustman-load");

/// The runtime a starting load test runs on. Pair with `release_load_runtime`.
pub fn acquire_load_runtime() -> Result<Handle, String> {
    LOAD_RUNTIME.acquire()
}

/// A load test is done with its runtime.
pub fn release_load_runtime() {
    LOAD_RUNTIME.release();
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sends_use_two_workers() {
        assert_eq!(runtime().metrics().num_workers(), SEND_WORKERS);
    }

    #[test]
    fn a_shared_runtime_exists_only_while_used() {
        let shared = SharedRuntime::new("rustman-test");
        assert!(!shared.is_running());
        let a = shared.acquire().unwrap();
        let b = shared.acquire().unwrap();
        assert!(shared.is_running());
        assert!(a.metrics().num_workers() >= 2);
        let done = a.block_on(async { b.spawn(async { 7 }).await.unwrap() });
        assert_eq!(done, 7);
        shared.release();
        assert!(shared.is_running());
        shared.release();
        assert!(!shared.is_running());
        // Releasing again does nothing; a new use makes a new runtime.
        shared.release();
        assert!(!shared.is_running());
        shared.acquire().unwrap();
        assert!(shared.is_running());
        shared.release();
        assert!(!shared.is_running());
    }
}
