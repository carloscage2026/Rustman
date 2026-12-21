/**
 * Exports declarative assertions and extractors as Postman test-script code
 * (Postman has no equivalent). The conversion is one way: importing the
 * collection again keeps the code as a script.
 */

import { describeAssertion, normalizeJsonPath } from "../engine/checks";
import type { AssertionRule, ExtractorRule } from "../types/models";

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * A JS accessor for a simple JSONPath (`$.a.b[0]['c d']`), or `null` when the
 * path uses wildcards, descendants, filters or slices.
 */
export function jsonPathToAccessor(path: string): string | null {
  const normalized = normalizeJsonPath(path);
  let rest = normalized.slice(1);
  let accessor = "";
  while (rest.length > 0) {
    const dot = /^\.([A-Za-z_$][A-Za-z0-9_$]*)/.exec(rest);
    if (dot) {
      accessor += `.${dot[1]}`;
      rest = rest.slice(dot[0].length);
      continue;
    }
    const index = /^\[(\d+)\]/.exec(rest);
    if (index) {
      accessor += `[${index[1]}]`;
      rest = rest.slice(index[0].length);
      continue;
    }
    const quoted = /^\[(?:'([^'\\]*)'|"([^"\\]*)")\]/.exec(rest);
    if (quoted) {
      const key = quoted[1] ?? quoted[2] ?? "";
      accessor += IDENTIFIER_RE.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
      rest = rest.slice(quoted[0].length);
      continue;
    }
    return null;
  }
  return accessor;
}

/** A JS string expression for user text, resolving `{{variables}}` in Postman. */
function textLiteral(text: string): string {
  return text.includes("{{") ? `pm.variables.replaceIn(${JSON.stringify(text)})` : JSON.stringify(text);
}

function valueExpression(source: string, target: string, group?: number): string | null {
  switch (source) {
    case "status":
      return "pm.response.code";
    case "responseTime":
      return "pm.response.responseTime";
    case "size":
      return "pm.response.responseSize";
    case "header":
      return `pm.response.headers.get(${JSON.stringify(target)})`;
    case "cookie":
      return `pm.cookies.get(${JSON.stringify(target)})`;
    case "body":
      return "pm.response.text()";
    case "value":
      return textLiteral(target);
    case "jsonpath": {
      const accessor = jsonPathToAccessor(target);
      return accessor === null ? null : `rustmanRead(() => pm.response.json()${accessor})`;
    }
    case "regex": {
      const pick = group !== undefined ? `m[${group}]` : "(m.length > 1 ? m[1] : m[0])";
      return `rustmanRead(() => { const m = pm.response.text().match(new RegExp(${JSON.stringify(target)})); return m ? ${pick} : undefined; })`;
    }
    default:
      return null;
  }
}

/** The expected value as a JS literal: numbers, booleans, null and JSON as such, text as a string. */
function expectedLiteral(expected: string): string {
  const trimmed = expected.trim();
  if (trimmed.includes("{{")) return textLiteral(expected);
  if (trimmed !== "" && !Number.isNaN(Number(trimmed))) return trimmed;
  if (trimmed === "true" || trimmed === "false" || trimmed === "null") return trimmed;
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {
      // Not JSON: a string.
    }
  }
  return JSON.stringify(expected);
}

function numberLiteral(expected: string): string {
  const trimmed = expected.trim();
  return trimmed.includes("{{") ? `Number(${textLiteral(trimmed)})` : String(Number(trimmed));
}

function listLiteral(expected: string): string {
  const trimmed = expected.trim();
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return trimmed;
  } catch {
    // A comma-separated list.
  }
  return `[${trimmed.split(",").map((item) => expectedLiteral(item.trim())).join(", ")}]`;
}

