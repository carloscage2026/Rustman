use serde_json::json;

use super::eval::{Actual, apply_op, evaluate, normalize_json_path, select_json_path};
use super::model::{AssertionInput, ChecksInput, ExtractorInput, NameValue, ResponseMeta};

const BODY: &str = r#"{
  "store": {
    "book": [
      { "category": "reference", "author": "Nigel Rees", "title": "Sayings of the Century", "price": 8.95 },
      { "category": "fiction", "author": "Evelyn Waugh", "title": "Sword of Honour", "price": 12.99 },
      { "category": "fiction", "author": "Herman Melville", "title": "Moby Dick", "isbn": "0-553-21311-3", "price": 8.99 },
      { "category": "fiction", "author": "J. R. R. Tolkien", "title": "The Lord of the Rings", "isbn": "0-395-19395-8", "price": 22.99 }
    ],
    "bicycle": { "color": "red", "price": 399 }
  },
  "token": "abc.def",
  "count": 4,
  "active": true,
  "missingValue": null,
  "tags": []
}"#;

fn meta() -> ResponseMeta {
    ResponseMeta {
        status: 201,
        headers: vec![
            NameValue { name: "Content-Type".into(), value: "application/json; charset=utf-8".into() },
            NameValue { name: "X-Rate".into(), value: "10".into() },
        ],
        cookies: vec![NameValue { name: "sid".into(), value: "s-1".into() }],
        response_time_ms: 120.5,
        size_bytes: 777.0,
    }
}

fn rule(source: &str, target: Option<&str>, op: &str, expected: Option<&str>) -> AssertionInput {
    AssertionInput {
        id: format!("{source}-{op}"),
        source: source.into(),
        target: target.map(String::from),
        op: op.into(),
        expected: expected.map(String::from),
    }
}

fn run(rules: Vec<AssertionInput>) -> Vec<(bool, Option<String>)> {
    let input = ChecksInput { response: meta(), assertions: rules, extractors: vec![] };
    evaluate(&input, BODY)
        .assertions
        .into_iter()
        .map(|a| (a.passed, a.message))
        .collect()
}

fn passes(r: AssertionInput) -> bool {
    let out = run(vec![r.clone()]);
    if !out[0].0 {
        eprintln!("{r:?} failed: {:?}", out[0].1);
    }
    out[0].0
}

#[test]
fn rfc9535_examples_select_the_expected_nodes() {
    let cases = [
        ("$.store.book[*].author", 4),
        ("$..author", 4),
        ("$.store.*", 2),
        ("$.store..price", 5),
        ("$..book[2]", 1),
        ("$..book[-1]", 1),
        ("$..book[0,1]", 2),
        ("$..book[:2]", 2),
        ("$..book[?@.isbn]", 2),
        ("$..book[?@.price<10]", 2),
        // RFC 9535's document has 27 descendants; this one adds 5 top-level members.
        ("$..*", 32),
    ];
    let doc: serde_json::Value = serde_json::from_str(BODY).unwrap();
    for (path, expected) in cases {
        assert_eq!(select_json_path(&doc, path).unwrap().len(), expected, "{path}");
    }
    assert_eq!(select_json_path(&doc, "$..book[?@.price<10].title").unwrap(), [
        &json!("Sayings of the Century"),
        &json!("Moby Dick"),
    ]);
    assert!(passes(rule("jsonpath", Some("store.bicycle.color"), "eq", Some("red"))));
    assert_eq!(normalize_json_path("[0].id"), "$[0].id");
}

