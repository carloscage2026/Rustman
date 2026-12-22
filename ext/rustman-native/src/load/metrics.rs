//! A load test's measurements: latency histograms (overall and per step,
//! 1 µs to 60 s at three significant digits), one bucket per second with
//! that second's counts and percentiles (its histogram is reset after, so
//! memory stays flat over long runs), status codes, error kinds and checks.

use std::collections::BTreeMap;

use hdrhistogram::Histogram;
use serde::Serialize;

const MAX_LATENCY_US: u64 = 60_000_000;

fn histogram() -> Histogram<u64> {
    Histogram::new_with_bounds(1, MAX_LATENCY_US, 3).expect("valid histogram bounds")
}

fn ms(us: u64) -> f64 {
    (us as f64 / 10.0).round() / 100.0
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LatencySummary {
    pub count: u64,
    pub avg: f64,
    pub min: f64,
    pub p50: f64,
    pub p90: f64,
    pub p95: f64,
    pub p99: f64,
    pub max: f64,
}

pub fn summarize(h: &Histogram<u64>) -> LatencySummary {
    if h.is_empty() {
        return LatencySummary::default();
    }
    LatencySummary {
        count: h.len(),
        avg: (h.mean() / 10.0).round() / 100.0,
        min: ms(h.min()),
        p50: ms(h.value_at_quantile(0.50)),
        p90: ms(h.value_at_quantile(0.90)),
        p95: ms(h.value_at_quantile(0.95)),
        p99: ms(h.value_at_quantile(0.99)),
        max: ms(h.max()),
    }
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecondBucket {
    /// Seconds since the start.
    pub second: u64,
    pub requests: u64,
    pub failed: u64,
    pub bytes: u64,
    pub checks_failed: u64,
    pub active_vus: u32,
    pub p50: f64,
    pub p95: f64,
    pub p99: f64,
    pub max: f64,
}

pub struct StepMetrics {
    pub latency: Histogram<u64>,
    pub requests: u64,
    pub failed: u64,
    pub bytes: u64,
    pub checks_passed: u64,
    pub checks_failed: u64,
}

impl StepMetrics {
    fn new() -> Self {
        StepMetrics {
            latency: histogram(),
            requests: 0,
            failed: 0,
            bytes: 0,
            checks_passed: 0,
            checks_failed: 0,
        }
    }
}

pub struct Sample<'a> {
    pub step: usize,
    pub latency_us: u64,
    /// Transport failure or status 400 and above.
    pub failed: bool,
    pub status: Option<u16>,
    pub bytes: u64,
    pub error_kind: Option<&'a str>,
    pub checks_passed: u32,
    pub checks_failed: u32,
}

pub struct Metrics {
    pub total: Histogram<u64>,
    pub steps: Vec<StepMetrics>,
    current: Histogram<u64>,
    current_requests: u64,
    current_failed: u64,
    current_bytes: u64,
    current_checks_failed: u64,
    pub buckets: Vec<SecondBucket>,
    pub requests: u64,
    pub failed: u64,
    pub bytes: u64,
    pub checks_passed: u64,
    pub checks_failed: u64,
    pub status_codes: BTreeMap<u16, u64>,
    pub errors: BTreeMap<String, u64>,
    /// An example message per error kind.
    pub error_examples: BTreeMap<String, String>,
}

impl Metrics {
    pub fn new(steps: usize) -> Self {
        Metrics {
            total: histogram(),
            steps: (0..steps).map(|_| StepMetrics::new()).collect(),
            current: histogram(),
            current_requests: 0,
            current_failed: 0,
            current_bytes: 0,
            current_checks_failed: 0,
            buckets: Vec::new(),
            requests: 0,
            failed: 0,
            bytes: 0,
            checks_passed: 0,
            checks_failed: 0,
            status_codes: BTreeMap::new(),
            errors: BTreeMap::new(),
            error_examples: BTreeMap::new(),
        }
    }

    pub fn record(&mut self, s: &Sample<'_>, error_message: Option<&str>) {
        let latency = s.latency_us.clamp(1, MAX_LATENCY_US);
        let _ = self.total.record(latency);
        let _ = self.current.record(latency);
        self.requests += 1;
        self.current_requests += 1;
        self.bytes += s.bytes;
        self.current_bytes += s.bytes;
        self.checks_passed += s.checks_passed as u64;
        self.checks_failed += s.checks_failed as u64;
        self.current_checks_failed += s.checks_failed as u64;
        if s.failed {
            self.failed += 1;
            self.current_failed += 1;
        }
        if let Some(code) = s.status {
            *self.status_codes.entry(code).or_insert(0) += 1;
        }
        if let Some(kind) = s.error_kind {
            *self.errors.entry(kind.to_string()).or_insert(0) += 1;
            if let Some(msg) = error_message {
                self.error_examples.entry(kind.to_string()).or_insert_with(|| msg.chars().take(300).collect());
            }
        }
        if let Some(step) = self.steps.get_mut(s.step) {
            let _ = step.latency.record(latency);
            step.requests += 1;
            step.bytes += s.bytes;
            step.checks_passed += s.checks_passed as u64;
            step.checks_failed += s.checks_failed as u64;
            if s.failed {
                step.failed += 1;
            }
        }
    }

    /// Closes the current second.
    pub fn roll(&mut self, second: u64, active_vus: u32) {
        let summary = summarize(&self.current);
        self.buckets.push(SecondBucket {
            second,
            requests: self.current_requests,
            failed: self.current_failed,
            bytes: self.current_bytes,
            checks_failed: self.current_checks_failed,
            active_vus,
            p50: summary.p50,
            p95: summary.p95,
            p99: summary.p99,
            max: summary.max,
        });
        self.current.reset();
        self.current_requests = 0;
        self.current_failed = 0;
        self.current_bytes = 0;
        self.current_checks_failed = 0;
    }
}

/// Error kind of a transport failure message.
pub fn classify_error(message: &str) -> &'static str {
    let m = message.to_ascii_lowercase();
    if m.contains("can't assign requested address") || m.contains("addrnotavailable") || m.contains("os error 49") || m.contains("os error 99") {
        "ports"
    } else if m.contains("dns") || m.contains("failed to lookup") || m.contains("resolve") || m.contains("nodename") {
        "dns"
    } else if m.contains("certificate") || m.contains("tls") || m.contains("handshake") {
        "tls"
    } else if m.contains("too many open files") || m.contains("os error 24") {
        "files"
    } else if m.contains("connect") || m.contains("refused") || m.contains("reset") {
        "connect"
    } else {
        "network"
    }
}
