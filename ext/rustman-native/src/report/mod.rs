//! Run reports as files: a self-contained HTML page, JUnit XML (one
//! `testsuite` per iteration, one `testcase` per request step) or JSON.
//!
//! Reports and step results are the JSON the TypeScript side stores; fields
//! are read by name and missing ones fall back to empty values. Steps are
//! pushed one at a time in `seq` order, so a report of any size streams
//! from the database to the file.

pub mod js;
#[cfg(test)]
mod tests;

use std::fmt::Write as _;
use std::io::{self, Write};

use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReportFormat {
    Html,
    Junit,
    Json,
}

impl ReportFormat {
    pub fn parse(name: &str) -> Option<Self> {
        match name.trim().to_ascii_lowercase().as_str() {
            "html" => Some(Self::Html),
            "junit" | "xml" => Some(Self::Junit),
            "json" => Some(Self::Json),
            _ => None,
        }
    }
}

fn str_field<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn num_field(value: &Value, key: &str) -> f64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn opt_num(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64)
}

fn array_field<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

fn step_path(step: &Value) -> String {
    let parts: Vec<&str> = array_field(step, "path").iter().filter_map(Value::as_str).collect();
    if parts.is_empty() { str_field(step, "name").to_string() } else { parts.join(" / ") }
}

/// Characters XML 1.0 does not allow are dropped; the rest are escaped.
fn escape_xml(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            '\t' | '\n' | '\r' => out.push(ch),
            c if (c as u32) < 0x20 || c == '\u{FFFE}' || c == '\u{FFFF}' => {}
            c => out.push(c),
        }
    }
    out
}

fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