#[test]
fn operators_compare_numbers_strings_and_json() {
    assert!(passes(rule("status", None, "eq", Some("201"))));
    assert!(passes(rule("status", None, "in", Some("200, 201, 204"))));
    assert!(passes(rule("status", None, "in", Some("[200,201]"))));
    assert!(passes(rule("responseTime", None, "lt", Some("500"))));
    assert!(passes(rule("size", None, "gte", Some("777"))));
    assert!(passes(rule("header", Some("content-type"), "contains", Some("json"))));
    assert!(passes(rule("header", Some("X-Rate"), "gt", Some("9"))));
    assert!(passes(rule("header", Some("X-Missing"), "notExists", None)));
    assert!(passes(rule("cookie", Some("sid"), "startsWith", Some("s-"))));
    assert!(passes(rule("jsonpath", Some("$.count"), "eq", Some("4.0"))));
    assert!(passes(rule("jsonpath", Some("$.active"), "eq", Some("true"))));
    assert!(passes(rule("jsonpath", Some("$.missingValue"), "exists", None)));
    assert!(passes(rule("jsonpath", Some("$.missingValue"), "isEmpty", None)));
    assert!(passes(rule("jsonpath", Some("$.tags"), "isEmpty", None)));
    assert!(passes(rule("jsonpath", Some("$.nope"), "notExists", None)));
    assert!(passes(rule("jsonpath", Some("$.store.bicycle"), "eq", Some(r#"{"price":399,"color":"red"}"#))));
    assert!(passes(rule("jsonpath", Some("$.store.book[*].category"), "contains", Some("reference"))));
    assert!(passes(rule("jsonpath", Some("$.store.bicycle"), "contains", Some("color"))));
    assert!(passes(rule("jsonpath", Some("$.count"), "typeIs", Some("integer"))));
    assert!(passes(rule("jsonpath", Some("$.store.book[0].price"), "typeIs", Some("number"))));
    assert!(passes(rule("jsonpath", Some("$.token"), "matches", Some(r"^\w+\.\w+$"))));
    assert!(passes(rule("jsonpath", Some("$.token"), "lengthEq", Some("7"))));
    assert!(passes(rule("regex", Some(r#""token": "([^"]+)""#), "eq", Some("abc.def"))));
    assert!(passes(rule("body", None, "contains", Some("Moby Dick"))));
    assert!(passes(rule("value", Some("42"), "gt", Some("41"))));
    assert!(passes(rule("jsonpath", Some("$.nope"), "neq", Some("x"))));
    assert!(passes(rule("jsonpath", Some("$.nope"), "notContains", Some("x"))));

    assert!(!passes(rule("status", None, "eq", Some("200"))));
    assert!(!passes(rule("jsonpath", Some("$.nope"), "eq", Some(""))));
    assert!(!passes(rule("jsonpath", Some("$.token"), "eq", Some(" abc.def"))));
}

#[test]
fn failures_explain_what_was_read() {
    let out = run(vec![
        rule("status", None, "eq", Some("200")),
        rule("jsonpath", Some("$.token"), "gt", Some("3")),
        rule("jsonpath", Some("$.store[?"), "exists", None),
        rule("regex", Some("("), "exists", None),
        rule("header", None, "exists", None),
        rule("status", None, "between", Some("1")),
    ]);
    assert_eq!(out[0].1.as_deref(), Some("Expected status to equal 200, but got 201"));
    assert_eq!(out[1].1.as_deref(), Some("abc.def is not a number"));
    assert!(out[2].1.as_deref().unwrap().starts_with("Invalid JSONPath"));
    assert!(out[3].1.as_deref().unwrap().starts_with("Invalid regular expression"));
    assert_eq!(out[4].1.as_deref(), Some("A header name is required"));
    assert_eq!(out[5].1.as_deref(), Some("Unknown operator \"between\""));
    assert!(out.iter().all(|(passed, _)| !passed));
}

#[test]
fn json_schema_validates_values_and_whole_bodies() {
    let schema = r#"{
      "type": "object",
      "required": ["count", "token"],
      "properties": { "count": { "type": "integer", "minimum": 1 }, "token": { "type": "string" } }
    }"#;
    assert!(passes(rule("body", None, "matchesSchema", Some(schema))));
    assert!(passes(rule("jsonpath", Some("$.store.bicycle"), "matchesSchema", Some(r#"{"type":"object","required":["color"]}"#))));

    let out = run(vec![rule("jsonpath", Some("$.store.bicycle"), "matchesSchema", Some(r#"{"type":"object","properties":{"price":{"type":"string"}}}"#))]);
    assert!(!out[0].0);
    let message = out[0].1.as_deref().unwrap();
    assert!(message.contains("/price"), "{message}");

    let remote = run(vec![rule("body", None, "matchesSchema", Some(r#"{"$ref":"https://example.com/schema.json"}"#))]);
    assert!(!remote[0].0, "remote $ref must not be fetched");

    let invalid = run(vec![rule("body", None, "matchesSchema", Some("{not json"))]);
    assert!(invalid[0].1.as_deref().unwrap().contains("not a JSON schema"));
}

#[test]
fn extractors_read_values_and_fall_back_to_defaults() {
    let ex = |source: &str, expression: Option<&str>, default: Option<&str>| ExtractorInput {
        id: source.into(),
        source: source.into(),
        expression: expression.map(String::from),
        group: None,
        default_value: default.map(String::from),
    };
    let input = ChecksInput {
        response: meta(),
        assertions: vec![],
        extractors: vec![
            ex("jsonpath", Some("token"), None),
            ex("jsonpath", Some("$.store.bicycle"), None),
            ex("jsonpath", Some("$..book[?@.price>20].title"), None),
            ex("jsonpath", Some("$.nope"), Some("fallback")),
            ex("jsonpath", Some("$.nope"), None),
            ex("header", Some("x-rate"), None),
            ex("cookie", Some("sid"), None),
            ex("regex", Some(r#""count": (\d+)"#), None),
            ex("status", None, None),
        ],
    };
    let out = evaluate(&input, BODY).extractions;
    let values: Vec<Option<&str>> = out.iter().map(|e| e.value.as_deref()).collect();
    assert_eq!(
        values,
        vec![
            Some("abc.def"),
            Some(r#"{"color":"red","price":399}"#),
            Some("The Lord of the Rings"),
            Some("fallback"),
            None,
            Some("10"),
            Some("s-1"),
            Some("4"),
            Some("201"),
        ]
    );
    assert!(out[3].ok && out[3].message.as_deref().unwrap().contains("default"));
    assert!(!out[4].ok);
}

#[test]
fn missing_values_only_satisfy_negative_operators() {
    for op in ["eq", "gt", "contains", "startsWith", "matches", "typeIs", "lengthEq", "in", "exists"] {
        assert_eq!(apply_op(op, &Actual::Missing, "x"), Ok(false), "{op}");
    }
    for op in ["neq", "notContains", "notExists", "isEmpty"] {
        assert_eq!(apply_op(op, &Actual::Missing, "x"), Ok(true), "{op}");
    }
    assert_eq!(apply_op("eq", &Actual::Value(json!(null)), "null"), Ok(true));
}
