use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use nsh_core::prelude::*;

use super::executor::{LoadRun, raise_open_files_limit};
use super::plan::{PlanInput, compile};
use crate::http::transport::AllowFn;

fn runs() -> MutexGuard<'static, HashMap<String, Arc<LoadRun>>> {
    static RUNS: OnceLock<Mutex<HashMap<String, Arc<LoadRun>>>> = OnceLock::new();
    RUNS.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap()
}

fn run(id: &str) -> Option<Arc<LoadRun>> {
    runs().get(id).cloned()
}

static NEXT_RUN: AtomicU64 = AtomicU64::new(1);

/// Load tests on the extension's runtime: the app starts one with a compiled plan and polls its snapshot.
#[module]
pub struct LoadTest;

#[module]
impl LoadTest {
    /// Starts the load test `planJson` describes (the app's compiled plan) and returns its id. Rejects a plan over the limits (10,000 VUs, 100,000 iterations per second, 2 hours) or one needing more open files than the system allows.
    pub async fn start(plan_json: String, sys: System) -> Result<String, String> {
        let input: PlanInput = serde_json::from_str(&plan_json).map_err(|e| format!("Invalid load test plan: {e}"))?;
        let plan = compile(input)?;
        let access = sys.access.clone();
        let allow: AllowFn = Arc::new(move |method, url| access.allows_http(method, url));
        let id = format!("load-{}-{}", std::process::id(), NEXT_RUN.fetch_add(1, Ordering::Relaxed));
        let started = LoadRun::start(id.clone(), plan, allow)?;
        runs().insert(id.clone(), started);
        Ok(id)
    }

    /// The test's state, totals, per-step statistics, thresholds and the per-second buckets from `sinceBucket` on, as JSON; `null` for an unknown id.
    pub async fn snapshot(run_id: String, since_bucket: f64) -> Result<String, String> {
        let Some(run) = run(&run_id) else { return Ok("null".into()) };
        let since = if since_bucket.is_finite() && since_bucket > 0.0 { since_bucket as usize } else { 0 };
        serde_json::to_string(&run.snapshot(since)).map_err(|e| e.to_string())
    }

    /// Stops the test: `graceful` lets running iterations finish (up to the plan's graceful stop), else requests are cancelled at once. False for an unknown id.
    pub fn stop(run_id: String, graceful: bool) -> bool {
        match run(&run_id) {
            Some(r) => {
                r.stop(graceful, Some("Stopped by the user.".into()));
                true
            }
            None => false,
        }
    }

    /// Sets a variable every VU reads from now on (a refreshed token). False for an unknown id.
    pub fn set_variable(run_id: String, name: String, value: String) -> bool {
        match run(&run_id) {
            Some(r) => {
                r.set_variable(name, value);
                true
            }
            None => false,
        }
    }

    /// Frees a finished test's measurements. False when it is unknown or still running.
    pub fn forget(run_id: String) -> bool {
        let mut map = runs();
        match map.get(&run_id) {
            Some(r) if r.is_finished() => {
                if let Some(run) = map.remove(&run_id) {
                    run.release();
                }
                true
            }
            _ => false,
        }
    }

    /// The open-files limit after raising it as far as the system allows.
    pub fn open_files_limit() -> f64 {
        raise_open_files_limit() as f64
    }
}