/// `2026-12-22T08:30:00.123Z` for Unix milliseconds.
pub fn iso_utc(millis: f64) -> String {
    if !millis.is_finite() || millis <= 0.0 {
        return String::new();
    }
    let ms = millis as i64;
    let secs = ms.div_euclid(1000);
    let frac = ms.rem_euclid(1000);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{frac:03}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

fn format_duration(ms: f64) -> String {
    if ms < 1000.0 {
        format!("{} ms", ms.round() as i64)
    } else if ms < 60_000.0 {
        format!("{:.2} s", ms / 1000.0)
    } else {
        let total = (ms / 1000.0).round() as i64;
        format!("{} min {} s", total / 60, total % 60)
    }
}

fn format_bytes(bytes: f64) -> String {
    if bytes < 1024.0 {
        format!("{} B", bytes as i64)
    } else if bytes < 1024.0 * 1024.0 {
        format!("{:.1} KB", bytes / 1024.0)
    } else {
        format!("{:.2} MB", bytes / (1024.0 * 1024.0))
    }
}

struct TestCounts {
    passed: usize,
    failed: usize,
    skipped: usize,
}

fn count_tests(step: &Value) -> TestCounts {
    let mut counts = TestCounts { passed: 0, failed: 0, skipped: 0 };
    for t in array_field(step, "tests") {
        if t.get("skipped").and_then(Value::as_bool).unwrap_or(false) {
            counts.skipped += 1;
        } else if t.get("passed").and_then(Value::as_bool).unwrap_or(false) {
            counts.passed += 1;
        } else {
            counts.failed += 1;
        }
    }
    counts
}

/// Lines describing what went wrong in a step: failed tests, script errors, the error, warnings.
fn problem_lines(step: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    for t in array_field(step, "tests") {
        let skipped = t.get("skipped").and_then(Value::as_bool).unwrap_or(false);
        let passed = t.get("passed").and_then(Value::as_bool).unwrap_or(false);
        if !passed && !skipped {
            let err = str_field(t, "error");
            lines.push(if err.is_empty() {
                format!("✗ {}", str_field(t, "name"))
            } else {
                format!("✗ {} — {err}", str_field(t, "name"))
            });
        }
    }
    for e in array_field(step, "scriptErrors") {
        lines.push(format!("Script error: {}", str_field(e, "message")));
    }
    let msg = str_field(step, "errorMessage");
    if !msg.is_empty() {
        lines.push(msg.to_string());
    }
    for w in array_field(step, "warnings").iter().filter_map(Value::as_str) {
        lines.push(format!("Warning: {w}"));
    }
    lines
}

fn exchange_line(step: &Value) -> String {
    let status = match opt_num(step, "status") {
        Some(s) => format!("{} {}", s as i64, str_field(step, "statusText")).trim_end().to_string(),
        None => "no response".to_string(),
    };
    format!(
        "{} {} → {} ({})",
        str_field(step, "method"),
        str_field(step, "url"),
        status,
        format_duration(num_field(step, "elapsedMs"))
    )
}

struct SuiteBuffer {
    iteration: i64,
    cases: String,
    tests: usize,
    failures: usize,
    errors: usize,
    skipped: usize,
    time_ms: f64,
    started_at: f64,
}

enum Body {
    Json { first: bool },
    Junit { suite: Option<SuiteBuffer> },
    Html { iteration: Option<i64> },
}

/// Writes one report; push its steps in `seq` order, then `finish`.
pub struct ReportRenderer<W: Write> {
    out: W,
    report: Value,
    body: Body,
}

impl<W: Write> ReportRenderer<W> {
    pub fn new(format: ReportFormat, report: &Value, mut out: W) -> io::Result<Self> {
        let body = match format {
            ReportFormat::Json => {
                out.write_all(b"{\"format\":\"rustman-run-report\",\"version\":1,\"report\":")?;
                serde_json::to_writer(&mut out, report)?;
                out.write_all(b",\"steps\":[")?;
                Body::Json { first: true }
            }
            ReportFormat::Junit => {
                let totals = report.get("totals").cloned().unwrap_or(Value::Null);
                let duration = (num_field(report, "finishedAt") - num_field(report, "startedAt")).max(0.0);
                write!(
                    out,
                    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<testsuites name=\"{}\" tests=\"{}\" failures=\"{}\" errors=\"{}\" skipped=\"{}\" time=\"{:.3}\">\n",
                    escape_xml(str_field(report, "sourceName")),
                    num_field(&totals, "steps") as i64,
                    num_field(&totals, "failed") as i64,
                    num_field(&totals, "errors") as i64,
                    num_field(&totals, "skipped") as i64,
                    duration / 1000.0
                )?;
                Body::Junit { suite: None }
            }
            ReportFormat::Html => {
                write_html_head(&mut out, report)?;
                Body::Html { iteration: None }
            }
        };
        Ok(Self { out, report: report.clone(), body })
    }

    pub fn push_step(&mut self, step: &Value) -> io::Result<()> {
        match &mut self.body {
            Body::Json { first } => {
                if !*first {
                    self.out.write_all(b",")?;
                }
                *first = false;
                self.out.write_all(b"\n")?;
                serde_json::to_writer(&mut self.out, step)?;
            }
            Body::Junit { suite } => {
                let iteration = num_field(step, "iteration") as i64;
                if suite.as_ref().is_some_and(|s| s.iteration != iteration) {
                    let done = suite.take().expect("checked above");
                    write_suite(&mut self.out, &self.report, done)?;
                }
                let buffer = suite.get_or_insert_with(|| SuiteBuffer {
                    iteration,
                    cases: String::new(),
                    tests: 0,
                    failures: 0,
                    errors: 0,
                    skipped: 0,
                    time_ms: 0.0,
                    started_at: num_field(step, "startedAt"),
                });
                push_testcase(buffer, &self.report, step);
            }
            Body::Html { iteration } => {
                let it = num_field(step, "iteration") as i64;
                if *iteration != Some(it) {
                    if iteration.is_some() {
                        self.out.write_all(b"</tbody></table></section>\n")?;
                    }
                    write!(
                        self.out,
                        "<section><h2>Iteration {}</h2><table><thead><tr><th>Result</th><th>Step</th><th>Request</th><th>Status</th><th>Time</th><th>Size</th><th>Tests</th></tr></thead><tbody>\n",
                        it + 1
                    )?;
                    *iteration = Some(it);
                }
                write_html_step(&mut self.out, step)?;
            }
        }
        Ok(())
    }

    pub fn finish(mut self) -> io::Result<W> {
        match &mut self.body {
            Body::Json { .. } => self.out.write_all(b"\n]}\n")?,
            Body::Junit { suite } => {
                if let Some(done) = suite.take() {
                    write_suite(&mut self.out, &self.report, done)?;
                }
                self.out.write_all(b"</testsuites>\n")?;
            }
            Body::Html { iteration } => {
                if iteration.is_some() {
                    self.out.write_all(b"</tbody></table></section>\n")?;
                } else {
                    self.out.write_all(b"<p class=\"empty\">No steps ran.</p>\n")?;
                }
                self.out.write_all(b"</main></body></html>\n")?;
            }
        }
        self.out.flush()?;
        Ok(self.out)
    }
}

fn push_testcase(suite: &mut SuiteBuffer, report: &Value, step: &Value) {
    let outcome = str_field(step, "outcome");
    let elapsed = num_field(step, "elapsedMs");
    suite.tests += 1;
    suite.time_ms += elapsed;
    let path: Vec<&str> = array_field(step, "path").iter().filter_map(Value::as_str).collect();
    let classname = if path.len() > 1 {
        format!("{}.{}", str_field(report, "sourceName"), path[..path.len() - 1].join("."))
    } else {
        str_field(report, "sourceName").to_string()
    };
    let _ = write!(
        suite.cases,
        "    <testcase name=\"{}\" classname=\"{}\" time=\"{:.3}\">\n",
        escape_xml(&step_path(step)),
        escape_xml(&classname),
        elapsed / 1000.0
    );
    let problems = problem_lines(step);
    match outcome {
        "failed" => {
            suite.failures += 1;
            let first = problems.first().cloned().unwrap_or_else(|| "Failed".into());
            let _ = write!(
                suite.cases,
                "      <failure message=\"{}\" type=\"AssertionFailure\">{}</failure>\n",
                escape_xml(&first),
                escape_xml(&problems.join("\n"))
            );
        }
        "error" => {
            suite.errors += 1;
            let first = problems.first().cloned().unwrap_or_else(|| "Error".into());
            let _ = write!(
                suite.cases,
                "      <error message=\"{}\" type=\"RequestError\">{}</error>\n",
                escape_xml(&first),
                escape_xml(&problems.join("\n"))
            );
        }
        "skipped" => {
            suite.skipped += 1;
            let msg = str_field(step, "errorMessage");
            if msg.is_empty() {
                suite.cases.push_str("      <skipped/>\n");
            } else {
                let _ = write!(suite.cases, "      <skipped message=\"{}\"/>\n", escape_xml(msg));
            }
        }
        _ => {}
    }
    let mut out_lines = vec![exchange_line(step)];
    for t in array_field(step, "tests") {
        let mark = if t.get("skipped").and_then(Value::as_bool).unwrap_or(false) {
            "–"
        } else if t.get("passed").and_then(Value::as_bool).unwrap_or(false) {
            "✓"
        } else {
            "✗"
        };
        out_lines.push(format!("{mark} {}", str_field(t, "name")));
    }
    let _ = write!(
        suite.cases,
        "      <system-out>{}</system-out>\n    </testcase>\n",
        escape_xml(&out_lines.join("\n"))
    );
}

fn write_suite<W: Write>(out: &mut W, report: &Value, suite: SuiteBuffer) -> io::Result<()> {
    write!(
        out,
        "  <testsuite name=\"{} · iteration {}\" tests=\"{}\" failures=\"{}\" errors=\"{}\" skipped=\"{}\" time=\"{:.3}\" timestamp=\"{}\">\n{}  </testsuite>\n",
        escape_xml(str_field(report, "sourceName")),
        suite.iteration + 1,
        suite.tests,
        suite.failures,
        suite.errors,
        suite.skipped,
        suite.time_ms / 1000.0,
        iso_utc(suite.started_at),
        suite.cases
    )
}

const HTML_STYLE: &str = r#"
:root{color-scheme:light dark;--bg:#fff;--fg:#1f2328;--muted:#656d76;--border:#d0d7de;--card:#f6f8fa;--pass:#1a7f37;--fail:#cf222e;--err:#bc4c00;--skip:#6e7781}
@media (prefers-color-scheme:dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#8d96a0;--border:#30363d;--card:#161b22;--pass:#3fb950;--fail:#f85149;--err:#db6d28;--skip:#8b949e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif}
header,main{max-width:1200px;margin:0 auto;padding:16px 24px}h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:24px 0 8px}
.meta{color:var(--muted);display:flex;flex-wrap:wrap;gap:4px 18px}.cards{display:flex;flex-wrap:wrap;gap:10px;margin-top:14px}
.card{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:8px 14px;min-width:110px}.card b{display:block;font-size:18px}
.pill{display:inline-block;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:600;color:#fff}
.passed{background:var(--pass)}.failed{background:var(--fail)}.error{background:var(--err)}.skipped,.cancelled,.running{background:var(--skip)}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--border);vertical-align:top}
th{color:var(--muted);font-weight:600;font-size:11px;text-transform:uppercase}td.url{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}
.path{color:var(--muted);font-size:11px}details{margin:2px 0 6px}summary{cursor:pointer;color:var(--muted)}
pre{background:var(--card);border:1px solid var(--border);border-radius:6px;padding:8px;white-space:pre-wrap;word-break:break-all;max-height:420px;overflow:auto;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}
ul.problems{margin:4px 0;padding-left:18px;color:var(--fail)}.empty{color:var(--muted)}
"#;

fn write_html_head<W: Write>(out: &mut W, report: &Value) -> io::Result<()> {
    let totals = report.get("totals").cloned().unwrap_or(Value::Null);
    let status = str_field(report, "status");
    let started = num_field(report, "startedAt");
    let finished = num_field(report, "finishedAt");
    let name = escape_html(str_field(report, "sourceName"));
    let counted = num_field(&totals, "passed") + num_field(&totals, "failed") + num_field(&totals, "errors");
    let pass_rate = if counted > 0.0 {
        format!("{:.1}%", num_field(&totals, "passed") / counted * 100.0)
    } else {
        "–".into()
    };
    let responses = num_field(&totals, "responses");
    let avg = if responses > 0.0 {
        format_duration(num_field(&totals, "responseTimeTotalMs") / responses)
    } else {
        "–".into()
    };
    write!(
        out,
        "<!DOCTYPE html>\n<html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{name} · Rustman run report</title><style>{HTML_STYLE}</style></head><body>\n<header><h1>{name} <span class=\"pill {}\">{}</span></h1><div class=\"meta\">",
        escape_html(status),
        escape_html(status)
    )?;
    let mut meta = vec![
        format!("Run {}", escape_html(str_field(report, "id"))),
        format!("{} run", escape_html(str_field(report, "trigger"))),
        format!("Started {}", iso_utc(started)),
    ];
    if finished > 0.0 {
        meta.push(format!("Duration {}", format_duration((finished - started).max(0.0))));
    }
    let env = str_field(report, "environmentName");
    meta.push(format!("Environment {}", if env.is_empty() { "none".into() } else { escape_html(env) }));
    let data = str_field(report, "dataFileName");
    if !data.is_empty() {
        meta.push(format!("Data {}", escape_html(data)));
    }
    meta.push(format!(
        "Iterations {} / {}",
        num_field(&totals, "iterations") as i64,
        num_field(report, "iterationCount") as i64
    ));
    for m in meta {
        write!(out, "<span>{m}</span>")?;
    }
    out.write_all(b"</div>")?;
    let reason = str_field(report, "stopReason");
    if !reason.is_empty() {
        write!(out, "<p>{}</p>", escape_html(reason))?;
    }
    write!(
        out,
        "<div class=\"cards\"><div class=\"card\"><b>{pass_rate}</b>Pass rate</div><div class=\"card\"><b>{}</b>Passed</div><div class=\"card\"><b>{}</b>Failed</div><div class=\"card\"><b>{}</b>Errors</div><div class=\"card\"><b>{}</b>Skipped</div><div class=\"card\"><b>{} / {}</b>Tests passed</div><div class=\"card\"><b>{avg}</b>Avg response</div><div class=\"card\"><b>{}</b>Received</div></div></header>\n<main>\n",
        num_field(&totals, "passed") as i64,
        num_field(&totals, "failed") as i64,
        num_field(&totals, "errors") as i64,
        num_field(&totals, "skipped") as i64,
        num_field(&totals, "testsPassed") as i64,
        (num_field(&totals, "tests") - num_field(&totals, "testsSkipped")) as i64,
        format_bytes(num_field(&totals, "bytesReceived"))
    )?;
    Ok(())
}

fn headers_text(headers: &[Value]) -> String {
    headers
        .iter()
        .map(|h| format!("{}: {}", str_field(h, "name"), str_field(h, "value")))
        .collect::<Vec<_>>()
        .join("\n")
}

fn write_html_step<W: Write>(out: &mut W, step: &Value) -> io::Result<()> {
    let outcome = str_field(step, "outcome");
    let counts = count_tests(step);
    let path: Vec<&str> = array_field(step, "path").iter().filter_map(Value::as_str).collect();
    let folders = if path.len() > 1 { path[..path.len() - 1].join(" / ") } else { String::new() };
    let status = opt_num(step, "status").map(|s| (s as i64).to_string()).unwrap_or_else(|| "–".into());
    let attempts = num_field(step, "attempts") as i64;
    write!(
        out,
        "<tr><td><span class=\"pill {o}\">{o}</span></td><td>{}{}{}</td><td class=\"url\">{} {}</td><td>{status}</td><td>{}</td><td>{}</td><td>{} / {}</td></tr>\n",
        escape_html(str_field(step, "name")),
        if folders.is_empty() { String::new() } else { format!("<div class=\"path\">{}</div>", escape_html(&folders)) },
        if attempts > 1 { format!("<div class=\"path\">{attempts} attempts</div>") } else { String::new() },
        escape_html(str_field(step, "method")),
        escape_html(str_field(step, "url")),
        format_duration(num_field(step, "elapsedMs")),
        format_bytes(num_field(step, "sizeBytes")),
        counts.passed,
        counts.passed + counts.failed,
        o = escape_html(outcome),
    )?;
    let problems = problem_lines(step);
    let detail = step.get("detail").filter(|d| !d.is_null());
    if problems.is_empty() && detail.is_none() {
        return Ok(());
    }
    out.write_all(b"<tr><td></td><td colspan=\"6\">")?;
    if !problems.is_empty() {
        out.write_all(b"<ul class=\"problems\">")?;
        for p in &problems {
            write!(out, "<li>{}</li>", escape_html(p))?;
        }
        out.write_all(b"</ul>")?;
    }
    if let Some(detail) = detail {
        out.write_all(b"<details><summary>Request and response</summary>")?;
        if let Some(req) = detail.get("request").filter(|r| !r.is_null()) {
            let mut text = format!("{} {}\n{}", str_field(req, "method"), str_field(req, "url"), headers_text(array_field(req, "headers")));
            let body = str_field(req, "body");
            if !body.is_empty() {
                text.push_str("\n\n");
                text.push_str(body);
            }
            write!(out, "<pre>{}</pre>", escape_html(&text))?;
        }
        if let Some(res) = detail.get("response").filter(|r| !r.is_null()) {
            let mut text = format!(
                "{} {}\n{}",
                num_field(res, "status") as i64,
                str_field(res, "statusText"),
                headers_text(array_field(res, "headers"))
            );
            let body = str_field(res, "body");
            if !body.is_empty() {
                text.push_str("\n\n");
                text.push_str(body);
            }
            let omitted = num_field(res, "bodyOmitted") as i64;
            if omitted > 0 {
                let _ = write!(text, "\n… {omitted} more characters not saved");
            }
            write!(out, "<pre>{}</pre>", escape_html(&text))?;
        }
        let console: Vec<&str> = array_field(detail, "console").iter().filter_map(Value::as_str).collect();
        if !console.is_empty() {
            write!(out, "<pre>{}</pre>", escape_html(&console.join("\n")))?;
        }
        out.write_all(b"</details>")?;
    }
    out.write_all(b"</td></tr>\n")?;
    Ok(())
}

/// Renders a whole report held in memory.
pub fn render_to_string(format: ReportFormat, report: &Value, steps: &[Value]) -> io::Result<String> {
    let mut renderer = ReportRenderer::new(format, report, Vec::new())?;
    for step in steps {
        renderer.push_step(step)?;
    }
    let bytes = renderer.finish()?;
    String::from_utf8(bytes).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}
