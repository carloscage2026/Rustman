//! Evaluates assertions and extractors against one response. The load test
//! engine calls the same functions, so a rule means the same thing in a
//! functional run and under load.

use std::cell::OnceCell;

use regex::RegexBuilder;
use serde_json::Value;
use serde_json_path::JsonPath;

use super::model::{
    AssertionInput, AssertionOutput, ChecksInput, ChecksOutput, ExtractionOutput, ExtractorInput,
    ResponseMeta,
};

const REGEX_SIZE_LIMIT: usize = 1 << 20;
const MAX_SCHEMA_ERRORS: usize = 3;

/// What a rule read: nothing (no header, no JSONPath match) or a value.
#[derive(Debug, Clone, PartialEq)]
pub enum Actual {
    Missing,
    Value(Value),
}

pub struct Response<'a> {
    pub meta: &'a ResponseMeta,
    pub body: &'a str,
    json: OnceCell<Option<Value>>,
}

impl<'a> Response<'a> {
    pub fn new(meta: &'a ResponseMeta, body: &'a str) -> Self {
        Response { meta, body, json: OnceCell::new() }
    }

    /// The body parsed as JSON, once per response.
    pub fn json(&self) -> Option<&Value> {
        self.json
            .get_or_init(|| serde_json::from_str(self.body).ok())
            .as_ref()
    }

    fn header(&self, name: &str) -> Option<String> {
        let values: Vec<&str> = self
            .meta
            .headers
            .iter()
            .filter(|h| h.name.eq_ignore_ascii_case(name))
            .map(|h| h.value.as_str())
            .collect();
        (!values.is_empty()).then(|| values.join(", "))
    }

    fn cookie(&self, name: &str) -> Option<String> {
        self.meta
            .cookies
            .iter()
            .find(|c| c.name == name)
            .map(|c| c.value.clone())
    }
}

/// `data.id` and `[0].id` mean `$.data.id` and `$[0].id`.
pub fn normalize_json_path(expr: &str) -> String {
    let trimmed = expr.trim();
    if trimmed.starts_with('$') {
        trimmed.to_string()
    } else if trimmed.starts_with('[') {
        format!("${trimmed}")
    } else {
        format!("$.{trimmed}")
    }
}

/// Text of a value as a variable holds it: strings as they are, the rest as JSON.
pub fn value_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn number(n: f64) -> Value {
    serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number)
}

/// The nodes `expr` selects in `doc`.
pub fn select_json_path<'v>(doc: &'v Value, expr: &str) -> Result<Vec<&'v Value>, String> {
    let path = JsonPath::parse(&normalize_json_path(expr))
        .map_err(|e| format!("Invalid JSONPath \"{expr}\": {e}"))?;
    Ok(path.query(doc).all())
}

/// One node reads as its value; several as an array of them.
fn query_json_path(resp: &Response<'_>, expr: &str) -> Result<Actual, String> {
    // Parse the path first, so an invalid path is reported even for a non-JSON body.
    JsonPath::parse(&normalize_json_path(expr))
        .map_err(|e| format!("Invalid JSONPath \"{expr}\": {e}"))?;
    let doc = resp
        .json()
        .ok_or_else(|| "The response body is not valid JSON".to_string())?;
    let nodes = select_json_path(doc, expr)?;
    Ok(match nodes.len() {
        0 => Actual::Missing,
        1 => Actual::Value(nodes[0].clone()),
        _ => Actual::Value(Value::Array(nodes.into_iter().cloned().collect())),
    })
}

fn regex_capture(text: &str, pattern: &str, group: Option<u32>) -> Result<Actual, String> {
    let re = RegexBuilder::new(pattern)
        .size_limit(REGEX_SIZE_LIMIT)
        .build()
        .map_err(|e| format!("Invalid regular expression: {e}"))?;
    let Some(caps) = re.captures(text) else {
        return Ok(Actual::Missing);
    };
    let index = group
        .map(|g| g as usize)
        .unwrap_or(if caps.len() > 1 { 1 } else { 0 });
    Ok(caps
        .get(index)
        .map_or(Actual::Missing, |m| Actual::Value(Value::String(m.as_str().to_string()))))
}

