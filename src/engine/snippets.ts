/**
 * Ready-to-insert Postman script snippets shown in the Scripts tab and
 * ScopeInspector editor.
 */

import type { ScriptPhase } from "../types/models";

export interface ScriptSnippet {
  id: string;
  label: string;
  code: string;
}

export const PRE_REQUEST_SNIPPETS: readonly ScriptSnippet[] = [
  {
    id: "pre-log",
    label: "Log to Console",
    code: 'console.log("Sending:", pm.request.method, pm.request.url.toString());',
  },
  {
    id: "pre-set-header",
    label: "Set Request Header",
    code: 'pm.request.headers.upsert({ key: "X-Request-Id", value: pm.variables.replaceIn("{{$guid}}") });',
  },
  {
    id: "pre-set-var",
    label: "Set Env Variable",
    code: 'pm.environment.set("timestamp", String(Math.floor(Date.now() / 1000)));',
  },
  {
    id: "pre-hmac",
    label: "HMAC-SHA256 Sign",
    code: [
      'const ts = String(Math.floor(Date.now() / 1000));',
      'const secret = pm.environment.get("apiSecret") || "demo-secret";',
      'const sig = CryptoJS.HmacSHA256(`${ts}:${pm.request.url.toString()}`, secret).toString(CryptoJS.enc.Hex);',
      'pm.request.headers.upsert({ key: "X-Timestamp", value: ts });',
      'pm.request.headers.upsert({ key: "X-Signature", value: sig });',
    ].join("\n"),
  },
  {
    id: "pre-send-req",
    label: "Send Sub-Request",
    code: [
      'const res = await pm.sendRequest("https://jsonplaceholder.typicode.com/posts/1");',
      'if (res.code === 200) {',
      '  const data = res.json();',
      '  pm.variables.set("subTitle", data.title || "");',
      '  console.log("Sub-request title:", data.title);',
      '}',
    ].join("\n"),
  },
];

export const POST_RESPONSE_SNIPPETS: readonly ScriptSnippet[] = [
  {
    id: "test-status-200",
    label: "Status code is 200",
    code: [
      'pm.test("Status code is 200", () => {',
      "  pm.response.to.have.status(200);",
      "});",
    ].join("\n"),
  },
  {
    id: "test-time-500",
    label: "Response time < 500ms",
    code: [
      'pm.test("Response time is less than 500ms", () => {',
      "  pm.expect(pm.response.responseTime).to.be.below(500);",
      "});",
    ].join("\n"),
  },
  {
    id: "test-json-prop",
    label: "JSON value check",
    code: [
      'pm.test("Response has expected id", () => {',
      "  const json = pm.response.json();",
      '  pm.expect(json).to.have.property("id");',
      "});",
    ].join("\n"),
  },
  {
    id: "test-save-var",
    label: "Save value to Env",
    code: [
      "const json = pm.response.json();",
      'if (json && json.id !== undefined) {',
      '  pm.environment.set("lastId", String(json.id));',
      '  console.log("Saved lastId =", json.id);',
      "}",
    ].join("\n"),
  },
  {
    id: "test-save-col-var",
    label: "Save to Collection Var",
    code: [
      "const json = pm.response.json();",
      'if (json && json.token) {',
      '  pm.collectionVariables.set("authToken", json.token);',
      "}",
    ].join("\n"),
  },
  {
    id: "test-header-json",
    label: "Content-Type is JSON",
    code: [
      'pm.test("Content-Type is JSON", () => {',
      '  pm.expect(pm.response.headers.get("content-type")).to.include("application/json");',
      "});",
    ].join("\n"),
  },
];

export function getSnippetsForPhase(phase: ScriptPhase): readonly ScriptSnippet[] {
  return phase === "prerequest" ? PRE_REQUEST_SNIPPETS : POST_RESPONSE_SNIPPETS;
}
