use nsh_core::prelude::*;

use super::{ReportFormat, render_to_string};

/// Run reports rendered as HTML, JUnit XML or JSON.
#[module]
pub struct Reports;

#[module]
impl Reports {
    /// Renders a report (`reportJson`) and its steps (`stepsJson`, an array in `seq` order) as `format` (`html`, `junit` or `json`) on a worker thread.
    pub async fn render(format: String, report_json: String, steps_json: String) -> Result<String, String> {
        blocking(move || -> Result<String, String> {
            let format = ReportFormat::parse(&format).ok_or_else(|| format!("Unknown report format \"{format}\""))?;
            let report: serde_json::Value =
                serde_json::from_str(&report_json).map_err(|e| format!("Invalid report: {e}"))?;
            let steps: Vec<serde_json::Value> =
                serde_json::from_str(&steps_json).map_err(|e| format!("Invalid steps: {e}"))?;
            render_to_string(format, &report, &steps).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())?
    }
}
