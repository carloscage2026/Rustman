//! DNS and connect timings of one request hop.
//!
//! The transport runs each hop inside `HOP_TIMING.scope(..)`. The resolver and
//! the connector layer record into that scope's cell; a hop whose connection
//! came from the pool records nothing, which marks it as reused. hyper may
//! finish a connect in a background task when the pool wins the race; that
//! connect is then not attributed to the hop, which correctly used a pooled
//! connection.

use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

#[derive(Debug, Default, Clone, Copy)]
pub struct HopTiming {
    /// Name resolution of a new connection.
    pub dns: Option<Duration>,
    /// Establishing a new connection: DNS, TCP, TLS and any proxy tunnel.
    pub connect: Option<Duration>,
}

pub type TimingCell = Arc<Mutex<HopTiming>>;

tokio::task_local! {
    pub static HOP_TIMING: TimingCell;
}

fn record(update: impl FnOnce(&mut HopTiming)) {
    let _ = HOP_TIMING.try_with(|cell| {
        if let Ok(mut timing) = cell.lock() {
            update(&mut timing);
        }
    });
}

/// The system resolver (`getaddrinfo`), timed.
pub struct TimedResolver;

impl reqwest::dns::Resolve for TimedResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let started = Instant::now();
            let addrs = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?;
            let list: Vec<SocketAddr> = addrs.collect();
            let elapsed = started.elapsed();
            record(|t| t.dns = Some(elapsed));
            Ok(Box::new(list.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

/// Times the connector service, which resolves, connects and handshakes.
#[derive(Debug, Clone, Copy, Default)]
pub struct ConnectTimingLayer;

impl<S> tower_layer::Layer<S> for ConnectTimingLayer {
    type Service = ConnectTimingService<S>;

    fn layer(&self, inner: S) -> Self::Service {
        ConnectTimingService { inner }
    }
}

#[derive(Debug, Clone)]
pub struct ConnectTimingService<S> {
    inner: S,
}

impl<S, R> tower_service::Service<R> for ConnectTimingService<S>
where
    S: tower_service::Service<R>,
    S::Future: Send + 'static,
{
    type Response = S::Response;
    type Error = S::Error;
    type Future = Pin<Box<dyn Future<Output = Result<S::Response, S::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, req: R) -> Self::Future {
        let started = Instant::now();
        let fut = self.inner.call(req);
        Box::pin(async move {
            let out = fut.await;
            if out.is_ok() {
                let elapsed = started.elapsed();
                record(|t| t.connect = Some(elapsed));
            }
            out
        })
    }
}
