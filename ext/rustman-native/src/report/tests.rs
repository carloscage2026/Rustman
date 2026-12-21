use serde_json::{Value, json};

use super::{ReportFormat, iso_utc, render_to_string};

fn sample_report() -> Value {
    json!({
        "id": "run_1",
        "sourceKind": "collection",
        "sourceId": "col1",
        "sourceName": "Shop <API> & \"Co\"",
        "trigger": "manual",
        "environmentName": "Staging",
        "dataFileName": "users.csv",
        "status": "failed",
        "startedAt": 1_766_390_400_000_i64,
        "finishedAt": 1_766_390_401_500_i64,
        "iterationCount": 2,
        "totals": {
            "iterations": 2, "steps": 4, "passed": 2, "failed": 1, "errors": 1, "skipped": 0,
            "tests": 3, "testsPassed": 2, "testsFailed": 1, "testsSkipped": 0,
            "responses": 3, "responseTimeTotalMs": 300, "bytesReceived": 2048
        }
    })
}

fn sample_steps() -> Vec<Value> {
    vec![
        json!({ "seq": 1, "iteration": 0, "stepId": "a", "path": ["Auth", "Login"], "name": "Login",
                "method": "POST", "url": "https://api.test/login", "status": 200, "statusText": "OK",
                "elapsedMs": 120, "sizeBytes": 512, "outcome": "passed", "attempts": 1, "startedAt": 1_766_390_400_000_i64,
                "tests": [{ "name": "status is 200", "passed": true }], "scriptErrors": [] }),
        json!({ "seq": 2, "iteration": 0, "stepId": "b", "path": ["Orders"], "name": "Orders",
                "method": "GET", "url": "https://api.test/orders?x=<1>", "status": 500, "statusText": "Server Error",
                "elapsedMs": 80, "sizeBytes": 1024, "outcome": "failed", "attempts": 2, "startedAt": 1_766_390_400_200_i64,
                "tests": [{ "name": "status is 200", "passed": false, "error": "expected 500 to equal 200" }],
                "scriptErrors": [],
                "detail": { "request": { "method": "GET", "url": "https://api.test/orders", "headers": [{ "name": "Authorization", "value": "Bearer ••••••" }], "body": "" },
                            "response": { "status": 500, "statusText": "Server Error", "headers": [], "body": "<oops>", "bodyOmitted": 10 },
                            "console": ["[log] hi"] } }),
        json!({ "seq": 3, "iteration": 1, "stepId": "a", "path": ["Auth", "Login"], "name": "Login",
                "method": "POST", "url": "https://api.test/login", "status": 200, "elapsedMs": 100, "sizeBytes": 512,
                "outcome": "passed", "attempts": 1, "startedAt": 1_766_390_401_000_i64,
                "tests": [{ "name": "status is 200", "passed": true }], "scriptErrors": [] }),
        json!({ "seq": 4, "iteration": 1, "stepId": "b", "path": ["Orders"], "name": "Orders",
                "method": "GET", "url": "https://api.test/orders", "status": null, "elapsedMs": 5, "sizeBytes": 0,
                "outcome": "error", "attempts": 1, "errorMessage": "connection refused", "startedAt": 1_766_390_401_200_i64,
                "tests": [], "scriptErrors": [] }),
    ]
}

#[test]
fn formats_utc_timestamps() {
    assert_eq!(iso_utc(0.0), "");
    assert_eq!(iso_utc(1_766_390_400_123.0), "2025-12-22T08:00:00.123Z");
    assert_eq!(iso_utc(951_782_400_000.0), "2000-02-29T00:00:00.000Z");
}

#[test]
fn junit_has_one_suite_per_iteration_with_counts_and_escaping() {
    let xml = render_to_string(ReportFormat::Junit, &sample_report(), &sample_steps()).unwrap();
    assert!(xml.starts_with("<?xml version=\"1.0\" encoding=\"UTF-8\"?>"));
    assert!(xml.contains(
        "<testsuites name=\"Shop &lt;API&gt; &amp; &quot;Co&quot;\" tests=\"4\" failures=\"1\" errors=\"1\" skipped=\"0\" time=\"1.500\">"
    ));
    assert_eq!(xml.matches("<testsuite ").count(), 2);
    assert!(xml.contains("iteration 1\" tests=\"2\" failures=\"1\" errors=\"0\" skipped=\"0\" time=\"0.200\" timestamp=\"2025-12-22T08:00:00.000Z\""));
    assert!(xml.contains("iteration 2\" tests=\"2\" failures=\"0\" errors=\"1\""));
    assert!(xml.contains("<testcase name=\"Auth / Login\" classname=\"Shop &lt;API&gt; &amp; &quot;Co&quot;.Auth\" time=\"0.120\">"));
    assert!(xml.contains("<failure message=\"✗ status is 200 — expected 500 to equal 200\" type=\"AssertionFailure\">"));
    assert!(xml.contains("<error message=\"connection refused\" type=\"RequestError\">"));
    assert!(xml.contains("GET https://api.test/orders?x=&lt;1&gt; → 500 Server Error (80 ms)"));
    assert!(xml.trim_end().ends_with("</testsuites>"));
}

#[test]
fn html_escapes_and_lists_details() {
    let html = render_to_string(ReportFormat::Html, &sample_report(), &sample_steps()).unwrap();
    assert!(html.starts_with("<!DOCTYPE html>"));
    assert!(html.contains("<h1>Shop &lt;API&gt; &amp; &quot;Co&quot; <span class=\"pill failed\">failed</span></h1>"));
    assert!(html.contains("<h2>Iteration 1</h2>"));
    assert!(html.contains("<h2>Iteration 2</h2>"));
    assert!(html.contains("<b>50.0%</b>Pass rate"));
    assert!(html.contains("&lt;oops&gt;"));
    assert!(html.contains("… 10 more characters not saved"));
    assert!(html.contains("<div class=\"path\">2 attempts</div>"));
    assert!(html.contains("<li>connection refused</li>"));
    assert!(!html.contains("<oops>"));
    assert!(html.trim_end().ends_with("</html>"));
}

#[test]
fn json_round_trips_and_empty_reports_render() {
    let text = render_to_string(ReportFormat::Json, &sample_report(), &sample_steps()).unwrap();
    let parsed: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(parsed["format"], "rustman-run-report");
    assert_eq!(parsed["report"]["id"], "run_1");
    assert_eq!(parsed["steps"].as_array().unwrap().len(), 4);
    assert_eq!(parsed["steps"][1]["detail"]["response"]["body"], "<oops>");

    let empty_json = render_to_string(ReportFormat::Json, &sample_report(), &[]).unwrap();
    assert_eq!(serde_json::from_str::<Value>(&empty_json).unwrap()["steps"], json!([]));
    let empty_html = render_to_string(ReportFormat::Html, &sample_report(), &[]).unwrap();
    assert!(empty_html.contains("No steps ran."));
    let empty_xml = render_to_string(ReportFormat::Junit, &sample_report(), &[]).unwrap();
    assert!(!empty_xml.contains("<testsuite "));
    assert!(ReportFormat::parse("XML") == Some(ReportFormat::Junit));
    assert!(ReportFormat::parse("pdf").is_none());
}