fn required<'b>(target: Option<&'b str>, what: &str) -> Result<&'b str, String> {
    match target.map(str::trim) {
        Some(t) if !t.is_empty() => Ok(t),
        _ => Err(format!("A {what} is required")),
    }
}

/// Reads a rule's source from the response.
pub fn read_source(
    resp: &Response<'_>,
    source: &str,
    target: Option<&str>,
    group: Option<u32>,
) -> Result<Actual, String> {
    Ok(match source {
        "status" => Actual::Value(Value::from(resp.meta.status)),
        "responseTime" => Actual::Value(number(resp.meta.response_time_ms)),
        "size" => Actual::Value(number(resp.meta.size_bytes)),
        "header" => resp
            .header(required(target, "header name")?)
            .map_or(Actual::Missing, |v| Actual::Value(Value::String(v))),
        "cookie" => resp
            .cookie(required(target, "cookie name")?)
            .map_or(Actual::Missing, |v| Actual::Value(Value::String(v))),
        "jsonpath" => query_json_path(resp, required(target, "JSONPath")?)?,
        "body" => Actual::Value(Value::String(resp.body.to_string())),
        "regex" => regex_capture(resp.body, required(target, "regular expression")?, group)?,
        "value" => Actual::Value(Value::String(target.unwrap_or("").to_string())),
        other => return Err(format!("Unknown source \"{other}\"")),
    })
}

fn as_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse::<f64>().ok().filter(|f| f.is_finite()),
        _ => None,
    }
}

/// Equality between a value and the text a user typed: numbers numerically,
/// booleans and null by name, arrays and objects as JSON, strings exactly.
pub fn loose_eq(actual: &Value, expected: &str) -> bool {
    let exp = expected.trim();
    match actual {
        Value::Number(n) => match (n.as_f64(), exp.parse::<f64>()) {
            (Some(a), Ok(e)) => a == e,
            _ => false,
        },
        Value::Bool(b) => exp.eq_ignore_ascii_case(if *b { "true" } else { "false" }),
        Value::Null => exp == "null",
        Value::String(s) => s == expected,
        Value::Array(_) | Value::Object(_) => {
            serde_json::from_str::<Value>(exp).is_ok_and(|e| &e == actual)
        }
    }
}

fn length_of(value: &Value) -> Option<usize> {
    match value {
        Value::String(s) => Some(s.chars().count()),
        Value::Array(a) => Some(a.len()),
        Value::Object(o) => Some(o.len()),
        _ => None,
    }
}

fn is_empty(actual: &Actual) -> bool {
    match actual {
        Actual::Missing => true,
        Actual::Value(Value::Null) => true,
        Actual::Value(Value::String(s)) => s.is_empty(),
        Actual::Value(Value::Array(a)) => a.is_empty(),
        Actual::Value(Value::Object(o)) => o.is_empty(),
        Actual::Value(_) => false,
    }
}

fn type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn is_integer(value: &Value) -> bool {
    match value {
        Value::Number(n) => n.is_i64() || n.is_u64() || n.as_f64().is_some_and(|f| f.fract() == 0.0),
        _ => false,
    }
}

fn expected_list(expected: &str) -> Vec<String> {
    if let Ok(Value::Array(items)) = serde_json::from_str::<Value>(expected.trim()) {
        return items.iter().map(value_text).collect();
    }
    expected.split(',').map(|s| s.trim().to_string()).collect()
}

fn op_phrase(op: &str) -> &'static str {
    match op {
        "eq" => "equal",
        "neq" => "not equal",
        "gt" => "be greater than",
        "gte" => "be at least",
        "lt" => "be less than",
        "lte" => "be at most",
        "contains" => "contain",
        "notContains" => "not contain",
        "startsWith" => "start with",
        "endsWith" => "end with",
        "matches" => "match",
        "exists" => "exist",
        "notExists" => "not exist",
        "isEmpty" => "be empty",
        "notEmpty" => "not be empty",
        "typeIs" => "be of type",
        "lengthEq" => "have length",
        "lengthGt" => "have length greater than",
        "lengthLt" => "have length less than",
        "in" => "be one of",
        "matchesSchema" => "match the JSON schema",
        _ => "satisfy",
    }
}