function assertionExpectation(rule: AssertionRule, actual: string): string | null {
  const expected = rule.expected ?? "";
  switch (rule.op) {
    case "eq":
      return `pm.expect(${actual}).to.eql(${expectedLiteral(expected)});`;
    case "neq":
      return `pm.expect(${actual}).to.not.eql(${expectedLiteral(expected)});`;
    case "gt":
      return `pm.expect(Number(${actual})).to.be.above(${numberLiteral(expected)});`;
    case "gte":
      return `pm.expect(Number(${actual})).to.be.at.least(${numberLiteral(expected)});`;
    case "lt":
      return `pm.expect(Number(${actual})).to.be.below(${numberLiteral(expected)});`;
    case "lte":
      return `pm.expect(Number(${actual})).to.be.at.most(${numberLiteral(expected)});`;
    case "contains":
      return `pm.expect(${actual}).to.include(${expectedLiteral(expected)});`;
    case "notContains":
      return `pm.expect(${actual}).to.not.include(${expectedLiteral(expected)});`;
    case "startsWith":
      return `pm.expect(String(${actual}).startsWith(${textLiteral(expected)})).to.be.true;`;
    case "endsWith":
      return `pm.expect(String(${actual}).endsWith(${textLiteral(expected)})).to.be.true;`;
    case "matches":
      return `pm.expect(String(${actual})).to.match(new RegExp(${JSON.stringify(expected)}));`;
    case "exists":
      return `pm.expect(${actual}).to.not.be.undefined;`;
    case "notExists":
      return `pm.expect(${actual}).to.be.undefined;`;
    case "isEmpty":
      return `pm.expect(${actual}).to.be.empty;`;
    case "notEmpty":
      return `pm.expect(${actual}).to.not.be.empty;`;
    case "typeIs":
      return expected.trim() === "integer"
        ? `pm.expect(Number.isInteger(${actual})).to.be.true;`
        : `pm.expect(${actual}).to.be.a(${JSON.stringify(expected.trim())});`;
    case "lengthEq":
      return `pm.expect(${actual}).to.have.lengthOf(${numberLiteral(expected)});`;
    case "lengthGt":
      return `pm.expect((${actual}).length).to.be.above(${numberLiteral(expected)});`;
    case "lengthLt":
      return `pm.expect((${actual}).length).to.be.below(${numberLiteral(expected)});`;
    case "in":
      return `pm.expect(${actual}).to.be.oneOf(${listLiteral(expected)});`;
    case "matchesSchema":
      return rule.source === "body"
        ? `pm.response.to.have.jsonSchema(${expected.trim() || "{}"});`
        : `pm.expect(${actual}).to.have.jsonSchema(${expected.trim() || "{}"});`;
    default:
      return null;
  }
}

const SCOPE_API: Record<ExtractorRule["scope"], string> = {
  environment: "pm.environment",
  collection: "pm.collectionVariables",
  global: "pm.globals",
  local: "pm.variables",
};

/** Postman test-script code for the enabled rules, or "" when there are none. */
export function checksToPostmanScript(
  assertions: AssertionRule[] | undefined,
  extractors: ExtractorRule[] | undefined,
): string {
  const enabledExtractors = (extractors ?? []).filter((e) => e.enabled && e.varName.trim());
  const enabledAssertions = (assertions ?? []).filter((a) => a.enabled);
  if (enabledExtractors.length === 0 && enabledAssertions.length === 0) return "";

  const lines: string[] = [
    "// Exported from Rustman's declarative assertions and extractors.",
    "const rustmanRead = (read) => { try { return read(); } catch (e) { return undefined; } };",
  ];
  for (const ex of enabledExtractors) {
    const value = valueExpression(ex.source, (ex.expression ?? "").trim(), ex.group);
    const name = JSON.stringify(ex.varName.trim());
    if (value === null) {
      lines.push(`// Not exported: extract ${ex.varName} from ${ex.source} ${ex.expression ?? ""}`.trimEnd());
      continue;
    }
    const fallback = ex.defaultValue !== undefined ? ` ?? ${JSON.stringify(ex.defaultValue)}` : "";
    lines.push(`{ const value = ${value}${fallback}; if (value !== undefined) ${SCOPE_API[ex.scope]}.set(${name}, typeof value === "string" ? value : JSON.stringify(value)); }`);
  }
  for (const rule of enabledAssertions) {
    const name = JSON.stringify(rule.name?.trim() || describeAssertion(rule));
    const actual = valueExpression(rule.source, (rule.target ?? "").trim());
    const expectation = actual === null ? null : assertionExpectation(rule, actual);
    if (expectation === null) {
      lines.push(`// Not exported: ${describeAssertion(rule)}`);
      continue;
    }
    lines.push(`pm.test(${name}, function () { ${expectation} });`);
  }
  return lines.join("\n");
}
