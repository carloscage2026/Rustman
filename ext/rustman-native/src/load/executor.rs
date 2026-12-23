//! Runs a load test on the extension's runtime.
//!
//! Closed model: VU `i` iterates while `i` is below the stages' target, so
//! ramping up starts VUs and ramping down lets the extra ones finish their
//! iteration and wait. Open model: iterations start at the stages' rate,
//! each on an idle VU; with none idle a new VU starts, up to `maxVus`, and
//! past that the iteration is dropped (counted). The first request of an
//! iteration is timed from when the iteration was due, so a slow server
//! shows in the latency instead of lowering the rate (coordinated omission).
//!
//! Stopping is graceful: no iteration starts after the end (or a stop), the
//! running ones get `gracefulStopSec` to finish, then their requests are
//! cancelled.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use serde::Serialize;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::metrics::{LatencySummary, Metrics, Sample, SecondBucket, classify_error, summarize};
use super::plan::{Body, CompiledPlan, DataMode, LoadModel, RequestStep, Step, target_at};
use crate::checks::eval::{Response, evaluate_assertion, evaluate_extractor};
use crate::checks::model::{AssertionInput, NameValue, ResponseMeta};
use crate::http::cookies::Jar;
use crate::http::runtime::{acquire_load_runtime, build_client_with, release_load_runtime};
use crate::http::transport::{self, AllowFn, Failure, Input};

/// Thresholds are not checked for aborting before this many requests.
const ABORT_WARMUP_REQUESTS: u64 = 50;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Running,
    Stopping,
    Finished,
    Aborted,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThresholdStatus {
    pub id: String,
    pub metric: String,
    pub step_id: Option<String>,
    pub op: String,
    pub limit: f64,
    pub value: Option<f64>,
    pub ok: bool,
}

struct RunState {
    phase: Phase,
    finished_at_ms: Option<i64>,
    stop_reason: Option<String>,
}

pub struct LoadRun {
    pub id: String,
    plan: Arc<CompiledPlan>,
    metrics: Mutex<Metrics>,
    state: Mutex<RunState>,
    started: Instant,
    started_at_ms: i64,
    /// No new iterations.
    ending: CancellationToken,
    /// Running requests are cancelled.
    kill: CancellationToken,
    /// The ticker and controller are done.
    done: CancellationToken,
    active_vus: AtomicU32,
    desired_vus: AtomicU32,
    started_vus: AtomicU32,
    iterations: AtomicU64,
    dropped: AtomicU64,
    stop_requested: AtomicBool,
    /// Stopped by a threshold or because no request could be sent.
    aborted: AtomicBool,
    overrides: RwLock<HashMap<String, String>>,
    client: reqwest::Client,
    allow: AllowFn,
    /// The load-test runtime the run's tasks run on.
    rt: tokio::runtime::Handle,
    /// The run gave its runtime back (`release`).
    released: AtomicBool,
}