fn takes_expected(op: &str) -> bool {
    !matches!(op, "exists" | "notExists" | "isEmpty" | "notEmpty")
}

fn subject(rule: &AssertionInput) -> String {
    let target = rule.target.as_deref().unwrap_or("").trim();
    match rule.source.as_str() {
        "status" => "status".into(),
        "responseTime" => "response time".into(),
        "size" => "size".into(),
        "header" => format!("header \"{target}\""),
        "cookie" => format!("cookie \"{target}\""),
        "jsonpath" => normalize_json_path(target),
        "body" => "body".into(),
        "regex" => format!("match of /{target}/"),
        "value" => format!("\"{target}\""),
        other => other.to_string(),
    }
}

fn show(actual: &Actual) -> String {
    match actual {
        Actual::Missing => "nothing".into(),
        Actual::Value(v) => {
            let text = value_text(v);
            if text.chars().count() > 200 {
                format!("{}…", text.chars().take(200).collect::<String>())
            } else {
                text
            }
        }
    }
}

fn schema_errors(schema_text: &str, instance: &Value) -> Result<Vec<String>, String> {
    let schema: Value = serde_json::from_str(schema_text.trim())
        .map_err(|e| format!("The expected value is not a JSON schema: {e}"))?;
    let validator = jsonschema::validator_for(&schema).map_err(|e| format!("Invalid JSON schema: {e}"))?;
    Ok(validator
        .iter_errors(instance)
        .take(MAX_SCHEMA_ERRORS)
        .map(|e| {
            let path = e.instance_path().to_string();
            if path.is_empty() { e.to_string() } else { format!("{path}: {e}") }
        })
        .collect())
}

/// Whether `actual` passes `op` against `expected`; `Err` explains a rule
/// that cannot be applied (no number to compare, invalid regex or schema).
pub fn apply_op(op: &str, actual: &Actual, expected: &str) -> Result<bool, String> {
    let value = match actual {
        Actual::Value(v) => Some(v),
        Actual::Missing => None,
    };
    match op {
        "exists" => return Ok(value.is_some()),
        "notExists" => return Ok(value.is_none()),
        "isEmpty" => return Ok(is_empty(actual)),
        "notEmpty" => return Ok(!is_empty(actual)),
        "neq" => return Ok(value.is_none_or(|v| !loose_eq(v, expected))),
        "notContains" => {
            return Ok(match value {
                None => true,
                Some(v) => !apply_op("contains", &Actual::Value(v.clone()), expected)?,
            });
        }
        _ => {}
    }
    let Some(value) = value else {
        return Ok(false);
    };
    match op {
        "eq" => Ok(loose_eq(value, expected)),
        "gt" | "gte" | "lt" | "lte" => {
            let a = as_number(value).ok_or_else(|| format!("{} is not a number", value_text(value)))?;
            let e = expected
                .trim()
                .parse::<f64>()
                .map_err(|_| format!("\"{expected}\" is not a number"))?;
            Ok(match op {
                "gt" => a > e,
                "gte" => a >= e,
                "lt" => a < e,
                _ => a <= e,
            })
        }
        "contains" => Ok(match value {
            Value::String(s) => s.contains(expected),
            Value::Array(items) => items.iter().any(|item| loose_eq(item, expected)),
            Value::Object(map) => map.contains_key(expected),
            other => value_text(other).contains(expected),
        }),
        "startsWith" => Ok(value_text(value).starts_with(expected)),
        "endsWith" => Ok(value_text(value).ends_with(expected)),
        "matches" => {
            let re = RegexBuilder::new(expected)
                .size_limit(REGEX_SIZE_LIMIT)
                .build()
                .map_err(|e| format!("Invalid regular expression: {e}"))?;
            Ok(re.is_match(&value_text(value)))
        }
        "typeIs" => {
            let wanted = expected.trim().to_ascii_lowercase();
            Ok(match wanted.as_str() {
                "integer" => is_integer(value),
                other => type_name(value) == other,
            })
        }
        "lengthEq" | "lengthGt" | "lengthLt" => {
            let len = length_of(value).ok_or_else(|| format!("{} has no length", type_name(value)))?;
            let e = expected
                .trim()
                .parse::<usize>()
                .map_err(|_| format!("\"{expected}\" is not a length"))?;
            Ok(match op {
                "lengthEq" => len == e,
                "lengthGt" => len > e,
                _ => len < e,
            })
        }
        "in" => {
            let text = value_text(value);
            Ok(expected_list(expected).iter().any(|item| *item == text || loose_eq(value, item)))
        }
        "matchesSchema" => schema_errors(expected, value).map(|errors| errors.is_empty()),
        other => Err(format!("Unknown operator \"{other}\"")),
    }
}

