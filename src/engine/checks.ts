/**
 * Declarative assertions and extractors: their metadata for editors, and
 * their evaluation by the native `Checks` module (JSONPath per RFC 9535,
 * regex, headers, cookies, JSON Schema). The load test engine evaluates the
 * same rules in Rust, so a rule means the same thing under load.
 */

import { Checks } from "rustman/native";
import type {
  AssertionOperator,
  AssertionRule,
  AssertionSource,
  ExtractorRule,
  ExtractorSource,
  HttpResponseData,
  VariableWriteScope,
} from "../types/models";

export const ASSERTION_SOURCES: { value: AssertionSource; label: string; target?: string }[] = [
  { value: "status", label: "Status code" },
  { value: "responseTime", label: "Response time (ms)" },
  { value: "size", label: "Size (bytes)" },
  { value: "header", label: "Header", target: "Header name" },
  { value: "cookie", label: "Cookie", target: "Cookie name" },
  { value: "jsonpath", label: "JSON body", target: "JSONPath, e.g. $.data.id" },
  { value: "body", label: "Body text" },
  { value: "regex", label: "Body regex", target: "Regex with a capture group" },
];

export const ASSERTION_OPERATORS: { value: AssertionOperator; label: string; takesExpected: boolean }[] = [
  { value: "eq", label: "equals", takesExpected: true },
  { value: "neq", label: "does not equal", takesExpected: true },
  { value: "gt", label: ">", takesExpected: true },
  { value: "gte", label: "≥", takesExpected: true },
  { value: "lt", label: "<", takesExpected: true },
  { value: "lte", label: "≤", takesExpected: true },
  { value: "contains", label: "contains", takesExpected: true },
  { value: "notContains", label: "does not contain", takesExpected: true },
  { value: "startsWith", label: "starts with", takesExpected: true },
  { value: "endsWith", label: "ends with", takesExpected: true },
  { value: "matches", label: "matches regex", takesExpected: true },
  { value: "exists", label: "exists", takesExpected: false },
  { value: "notExists", label: "does not exist", takesExpected: false },
  { value: "isEmpty", label: "is empty", takesExpected: false },
  { value: "notEmpty", label: "is not empty", takesExpected: false },
  { value: "typeIs", label: "is of type", takesExpected: true },
  { value: "lengthEq", label: "length =", takesExpected: true },
  { value: "lengthGt", label: "length >", takesExpected: true },
  { value: "lengthLt", label: "length <", takesExpected: true },
  { value: "in", label: "is one of", takesExpected: true },
  { value: "matchesSchema", label: "matches JSON schema", takesExpected: true },
];

export const EXTRACTOR_SOURCES: { value: ExtractorSource; label: string; expression?: string }[] = [
  { value: "jsonpath", label: "JSON body", expression: "JSONPath, e.g. $.token" },
  { value: "header", label: "Header", expression: "Header name" },
  { value: "cookie", label: "Cookie", expression: "Cookie name" },
  { value: "regex", label: "Body regex", expression: "Regex with a capture group" },
  { value: "status", label: "Status code" },
  { value: "responseTime", label: "Response time" },
];

export const VARIABLE_WRITE_SCOPES: { value: VariableWriteScope; label: string }[] = [
  { value: "environment", label: "Environment" },
  { value: "collection", label: "Collection" },
  { value: "global", label: "Global" },
  { value: "local", label: "Local (this run)" },
];

export function operatorTakesExpected(op: AssertionOperator): boolean {
  return ASSERTION_OPERATORS.find((o) => o.value === op)?.takesExpected ?? true;
}

export function sourceNeedsTarget(source: AssertionSource | ExtractorSource): boolean {
  return ["header", "cookie", "jsonpath", "regex", "value"].includes(source);
}

/** `data.id` and `[0].id` mean `$.data.id` and `$[0].id`. */
export function normalizeJsonPath(expr: string): string {
  const trimmed = expr.trim();
  if (trimmed.startsWith("$")) return trimmed;
  if (trimmed.startsWith("[")) return `$${trimmed}`;
  return `$.${trimmed}`;
}

function clip(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** A readable name for a rule without one: `Status code equals 200`, `$.data.id exists`. */
export function describeAssertion(rule: AssertionRule): string {
  const target = (rule.target ?? "").trim();
  const subject = (() => {
    switch (rule.source) {
      case "header":
        return `Header ${target}`;
      case "cookie":
        return `Cookie ${target}`;
      case "jsonpath":
        return normalizeJsonPath(target || "$");
      case "regex":
        return `Body /${target}/`;
      case "value":
        return `"${clip(target, 40)}"`;
      default:
        return ASSERTION_SOURCES.find((s) => s.value === rule.source)?.label ?? rule.source;
    }
  })();
  const op = ASSERTION_OPERATORS.find((o) => o.value === rule.op);
  const label = op?.label ?? rule.op;
  if (!op?.takesExpected || rule.op === "matchesSchema") return `${subject} ${label}`;
  return `${subject} ${label} ${clip(rule.expected ?? "")}`;
}

export interface ChecksEvaluator {
  evaluate(inputJson: string, body: string): Promise<string>;
}

export interface AssertionOutcome {
  id: string;
  passed: boolean;
  actual?: string;
  message?: string;
}

export interface ExtractionOutcome {
  id: string;
  ok: boolean;
  value?: string;
  message?: string;
}

export function detectNativeChecks(): ChecksEvaluator | null {
  try {
    if (
      typeof Checks !== "undefined" &&
      Checks !== null &&
      typeof (Checks as Partial<ChecksEvaluator>).evaluate === "function"
    ) {
      return Checks as ChecksEvaluator;
    }
  } catch {
    // Not part of this build.
  }
  return null;
}

/** Evaluates rules against a response; rules must already have their variables resolved. */
export async function evaluateChecks(
  evaluator: ChecksEvaluator | null,
  response: HttpResponseData,
  assertions: AssertionRule[],
  extractors: ExtractorRule[],
): Promise<{ assertions: AssertionOutcome[]; extractions: ExtractionOutcome[] }> {
  if (assertions.length === 0 && extractors.length === 0) {
    return { assertions: [], extractions: [] };
  }
  if (!evaluator) {
    const message = "Assertions and extractors need Rustman's native module.";
    return {
      assertions: assertions.map((a) => ({ id: a.id, passed: false, message })),
      extractions: extractors.map((e) => ({ id: e.id, ok: false, message })),
    };
  }
  const input = {
    response: {
      status: response.status,
      headers: response.headers.map((h) => ({ name: h.name, value: h.value })),
      cookies: response.cookies.map((c) => ({ name: c.name, value: c.value })),
      responseTimeMs: response.elapsedMs,
      sizeBytes: response.sizeBytes,
    },
    assertions: assertions.map((a) => ({
      id: a.id,
      source: a.source,
      target: a.target ?? null,
      op: a.op,
      expected: a.expected ?? null,
    })),
    extractors: extractors.map((e) => ({
      id: e.id,
      source: e.source,
      expression: e.expression ?? null,
      group: e.group ?? null,
      defaultValue: e.defaultValue ?? null,
    })),
  };
  const out = JSON.parse(await evaluator.evaluate(JSON.stringify(input), response.bodyText)) as {
    assertions?: AssertionOutcome[];
    extractions?: ExtractionOutcome[];
  };
  return { assertions: out.assertions ?? [], extractions: out.extractions ?? [] };
}
