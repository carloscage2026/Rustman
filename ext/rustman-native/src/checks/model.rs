//! Inputs and outputs of `Checks.evaluate`, as JSON.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Deserialize)]
pub struct NameValue {
    pub name: String,
    pub value: String,
}

/// The response the rules read; its body is passed on its own.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ResponseMeta {
    pub status: u16,
    pub headers: Vec<NameValue>,
    pub cookies: Vec<NameValue>,
    pub response_time_ms: f64,
    pub size_bytes: f64,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssertionInput {
    pub id: String,
    /// `status`, `responseTime`, `size`, `header`, `cookie`, `jsonpath`, `body`, `regex` or `value`.
    pub source: String,
    /// Header or cookie name, JSONPath, regex, or the value itself for `value`.
    #[serde(default)]
    pub target: Option<String>,
    pub op: String,
    #[serde(default)]
    pub expected: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractorInput {
    pub id: String,
    /// `jsonpath`, `header`, `cookie`, `regex`, `status` or `responseTime`.
    pub source: String,
    #[serde(default)]
    pub expression: Option<String>,
    /// Regex capture group (default: 1 when the pattern has groups, else the whole match).
    #[serde(default)]
    pub group: Option<u32>,
    #[serde(default)]
    pub default_value: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChecksInput {
    pub response: ResponseMeta,
    pub assertions: Vec<AssertionInput>,
    pub extractors: Vec<ExtractorInput>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssertionOutput {
    pub id: String,
    pub passed: bool,
    /// The value the rule read, as text (absent: nothing matched).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual: Option<String>,
    /// Why it failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractionOutput {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    /// Why nothing was extracted, or that the default was used.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct ChecksOutput {
    pub assertions: Vec<AssertionOutput>,
    pub extractions: Vec<ExtractionOutput>,
}