fn unix_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Raises the soft open-files limit to the hard one (macOS caps it at
/// `kern.maxfilesperproc`; GUI apps start at 256). Returns the limit now.
pub fn raise_open_files_limit() -> u64 {
    #[cfg(unix)]
    unsafe {
        let mut lim = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
        if libc::getrlimit(libc::RLIMIT_NOFILE, &mut lim) != 0 {
            return 256;
        }
        let mut target = lim.rlim_max;
        #[cfg(target_os = "macos")]
        {
            let mut max_files: libc::c_int = 0;
            let mut size = std::mem::size_of::<libc::c_int>();
            let name = c"kern.maxfilesperproc";
            if libc::sysctlbyname(
                name.as_ptr(),
                &mut max_files as *mut libc::c_int as *mut libc::c_void,
                &mut size,
                std::ptr::null_mut(),
                0,
            ) == 0
                && max_files > 0
            {
                target = target.min(max_files as libc::rlim_t);
            }
        }
        if target == libc::RLIM_INFINITY {
            target = 1 << 20;
        }
        if target > lim.rlim_cur {
            let raised = libc::rlimit { rlim_cur: target, rlim_max: lim.rlim_max };
            if libc::setrlimit(libc::RLIMIT_NOFILE, &raised) == 0 {
                return target as u64;
            }
        }
        lim.rlim_cur as u64
    }
    #[cfg(not(unix))]
    {
        u64::MAX
    }
}

impl LoadRun {
    pub fn start(id: String, plan: CompiledPlan, allow: AllowFn) -> Result<Arc<LoadRun>, String> {
        let limit = raise_open_files_limit();
        let needed = plan.max_vus as u64 * 2 + 256;
        if limit < needed {
            return Err(format!(
                "This load test needs about {needed} open files for {} VUs; the system allows {limit}.",
                plan.max_vus
            ));
        }
        let client = build_client_with(false, plan.http.keep_alive)?;
        let rt = acquire_load_runtime()?;
        let steps = plan.request_steps.len();
        let run = Arc::new(LoadRun {
            id,
            plan: Arc::new(plan),
            metrics: Mutex::new(Metrics::new(steps)),
            state: Mutex::new(RunState { phase: Phase::Running, finished_at_ms: None, stop_reason: None }),
            started: Instant::now(),
            started_at_ms: unix_ms(),
            ending: CancellationToken::new(),
            kill: CancellationToken::new(),
            done: CancellationToken::new(),
            active_vus: AtomicU32::new(0),
            desired_vus: AtomicU32::new(0),
            started_vus: AtomicU32::new(0),
            iterations: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
            stop_requested: AtomicBool::new(false),
            aborted: AtomicBool::new(false),
            overrides: RwLock::new(HashMap::new()),
            client,
            allow,
            rt,
            released: AtomicBool::new(false),
        });
        let controller = run.clone();
        run.rt.spawn(async move { controller.control().await });
        Ok(run)
    }

    /// Gives the load-test runtime back once the run is no longer needed
    /// (`LoadTest.forget`); idempotent.
    pub fn release(&self) {
        if !self.released.swap(true, Ordering::SeqCst) {
            release_load_runtime();
        }
    }

    pub fn is_finished(&self) -> bool {
        matches!(self.state.lock().unwrap().phase, Phase::Finished | Phase::Aborted)
    }

    /// Ends the test: gracefully (running iterations finish) or at once.
    pub fn stop(&self, graceful: bool, reason: Option<String>) {
        self.stop_requested.store(true, Ordering::SeqCst);
        {
            let mut state = self.state.lock().unwrap();
            if state.stop_reason.is_none() {
                state.stop_reason = reason.or_else(|| Some("Stopped.".into()));
            }
            if state.phase == Phase::Running {
                state.phase = Phase::Stopping;
            }
        }
        self.ending.cancel();
        if !graceful {
            self.kill.cancel();
        }
    }

    pub fn set_variable(&self, name: String, value: String) {
        self.overrides.write().unwrap().insert(name, value);
    }

    /// Reserves the next iteration number, or `None` when the test has run its iterations (or unique data rows).
    fn reserve_iteration(&self) -> Option<u64> {
        let n = self.iterations.fetch_add(1, Ordering::SeqCst);
        let mut limit = self.plan.max_iterations.unwrap_or(u64::MAX);
        if let Some(data) = &self.plan.data
            && data.mode == DataMode::Unique
        {
            limit = limit.min(data.rows.len() as u64);
        }
        if n >= limit {
            self.iterations.fetch_sub(1, Ordering::SeqCst);
            if !self.ending.is_cancelled() {
                let reason = if self.plan.max_iterations.is_some_and(|m| n >= m) {
                    "Ran its iterations."
                } else {
                    "Used every data row."
                };
                self.stop(true, Some(reason.into()));
            }
            return None;
        }
        Some(n)
    }

    async fn control(self: Arc<Self>) {
        let ticker = {
            let run = self.clone();
            self.rt.spawn(async move { run.tick_seconds().await })
        };
        let vus = match self.plan.model {
            LoadModel::Vus => self.run_closed().await,
            LoadModel::Arrival => self.run_open().await,
        };
        // Graceful stop: no new iterations, the running ones get their time.
        self.ending.cancel();
        {
            let mut state = self.state.lock().unwrap();
            if state.phase == Phase::Running {
                state.phase = Phase::Stopping;
            }
        }
        let grace = Duration::from_secs_f64(self.plan.graceful_stop_sec);
        let all = futures_join(vus);
        if tokio::time::timeout(grace, all).await.is_err() {
            self.kill.cancel();
        }
        self.done.cancel();
        let _ = ticker.await;
        let aborted = self.aborted.load(Ordering::SeqCst);
        let mut state = self.state.lock().unwrap();
        state.phase = if aborted { Phase::Aborted } else { Phase::Finished };
        state.finished_at_ms = Some(unix_ms());
    }

    /// Closed model: VU `i` iterates while `i` < the target.
    async fn run_closed(self: &Arc<Self>) -> Vec<JoinHandle<()>> {
        let mut handles = Vec::new();
        let mut spawned = 0u32;
        loop {
            let elapsed = self.started.elapsed().as_secs_f64();
            if self.ending.is_cancelled() || elapsed >= self.plan.duration_sec {
                break;
            }
            let target = (target_at(&self.plan.stages, elapsed).round() as u32).min(self.plan.max_vus);
            self.desired_vus.store(target, Ordering::SeqCst);
            while spawned < target {
                let run = self.clone();
                let id = spawned;
                handles.push(self.rt.spawn(async move { run.closed_vu(id).await }));
                spawned += 1;
                self.started_vus.store(spawned, Ordering::SeqCst);
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(100)) => {}
                _ = self.ending.cancelled() => {}
            }
        }
        self.desired_vus.store(0, Ordering::SeqCst);
        handles
    }

    async fn closed_vu(self: Arc<Self>, id: u32) {
        let mut vu = Vu::new(&self, id);
        loop {
            if self.ending.is_cancelled() {
                break;
            }
            if id >= self.desired_vus.load(Ordering::SeqCst) {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(50)) => {}
                    _ = self.ending.cancelled() => break,
                }
                continue;
            }
            let Some(iteration) = self.reserve_iteration() else { break };
            self.active_vus.fetch_add(1, Ordering::SeqCst);
            vu.iterate(iteration, Instant::now()).await;
            self.active_vus.fetch_sub(1, Ordering::SeqCst);
            // Iterations without I/O (a zero-count loop) must not hold the worker either.
            tokio::task::yield_now().await;
        }
    }

    /// Open model: iterations at the stages' rate, each on an idle VU.
    async fn run_open(self: &Arc<Self>) -> Vec<JoinHandle<()>> {
        type Idle = Arc<Mutex<Vec<mpsc::Sender<(u64, Instant)>>>>;
        let idle: Idle = Arc::new(Mutex::new(Vec::new()));
        let mut handles = Vec::new();
        let mut spawned = 0u32;
        let spawn_vu = |id: u32, first: Option<(u64, Instant)>, handles: &mut Vec<JoinHandle<()>>| {
            let run = self.clone();
            let idle = idle.clone();
            handles.push(self.rt.spawn(async move { run.open_vu(id, idle, first).await }));
        };
        for _ in 0..self.plan.pre_allocated_vus {
            spawn_vu(spawned, None, &mut handles);
            spawned += 1;
        }
        self.started_vus.store(spawned, Ordering::SeqCst);
        let start = self.started;
        let mut next = start;
        loop {
            let elapsed = next.saturating_duration_since(start).as_secs_f64();
            if self.ending.is_cancelled() || elapsed >= self.plan.duration_sec {
                break;
            }
            let rate = target_at(&self.plan.stages, elapsed);
            self.desired_vus.store(spawned, Ordering::Relaxed);
            if rate < 0.5 {
                // Too slow to schedule one iteration ahead: look again shortly.
                next += Duration::from_millis(50);
                tokio::select! {
                    _ = tokio::time::sleep_until(tokio::time::Instant::from_std(next)) => {}
                    _ = self.ending.cancelled() => break,
                }
                continue;
            }
            tokio::select! {
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(next)) => {}
                _ = self.ending.cancelled() => break,
            }
            // Far behind (the runtime was starved): those iterations are lost.
            let now = Instant::now();
            if now > next + Duration::from_secs(1) {
                let behind = now.duration_since(next).as_secs_f64();
                self.dropped.fetch_add((behind * rate) as u64, Ordering::Relaxed);
                next = now;
            }
            let Some(iteration) = self.reserve_iteration() else { break };
            let work = (iteration, next);
            let sender = idle.lock().unwrap().pop();
            match sender {
                Some(tx) => {
                    if tx.try_send(work).is_err() {
                        self.dropped.fetch_add(1, Ordering::Relaxed);
                    }
                }
                None if spawned < self.plan.max_vus => {
                    spawn_vu(spawned, Some(work), &mut handles);
                    spawned += 1;
                    self.started_vus.store(spawned, Ordering::SeqCst);
                }
                None => {
                    self.iterations.fetch_sub(1, Ordering::SeqCst);
                    self.dropped.fetch_add(1, Ordering::Relaxed);
                }
            }
            next += Duration::from_secs_f64(1.0 / rate);
        }
        handles
    }

    async fn open_vu(
        self: Arc<Self>,
        id: u32,
        idle: Arc<Mutex<Vec<mpsc::Sender<(u64, Instant)>>>>,
        mut first: Option<(u64, Instant)>,
    ) {
        let (tx, mut rx) = mpsc::channel::<(u64, Instant)>(1);
        let mut vu = Vu::new(&self, id);
        loop {
            let (iteration, due) = match first.take() {
                Some(work) => work,
                None => {
                    idle.lock().unwrap().push(tx.clone());
                    tokio::select! {
                        work = rx.recv() => match work {
                            Some(work) => work,
                            None => break,
                        },
                        _ = self.ending.cancelled() => break,
                    }
                }
            };
            self.active_vus.fetch_add(1, Ordering::SeqCst);
            vu.iterate(iteration, due).await;
            self.active_vus.fetch_sub(1, Ordering::SeqCst);
            // Iterations without I/O (a zero-count loop) must not hold the worker either.
            tokio::task::yield_now().await;
            if self.kill.is_cancelled() {
                break;
            }
        }
    }

    async fn tick_seconds(self: Arc<Self>) {
        let mut second = 0u64;
        loop {
            let at = self.started + Duration::from_secs(second + 1);
            let finished = tokio::select! {
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(at)) => false,
                _ = self.done.cancelled() => true,
            };
            let vus = self.active_vus.load(Ordering::Relaxed);
            self.metrics.lock().unwrap().roll(second, vus);
            second += 1;
            if finished {
                break;
            }
            self.check_abort();
        }
    }

    fn abort(&self, graceful: bool, reason: String) {
        self.aborted.store(true, Ordering::SeqCst);
        self.stop(graceful, Some(reason));
    }

    fn check_abort(&self) {
        if self.ending.is_cancelled() {
            return;
        }
        let (requests, unsendable, example) = {
            let m = self.metrics.lock().unwrap();
            let kinds = ["invalid", "denied"];
            let unsendable: u64 = kinds.iter().map(|k| m.errors.get(*k).copied().unwrap_or(0)).sum();
            let example = kinds.iter().find_map(|k| m.error_examples.get(*k).cloned());
            (m.requests, unsendable, example)
        };
        if requests < ABORT_WARMUP_REQUESTS {
            return;
        }
        // Every request failed before it was sent (an invalid URL, a network
        // rule): the rest would too, as fast as the VUs can loop.
        if unsendable == requests {
            self.abort(
                false,
                format!("No request could be sent ({}); the test was stopped.", example.unwrap_or_default()),
            );
            return;
        }
        let statuses = self.thresholds();
        for (status, threshold) in statuses.iter().zip(self.plan.thresholds.iter()) {
            if threshold.abort_on_fail && !status.ok {
                let value = status.value.map(|v| format!("{v:.2}")).unwrap_or_else(|| "?".into());
                self.abort(
                    true,
                    format!(
                        "Threshold {} {} {} failed (value {value}); the test was stopped.",
                        status.metric, status.op, status.limit
                    ),
                );
                return;
            }
        }
    }

    pub fn thresholds(&self) -> Vec<ThresholdStatus> {
        let metrics = self.metrics.lock().unwrap();
        let elapsed = self.started.elapsed().as_secs_f64().max(0.001);
        self.plan
            .thresholds
            .iter()
            .map(|t| {
                let (requests, failed, checks_passed, checks_failed, latency) = match &t.step_id {
                    Some(step_id) => match self.plan.request_steps.iter().position(|(id, _)| id == step_id) {
                        Some(i) => {
                            let s = &metrics.steps[i];
                            (s.requests, s.failed, s.checks_passed, s.checks_failed, summarize(&s.latency))
                        }
                        None => (0, 0, 0, 0, LatencySummary::default()),
                    },
                    None => (
                        metrics.requests,
                        metrics.failed,
                        metrics.checks_passed,
                        metrics.checks_failed,
                        summarize(&metrics.total),
                    ),
                };
                let value = match t.metric.as_str() {
                    _ if requests == 0 => None,
                    "p50" => Some(latency.p50),
                    "p90" => Some(latency.p90),
                    "p95" => Some(latency.p95),
                    "p99" => Some(latency.p99),
                    "avg" => Some(latency.avg),
                    "max" => Some(latency.max),
                    "errorRate" => Some(failed as f64 / requests as f64 * 100.0),
                    "checks" => {
                        let total = checks_passed + checks_failed;
                        Some(if total == 0 { 100.0 } else { checks_passed as f64 / total as f64 * 100.0 })
                    }
                    "rps" => Some(requests as f64 / elapsed),
                    _ => None,
                };
                let ok = match value {
                    None => true,
                    Some(v) => match t.op.as_str() {
                        "<" => v < t.value,
                        "<=" => v <= t.value,
                        ">" => v > t.value,
                        ">=" => v >= t.value,
                        _ => true,
                    },
                };
                ThresholdStatus {
                    id: t.id.clone(),
                    metric: t.metric.clone(),
                    step_id: t.step_id.clone(),
                    op: t.op.clone(),
                    limit: t.value,
                    value,
                    ok,
                }
            })
            .collect()
    }

    pub fn snapshot(&self, since_bucket: usize) -> Snapshot {
        let thresholds = self.thresholds();
        let state = self.state.lock().unwrap();
        let metrics = self.metrics.lock().unwrap();
        let elapsed_ms = match state.finished_at_ms {
            Some(end) => (end - self.started_at_ms).max(0) as f64,
            None => self.started.elapsed().as_secs_f64() * 1000.0,
        };
        Snapshot {
            id: self.id.clone(),
            phase: state.phase,
            model: self.plan.model,
            started_at: self.started_at_ms,
            finished_at: state.finished_at_ms,
            elapsed_sec: (elapsed_ms / 10.0).round() / 100.0,
            duration_sec: self.plan.duration_sec,
            active_vus: self.active_vus.load(Ordering::Relaxed),
            started_vus: self.started_vus.load(Ordering::Relaxed),
            max_vus: self.plan.max_vus,
            iterations: self.iterations.load(Ordering::Relaxed),
            dropped_iterations: self.dropped.load(Ordering::Relaxed),
            requests: metrics.requests,
            failed: metrics.failed,
            bytes: metrics.bytes,
            rps: if elapsed_ms > 0.0 { (metrics.requests as f64 / (elapsed_ms / 1000.0) * 10.0).round() / 10.0 } else { 0.0 },
            checks_passed: metrics.checks_passed,
            checks_failed: metrics.checks_failed,
            latency: summarize(&metrics.total),
            status_codes: metrics.status_codes.iter().map(|(k, v)| (k.to_string(), *v)).collect(),
            errors: metrics.errors.clone().into_iter().collect(),
            error_examples: metrics.error_examples.clone().into_iter().collect(),
            steps: self
                .plan
                .request_steps
                .iter()
                .zip(metrics.steps.iter())
                .map(|((id, name), s)| StepSnapshot {
                    id: id.clone(),
                    name: name.clone(),
                    requests: s.requests,
                    failed: s.failed,
                    bytes: s.bytes,
                    checks_passed: s.checks_passed,
                    checks_failed: s.checks_failed,
                    latency: summarize(&s.latency),
                })
                .collect(),
            buckets: metrics.buckets.iter().skip(since_bucket).cloned().collect(),
            next_bucket: metrics.buckets.len(),
            thresholds,
            stop_reason: state.stop_reason.clone(),
        }
    }
}