pub fn evaluate_assertion(resp: &Response<'_>, rule: &AssertionInput) -> AssertionOutput {
    let expected = rule.expected.as_deref().unwrap_or("");
    let fail = |actual: Option<String>, message: String| AssertionOutput {
        id: rule.id.clone(),
        passed: false,
        actual,
        message: Some(message),
    };
    let mut actual = match read_source(resp, &rule.source, rule.target.as_deref(), None) {
        Ok(a) => a,
        Err(message) => return fail(None, message),
    };
    // A schema check of the whole body validates it as JSON.
    if rule.op == "matchesSchema" && rule.source == "body" {
        actual = match resp.json() {
            Some(doc) => Actual::Value(doc.clone()),
            None => return fail(None, "The response body is not valid JSON".into()),
        };
    }
    let actual_text = match &actual {
        Actual::Missing => None,
        Actual::Value(v) => Some(show(&Actual::Value(v.clone()))),
    };
    match apply_op(&rule.op, &actual, expected) {
        Ok(true) => AssertionOutput { id: rule.id.clone(), passed: true, actual: actual_text, message: None },
        Ok(false) => {
            let detail = if rule.op == "matchesSchema" {
                match &actual {
                    Actual::Value(v) => schema_errors(expected, v).unwrap_or_default().join("; "),
                    Actual::Missing => String::new(),
                }
            } else {
                String::new()
            };
            let wanted = if takes_expected(&rule.op) && rule.op != "matchesSchema" {
                format!(" {expected}")
            } else {
                String::new()
            };
            let mut message = format!(
                "Expected {} to {}{wanted}, but got {}",
                subject(rule),
                op_phrase(&rule.op),
                show(&actual)
            );
            if !detail.is_empty() {
                message = format!("Expected {} to match the JSON schema: {detail}", subject(rule));
            }
            fail(actual_text, message)
        }
        Err(message) => fail(actual_text, message),
    }
}

pub fn evaluate_extractor(resp: &Response<'_>, rule: &ExtractorInput) -> ExtractionOutput {
    let read = read_source(resp, &rule.source, rule.expression.as_deref(), rule.group);
    let with_default = |reason: String| match &rule.default_value {
        Some(d) => ExtractionOutput {
            id: rule.id.clone(),
            ok: true,
            value: Some(d.clone()),
            message: Some(format!("{reason}; used the default value")),
        },
        None => ExtractionOutput { id: rule.id.clone(), ok: false, value: None, message: Some(reason) },
    };
    match read {
        Ok(Actual::Value(v)) => ExtractionOutput {
            id: rule.id.clone(),
            ok: true,
            value: Some(value_text(&v)),
            message: None,
        },
        Ok(Actual::Missing) => with_default(format!(
            "Nothing matched {}",
            rule.expression.as_deref().unwrap_or(&rule.source)
        )),
        Err(message) => with_default(message),
    }
}

pub fn evaluate(input: &ChecksInput, body: &str) -> ChecksOutput {
    let resp = Response::new(&input.response, body);
    ChecksOutput {
        extractions: input.extractors.iter().map(|r| evaluate_extractor(&resp, r)).collect(),
        assertions: input.assertions.iter().map(|r| evaluate_assertion(&resp, r)).collect(),
    }
}
