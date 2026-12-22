//! Load tests: a compiled plan run by virtual users on the extension's
//! runtime (closed model with ramping VUs, or open model at an arrival
//! rate), with HDR latency histograms, per-second buckets and thresholds.
//! Requests go through the HTTP engine's transport (redirects, cookies,
//! signing, network grants), on a client of the test's own.

pub mod executor;
pub mod js;
pub mod metrics;
pub mod plan;

#[cfg(test)]
mod tests;