async fn futures_join(handles: Vec<JoinHandle<()>>) {
    for h in handles {
        let _ = h.await;
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepSnapshot {
    pub id: String,
    pub name: String,
    pub requests: u64,
    pub failed: u64,
    pub bytes: u64,
    pub checks_passed: u64,
    pub checks_failed: u64,
    pub latency: LatencySummary,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub id: String,
    pub phase: Phase,
    pub model: LoadModel,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub elapsed_sec: f64,
    pub duration_sec: f64,
    pub active_vus: u32,
    pub started_vus: u32,
    pub max_vus: u32,
    pub iterations: u64,
    pub dropped_iterations: u64,
    pub requests: u64,
    pub failed: u64,
    pub bytes: u64,
    pub rps: f64,
    pub checks_passed: u64,
    pub checks_failed: u64,
    pub latency: LatencySummary,
    pub status_codes: Vec<(String, u64)>,
    pub errors: Vec<(String, u64)>,
    pub error_examples: Vec<(String, String)>,
    pub steps: Vec<StepSnapshot>,
    pub buckets: Vec<SecondBucket>,
    pub next_bucket: usize,
    pub thresholds: Vec<ThresholdStatus>,
    pub stop_reason: Option<String>,
}

// --- A virtual user -------------------------------------------------------------------

struct Vu<'a> {
    run: &'a LoadRun,
    id: u32,
    jar: Option<Jar>,
    extracted: HashMap<String, String>,
    row: Option<usize>,
    iteration: u64,
    loops: Vec<u32>,
    rng: u64,
}

fn random_seed() -> u64 {
    let mut buf = [0u8; 8];
    if getrandom::fill(&mut buf).is_err() {
        return 0x9E37_79B9_7F4A_7C15 ^ unix_ms() as u64;
    }
    u64::from_le_bytes(buf) | 1
}

impl<'a> Vu<'a> {
    fn new(run: &'a LoadRun, id: u32) -> Self {
        Vu {
            run,
            id,
            jar: run.plan.http.per_vu_cookies.then(|| Arc::new(Mutex::new(cookie_store::CookieStore::default()))),
            extracted: HashMap::new(),
            row: None,
            iteration: 0,
            loops: Vec::new(),
            rng: random_seed(),
        }
    }

    fn next_random(&mut self) -> u64 {
        // xorshift64*
        let mut x = self.rng;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.rng = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn lookup(&mut self, name: &str) -> Option<String> {
        match name {
            "$vu" => return Some((self.id + 1).to_string()),
            "$iteration" => return Some(self.iteration.to_string()),
            "$timestamp" => return Some((unix_ms() / 1000).to_string()),
            "$randomInt" => return Some((self.next_random() % 1000).to_string()),
            "$guid" | "$randomUUID" => {
                let a = self.next_random();
                let b = self.next_random();
                return Some(format!(
                    "{:08x}-{:04x}-4{:03x}-{:04x}-{:012x}",
                    (a >> 32) as u32,
                    (a >> 16) as u16,
                    (a as u16) & 0x0fff,
                    ((b >> 48) as u16 & 0x3fff) | 0x8000,
                    b & 0xffff_ffff_ffff
                ));
            }
            "$loop.index" => return self.loops.last().map(|i| i.to_string()),
            _ => {}
        }
        if let Some(v) = self.extracted.get(name) {
            return Some(v.clone());
        }
        if let (Some(row), Some(data)) = (self.row, &self.run.plan.data)
            && let Some(v) = data.rows[row].get(name)
        {
            return Some(v.clone());
        }
        if let Some(v) = self.run.overrides.read().unwrap().get(name) {
            return Some(v.clone());
        }
        self.run.plan.variables.get(name).cloned()
    }

    async fn iterate(&mut self, iteration: u64, due: Instant) {
        self.iteration = iteration;
        self.loops.clear();
        if let Some(data) = &self.run.plan.data {
            self.row = Some(match data.mode {
                DataMode::Sequential | DataMode::Unique => (iteration % data.rows.len() as u64) as usize,
                DataMode::Random => (self.next_random() % data.rows.len() as u64) as usize,
            });
        }
        let plan = self.run.plan.clone();
        let mut first = Some(due);
        self.run_steps(&plan.steps, &mut first).await;
    }

    fn run_steps<'s>(
        &'s mut self,
        steps: &'s [Step],
        first: &'s mut Option<Instant>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 's>>
    where
        'a: 's,
    {
        Box::pin(async move {
            for step in steps {
                if self.run.kill.is_cancelled() {
                    return;
                }
                match step {
                    Step::Request(request) => {
                        let due = first.take();
                        self.request(request, due).await;
                        if request.think_time_ms > 0 {
                            self.pause(request.think_time_ms).await;
                        }
                    }
                    Step::Delay(ms) => self.pause(*ms).await,
                    Step::Group(children) => self.run_steps(children, first).await,
                    Step::Loop { count, children } => {
                        for i in 0..*count {
                            if self.run.kill.is_cancelled() {
                                break;
                            }
                            self.loops.push(i);
                            self.run_steps(children, first).await;
                            self.loops.pop();
                        }
                    }
                }
            }
        })
    }

    async fn pause(&self, ms: u64) {
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(ms)) => {}
            _ = self.run.kill.cancelled() => {}
        }
    }

    async fn request(&mut self, step: &RequestStep, due: Option<Instant>) {
        let url = step.url.render(|n| self.lookup(n));
        let headers: Vec<(String, String)> = step
            .headers
            .iter()
            .map(|(name, value)| (name.clone(), value.render(|n| self.lookup(n))))
            .collect();
        let body = match &step.body {
            Some(Body::Text(t)) => Some(Bytes::from(t.render(|n| self.lookup(n)))),
            Some(Body::Bytes(b)) => Some(b.clone()),
            None => None,
        };
        let http = &self.run.plan.http;
        let input = Input {
            method: step.method.clone(),
            url,
            headers,
            body,
            follow_redirects: http.follow_redirects,
            max_redirects: 20,
            timeout: Some(Duration::from_millis(http.timeout_ms.max(1))),
            jar: self.jar.clone(),
            max_body_bytes: http.max_body_bytes.max(1),
            default_headers: true,
            auth: step.auth.clone(),
        };
        let started = Instant::now();
        let result = transport::send(self.run.client.clone(), self.run.allow.clone(), input, self.run.kill.child_token()).await;
        let from = due.map(|d| d.min(started)).unwrap_or(started);
        let latency_us = Instant::now().duration_since(from).as_micros() as u64;
        match result {
            Ok(out) => {
                let (passed, failed) = self.check(step, &out);
                self.run.metrics.lock().unwrap().record(
                    &Sample {
                        step: step.index,
                        latency_us,
                        failed: out.status >= 400,
                        status: Some(out.status),
                        bytes: out.wire_bytes as u64,
                        error_kind: None,
                        checks_passed: passed,
                        checks_failed: failed,
                    },
                    None,
                );
            }
            // Cancelled by a stop: not a result.
            Err(Failure::Aborted) => {}
            Err(failure) => {
                let (kind, message) = match &failure {
                    Failure::Timeout(ms) => ("timeout", format!("No response within {ms} ms")),
                    Failure::AccessDenied(m) => ("denied", m.clone()),
                    Failure::InvalidUrl(m) | Failure::InvalidHeader(m) => ("invalid", m.clone()),
                    Failure::TooManyRedirects(n) => ("redirects", format!("More than {n} redirects")),
                    Failure::BodyTooLarge(n) => ("bodySize", format!("Body over {n} bytes")),
                    Failure::Network(m) => (classify_error(m), m.clone()),
                    Failure::Auth(m) => ("auth", m.clone()),
                    Failure::Aborted => unreachable!(),
                };
                let checks_failed = step.assertions.len() as u32;
                self.run.metrics.lock().unwrap().record(
                    &Sample {
                        step: step.index,
                        latency_us,
                        failed: true,
                        status: None,
                        bytes: 0,
                        error_kind: Some(kind),
                        checks_passed: 0,
                        checks_failed,
                    },
                    Some(&message),
                );
                // A request that failed before any I/O (an invalid URL, a
                // network rule) never gave the worker back: without this a VU
                // loops on it and starves the timers (ticker, controller).
                tokio::task::yield_now().await;
            }
        }
    }

    /// Runs the step's assertions and extractors; returns (passed, failed).
    fn check(&mut self, step: &RequestStep, out: &transport::Output) -> (u32, u32) {
        if step.assertions.is_empty() && step.extractors.is_empty() {
            return (0, 0);
        }
        let meta = ResponseMeta {
            status: out.status,
            headers: out
                .headers
                .iter()
                .map(|(name, value)| NameValue { name: name.clone(), value: value.clone() })
                .collect(),
            cookies: out
                .headers
                .iter()
                .filter(|(name, _)| name.eq_ignore_ascii_case("set-cookie"))
                .filter_map(|(_, value)| {
                    let pair = value.split(';').next()?;
                    let (name, value) = pair.split_once('=')?;
                    Some(NameValue { name: name.trim().to_string(), value: value.trim().to_string() })
                })
                .collect(),
            response_time_ms: out.timings.total_ms,
            size_bytes: out.body.len() as f64,
        };
        let text = if step.needs_body { String::from_utf8_lossy(&out.body).into_owned() } else { String::new() };
        let response = Response::new(&meta, &text);
        let mut passed = 0;
        let mut failed = 0;
        for assertion in &step.assertions {
            let rule = AssertionInput {
                target: assertion.target.as_ref().map(|t| t.render(|n| self.lookup(n))),
                expected: assertion.expected.as_ref().map(|t| t.render(|n| self.lookup(n))),
                ..assertion.rule.clone()
            };
            if evaluate_assertion(&response, &rule).passed {
                passed += 1;
            } else {
                failed += 1;
            }
        }
        for extractor in &step.extractors {
            let out = evaluate_extractor(&response, &extractor.rule);
            if out.ok
                && let Some(value) = out.value
            {
                self.extracted.insert(extractor.var_name.clone(), value);
            }
        }
        (passed, failed)
    }
}
