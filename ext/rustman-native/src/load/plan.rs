//! A load test as the app compiles it (JSON), and the same plan prepared to
//! run: `{{variable}}` templates split once into literal and variable parts,
//! signing specs parsed, limits checked.

use std::collections::HashMap;
use std::sync::Arc;

use base64::Engine as _;
use bytes::Bytes;
use serde::Deserialize;

use crate::auth::dynamic::DynamicAuth;
use crate::checks::model::{AssertionInput, ExtractorInput};

pub const MAX_VUS: u32 = 10_000;
pub const MAX_RPS: f64 = 100_000.0;
pub const MAX_DURATION_SEC: f64 = 7_200.0;
pub const MAX_GRACEFUL_STOP_SEC: f64 = 30.0;

#[derive(Debug, Clone, Copy, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum LoadModel {
    /// Closed model: a number of virtual users loop the steps.
    Vus,
    /// Open model: iterations start at a rate, whatever the server's speed.
    Arrival,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stage {
    pub duration_sec: f64,
    /// VUs (closed model) or iterations per second (open model) at the stage's end.
    pub target: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HttpOptions {
    pub timeout_ms: u64,
    pub keep_alive: bool,
    pub follow_redirects: bool,
    /// Each VU keeps its own cookie jar (else no cookies are kept).
    pub per_vu_cookies: bool,
    pub max_body_bytes: usize,
}

impl Default for HttpOptions {
    fn default() -> Self {
        HttpOptions {
            timeout_ms: 30_000,
            keep_alive: true,
            follow_redirects: true,
            per_vu_cookies: false,
            max_body_bytes: 10 * 1024 * 1024,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct NameTemplate {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractorSpec {
    #[serde(flatten)]
    pub rule: ExtractorInput,
    pub var_name: String,
}

// Ids and names of blocks are part of the plan's shape; only requests use theirs.
#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum StepInput {
    #[serde(rename_all = "camelCase")]
    Request {
        id: String,
        name: String,
        method: String,
        url: String,
        #[serde(default)]
        headers: Vec<NameTemplate>,
        #[serde(default)]
        body: Option<String>,
        #[serde(default)]
        body_base64: Option<String>,
        #[serde(default)]
        assertions: Vec<AssertionInput>,
        #[serde(default)]
        extractors: Vec<ExtractorSpec>,
        #[serde(default)]
        auth: Option<serde_json::Value>,
        #[serde(default)]
        think_time_ms: u64,
    },
    Delay {
        id: String,
        ms: u64,
    },
    Group {
        id: String,
        #[serde(default)]
        name: String,
        children: Vec<StepInput>,
    },
    Loop {
        id: String,
        #[serde(default)]
        name: String,
        count: u32,
        children: Vec<StepInput>,
    },
}

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum DataMode {
    /// Each iteration takes the next row, wrapping around.
    #[default]
    Sequential,
    Random,
    /// Each row once; the run stops when they run out.
    Unique,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DataInput {
    pub rows: Vec<HashMap<String, String>>,
    #[serde(default)]
    pub mode: DataMode,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThresholdInput {
    pub id: String,
    /// `p50` `p90` `p95` `p99` `avg` `max` (ms), `errorRate` and `checks` (%), `rps`.
    pub metric: String,
    #[serde(default)]
    pub step_id: Option<String>,
    /// `<` `<=` `>` `>=`.
    pub op: String,
    pub value: f64,
    #[serde(default)]
    pub abort_on_fail: bool,
}

fn default_graceful() -> f64 {
    30.0
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanInput {
    pub model: LoadModel,
    pub stages: Vec<Stage>,
    #[serde(default)]
    pub pre_allocated_vus: Option<u32>,
    #[serde(default)]
    pub max_vus: Option<u32>,
    #[serde(default)]
    pub max_iterations: Option<u64>,
    #[serde(default = "default_graceful")]
    pub graceful_stop_sec: f64,
    #[serde(default)]
    pub http: HttpOptions,
    pub steps: Vec<StepInput>,
    #[serde(default)]
    pub variables: HashMap<String, String>,
    #[serde(default)]
    pub data: Option<DataInput>,
    #[serde(default)]
    pub thresholds: Vec<ThresholdInput>,
}

// --- Templates ------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum Part {
    Lit(String),
    Var(String),
}

/// A string with `{{name}}` parts, parsed once.
#[derive(Debug, Clone, PartialEq)]
pub struct Template(pub Vec<Part>);

impl Template {
    pub fn parse(text: &str) -> Template {
        let mut parts = Vec::new();
        let mut rest = text;
        while let Some(start) = rest.find("{{") {
            let Some(len) = rest[start + 2..].find("}}") else { break };
            let name = rest[start + 2..start + 2 + len].trim();
            let valid = !name.is_empty()
                && name.chars().all(|c| c.is_ascii_alphanumeric() || "_.$-".contains(c));
            if !valid {
                parts.push(Part::Lit(rest[..start + 2].to_string()));
                rest = &rest[start + 2..];
                continue;
            }
            if start > 0 {
                parts.push(Part::Lit(rest[..start].to_string()));
            }
            parts.push(Part::Var(name.to_string()));
            rest = &rest[start + 2 + len + 2..];
        }
        if !rest.is_empty() {
            parts.push(Part::Lit(rest.to_string()));
        }
        // Merge adjacent literals.
        let mut merged: Vec<Part> = Vec::with_capacity(parts.len());
        for part in parts {
            match (merged.last_mut(), part) {
                (Some(Part::Lit(prev)), Part::Lit(next)) => prev.push_str(&next),
                (_, part) => merged.push(part),
            }
        }
        Template(merged)
    }

    /// Fills the variables `lookup` knows; unknown ones stay as `{{name}}`.
    pub fn render(&self, mut lookup: impl FnMut(&str) -> Option<String>) -> String {
        let mut out = String::new();
        for part in &self.0 {
            match part {
                Part::Lit(s) => out.push_str(s),
                Part::Var(name) => match lookup(name) {
                    Some(value) => out.push_str(&value),
                    None => {
                        out.push_str("{{");
                        out.push_str(name);
                        out.push_str("}}");
                    }
                },
            }
        }
        out
    }
}

// --- The compiled plan --------------------------------------------------------------

#[derive(Debug)]
pub enum Body {
    Text(Template),
    Bytes(Bytes),
}

#[derive(Debug)]
pub struct CompiledAssertion {
    pub rule: AssertionInput,
    pub target: Option<Template>,
    pub expected: Option<Template>,
}

#[derive(Debug)]
pub struct RequestStep {
    /// Index into the run's per-step metrics (`CompiledPlan::request_steps` has its id and name).
    pub index: usize,
    pub method: String,
    pub url: Template,
    pub headers: Vec<(String, Template)>,
    pub body: Option<Body>,
    pub assertions: Vec<CompiledAssertion>,
    pub extractors: Vec<ExtractorSpec>,
    pub auth: Option<DynamicAuth>,
    pub think_time_ms: u64,
    /// Whether checks read the body (else it is not decoded into text).
    pub needs_body: bool,
}

#[derive(Debug)]
pub enum Step {
    Request(Arc<RequestStep>),
    Delay(u64),
    Group(Vec<Step>),
    Loop { count: u32, children: Vec<Step> },
}

#[derive(Debug)]
pub struct CompiledPlan {
    pub model: LoadModel,
    pub stages: Vec<Stage>,
    pub pre_allocated_vus: u32,
    pub max_vus: u32,
    pub max_iterations: Option<u64>,
    pub graceful_stop_sec: f64,
    pub http: HttpOptions,
    pub steps: Vec<Step>,
    /// Request steps by index: id and name.
    pub request_steps: Vec<(String, String)>,
    pub variables: HashMap<String, String>,
    pub data: Option<DataInput>,
    pub thresholds: Vec<ThresholdInput>,
    pub duration_sec: f64,
}

fn body_sources_need_text(source: &str) -> bool {
    matches!(source, "body" | "jsonpath" | "regex")
}

fn compile_steps(
    inputs: &[StepInput],
    request_steps: &mut Vec<(String, String)>,
) -> Result<Vec<Step>, String> {
    let mut out = Vec::with_capacity(inputs.len());
    for input in inputs {
        out.push(match input {
            StepInput::Request {
                id,
                name,
                method,
                url,
                headers,
                body,
                body_base64,
                assertions,
                extractors,
                auth,
                think_time_ms,
            } => {
                let body = match (body, body_base64) {
                    (_, Some(b64)) => Some(Body::Bytes(Bytes::from(
                        base64::engine::general_purpose::STANDARD
                            .decode(b64)
                            .map_err(|e| format!("Step \"{name}\": the body is not valid base64: {e}"))?,
                    ))),
                    (Some(text), None) => Some(Body::Text(Template::parse(text))),
                    (None, None) => None,
                };
                let auth = match auth {
                    Some(value) if !value.is_null() => Some(
                        serde_json::from_value::<DynamicAuth>(value.clone())
                            .map_err(|e| format!("Step \"{name}\": invalid signing settings: {e}"))?,
                    ),
                    _ => None,
                };
                let needs_body = assertions.iter().any(|a| body_sources_need_text(&a.source))
                    || extractors.iter().any(|e| body_sources_need_text(&e.rule.source));
                let index = request_steps.len();
                request_steps.push((id.clone(), name.clone()));
                Step::Request(Arc::new(RequestStep {
                    index,
                    method: method.trim().to_ascii_uppercase(),
                    url: Template::parse(url),
                    headers: headers.iter().map(|h| (h.name.clone(), Template::parse(&h.value))).collect(),
                    body,
                    assertions: assertions
                        .iter()
                        .map(|a| CompiledAssertion {
                            rule: a.clone(),
                            target: a.target.as_deref().map(Template::parse),
                            expected: a.expected.as_deref().map(Template::parse),
                        })
                        .collect(),
                    extractors: extractors.clone(),
                    auth,
                    think_time_ms: (*think_time_ms).min(600_000),
                    needs_body,
                }))
            }
            StepInput::Delay { ms, .. } => Step::Delay((*ms).min(600_000)),
            StepInput::Group { children, .. } => Step::Group(compile_steps(children, request_steps)?),
            StepInput::Loop { count, children, .. } => Step::Loop {
                count: (*count).min(10_000),
                children: compile_steps(children, request_steps)?,
            },
        });
    }
    Ok(out)
}

pub fn compile(input: PlanInput) -> Result<CompiledPlan, String> {
    if input.stages.is_empty() {
        return Err("A load test needs at least one stage.".into());
    }
    let mut duration = 0.0;
    for stage in &input.stages {
        if !stage.duration_sec.is_finite() || stage.duration_sec <= 0.0 {
            return Err("Each stage needs a duration above zero.".into());
        }
        if !stage.target.is_finite() || stage.target < 0.0 {
            return Err("Stage targets cannot be negative.".into());
        }
        duration += stage.duration_sec;
    }
    if duration > MAX_DURATION_SEC {
        return Err(format!("A load test runs at most {} minutes.", MAX_DURATION_SEC / 60.0));
    }
    let peak = input.stages.iter().map(|s| s.target).fold(0.0_f64, f64::max);
    let (pre, max) = match input.model {
        LoadModel::Vus => {
            if peak > MAX_VUS as f64 {
                return Err(format!("At most {MAX_VUS} virtual users."));
            }
            (0, peak.ceil() as u32)
        }
        LoadModel::Arrival => {
            if peak > MAX_RPS {
                return Err(format!("At most {MAX_RPS} iterations per second."));
            }
            let max = input.max_vus.unwrap_or(100).clamp(1, MAX_VUS);
            (input.pre_allocated_vus.unwrap_or(max.min(10)).min(max), max)
        }
    };
    let mut request_steps = Vec::new();
    let steps = compile_steps(&input.steps, &mut request_steps)?;
    if request_steps.is_empty() {
        return Err("A load test needs at least one request.".into());
    }
    if let Some(data) = &input.data
        && data.rows.is_empty()
    {
        return Err("The data file has no rows.".into());
    }
    Ok(CompiledPlan {
        model: input.model,
        stages: input.stages,
        pre_allocated_vus: pre,
        max_vus: max,
        max_iterations: input.max_iterations.filter(|n| *n > 0),
        graceful_stop_sec: input.graceful_stop_sec.clamp(0.0, MAX_GRACEFUL_STOP_SEC),
        http: input.http,
        steps,
        request_steps,
        variables: input.variables,
        data: input.data,
        thresholds: input.thresholds,
        duration_sec: duration,
    })
}

/// The stages' target at `elapsed` seconds: linear from the previous stage's target (0 first).
pub fn target_at(stages: &[Stage], elapsed: f64) -> f64 {
    let mut start = 0.0;
    let mut from = 0.0;
    for stage in stages {
        let end = start + stage.duration_sec;
        if elapsed < end {
            let t = ((elapsed - start) / stage.duration_sec).clamp(0.0, 1.0);
            return from + (stage.target - from) * t;
        }
        start = end;
        from = stage.target;
    }
    from
}
