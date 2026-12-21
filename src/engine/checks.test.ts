import { describe, expect, test } from "nsh/test";
import { exportPostmanCollectionV21, importPostmanCollectionV21 } from "../storage/postman";
import { checksToPostmanScript, jsonPathToAccessor } from "../storage/postmanChecks";
import type { Collection } from "../types/models";
import {
  createAssertionRule,
  createBlankRequestDraft,
  createEnvVariable,
  createExtractorRule,
  createKeyValueRow,
} from "../types/models";
import { describeAssertion } from "./checks";
import { generateCurlCommand } from "./curl";
import { executeHttpRequest } from "./http";
import { executeRequestWithScripts } from "./scriptRunner";
import { applyPathVariables, extractPathVariableNames, syncPathVariables } from "./url";

const BODY = {
  data: { id: 42, token: "tok-1", items: [{ sku: "a" }, { sku: "b" }] },
  ok: true,
};

function jsonFetch(body: unknown = BODY, headers: Record<string, string> = {}) {
  const urls: string[] = [];
  const impl = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return new Response(JSON.stringify(body), {
      status: 201,
      headers: { "content-type": "application/json", "x-request-id": "r-9", ...headers },
    });
  }) as typeof fetch;
  return { urls, impl };
}

describe("path variables", () => {
  test("finds :name segments in the path only", () => {
    expect(extractPathVariableNames("https://api.test:8443/users/:id/posts/:post_id?x=:no#:no")).toEqual([
      "id",
      "post_id",
    ]);
    expect(extractPathVariableNames("{{baseUrl}}/orgs/:org/repos/:org")).toEqual(["org"]);
    expect(extractPathVariableNames("localhost:3000/a/::b/:c")).toEqual(["c"]);
    expect(extractPathVariableNames("http://[::1]:8080/:v")).toEqual(["v"]);
    expect(extractPathVariableNames("https://api.test")).toEqual([]);
  });

  test("keeps values while the URL changes and substitutes them, percent-encoded", () => {
    const first = syncPathVariables("https://api.test/users/:id", undefined) ?? [];
    first[0].value = "42";
    const second = syncPathVariables("https://api.test/users/:id/posts/:post", first) ?? [];
    expect(second.map((r) => [r.key, r.value])).toEqual([
      ["id", "42"],
      ["post", ""],
    ]);
    expect(syncPathVariables("https://api.test/users", second)).toEqual([]);
    expect(syncPathVariables("https://api.test/users", undefined)).toBeUndefined();

    const rows = [createKeyValueRow("id", "a b/c%20d"), createKeyValueRow("post", "")];
    expect(applyPathVariables("https://api.test/users/:id/posts/:post?q=:id", rows)).toBe(
      "https://api.test/users/a%20b%2Fc%20d/posts/:post?q=:id",
    );
  });

  test("requests and cURL exports use the resolved values", async () => {
    const draft = createBlankRequestDraft({
      url: "{{base}}/users/:id?full=1",
      params: [createKeyValueRow("full", "1")],
      pathVariables: [createKeyValueRow("id", "{{userId}}")],
    });
    const variables = { base: "https://api.test", userId: "7" };
    const { urls, impl } = jsonFetch();
    await executeHttpRequest(draft, { variables, fetchImpl: impl });
    expect(urls).toEqual(["https://api.test/users/7?full=1"]);
    expect(generateCurlCommand(draft, variables)).toContain("'https://api.test/users/7?full=1'");
  });

  test("round-trip through Postman url.variable", () => {
    const collection: Collection = {
      id: "c1",
      name: "Paths",
      folders: [],
      requests: [
        {
          id: "r1",
          name: "Get user",
          updatedAt: 0,
          draft: createBlankRequestDraft({
            name: "Get user",
            url: "https://api.test/users/:id",
            pathVariables: [createKeyValueRow("id", "42", true, "User id")],
          }),
        },
      ],
      createdAt: 0,
      updatedAt: 0,
    };
    const json = exportPostmanCollectionV21(collection);
    const doc = JSON.parse(json) as { item: { request: { url: { variable: unknown[] } } }[] };
    expect(doc.item[0].request.url.variable).toEqual([{ key: "id", value: "42", description: "User id" }]);
    const imported = importPostmanCollectionV21(json).collection.requests[0].draft;
    expect(imported.pathVariables?.map((r) => [r.key, r.value, r.description])).toEqual([["id", "42", "User id"]]);
  });
});

describe("declarative assertions and extractors", () => {
  test("extract before asserting and before post-response scripts, into the chosen scopes", async () => {
    const { impl } = jsonFetch();
    const draft = createBlankRequestDraft({
      name: "Login",
      url: "https://api.test/login",
      extractors: [
        createExtractorRule({ expression: "data.token", varName: "token", scope: "environment" }),
        createExtractorRule({ source: "header", expression: "X-Request-Id", varName: "reqId", scope: "local" }),
        createExtractorRule({ expression: "$.missing", varName: "absent", scope: "collection" }),
        createExtractorRule({ expression: "$.missing", varName: "withDefault", scope: "global", defaultValue: "dflt" }),
      ],
      assertions: [
        createAssertionRule({ source: "status", op: "in", expected: "200, 201" }),
        createAssertionRule({ source: "jsonpath", target: "$.data.token", op: "eq", expected: "{{token}}" }),
        createAssertionRule({ source: "jsonpath", target: "$.data.items[*].sku", op: "lengthEq", expected: "2" }),
        createAssertionRule({ name: "Has id", source: "jsonpath", target: "$.data.id", op: "typeIs", expected: "integer" }),
        createAssertionRule({ source: "header", target: "content-type", op: "contains", expected: "xml" }),
        createAssertionRule({ source: "status", op: "eq", expected: "201", enabled: false }),
      ],
      scripts: {
        preRequest: "",
        postResponse: `pm.test("script sees extracted", () => pm.expect(pm.environment.get("token")).to.equal("tok-1"));`,
      },
    });

    const out = await executeRequestWithScripts({
      draft,
      preRequestChain: [],
      postResponseChain: [
        {
          source: { scope: "request", name: "Login", phase: "test" },
          code: draft.scripts.postResponse,
        },
      ],
      environmentVariables: [createEnvVariable("token", "old")],
      fetchImpl: impl,
    });

    expect(out.scriptErrors).toEqual([]);
    expect(out.testResults.map((t) => [t.name, t.passed, t.source.phase])).toEqual([
      ["Extract absent", false, "assertion"],
      ["Status code is one of 200, 201", true, "assertion"],
      ["$.data.token equals {{token}}", true, "assertion"],
      ["$.data.items[*].sku length = 2", true, "assertion"],
      ["Has id", true, "assertion"],
      ["Header content-type contains xml", false, "assertion"],
      ["script sees extracted", true, "test"],
    ]);
    expect(out.testResults[5].error).toContain("Expected header \"content-type\" to contain xml");
    expect(out.mutations.environment.set).toEqual({ token: "tok-1" });
    expect(out.mutations.globals.set).toEqual({ withDefault: "dflt" });
    expect(out.mutations.collection.set).toEqual({});
    expect(out.localVariables).toEqual({ reqId: "r-9" });
  });

  test("checks do not run when the request fails", async () => {
    const failing = (async () => {
      throw new TypeError("connection refused");
    }) as typeof fetch;
    const out = await executeRequestWithScripts({
      draft: createBlankRequestDraft({
        url: "https://api.test/x",
        assertions: [createAssertionRule()],
      }),
      preRequestChain: [],
      postResponseChain: [],
      fetchImpl: failing,
    });
    expect(out.testResults).toEqual([]);
  });

  test("names describe rules that have none", () => {
    expect(describeAssertion(createAssertionRule())).toBe("Status code equals 200");
    expect(describeAssertion(createAssertionRule({ source: "jsonpath", target: "data.id", op: "exists" }))).toBe(
      "$.data.id exists",
    );
    expect(
      describeAssertion(createAssertionRule({ source: "body", op: "matchesSchema", expected: '{"type":"object"}' })),
    ).toBe("Body text matches JSON schema");
  });
});

describe("Postman export of checks", () => {
  test("simple JSONPaths become accessors; others are not exported", () => {
    expect(jsonPathToAccessor("$.data.items[0]['sku']")).toBe(".data.items[0].sku");
    expect(jsonPathToAccessor("data['two words']")).toBe('.data["two words"]');
    expect(jsonPathToAccessor("$..sku")).toBeNull();
    expect(jsonPathToAccessor("$.items[*]")).toBeNull();
    expect(jsonPathToAccessor("$.items[?@.a]")).toBeNull();
  });

  test("the exported code runs and passes in a Postman-style sandbox", async () => {
    const assertions = [
      createAssertionRule({ source: "status", op: "eq", expected: "201" }),
      createAssertionRule({ source: "status", op: "lt", expected: "300" }),
      createAssertionRule({ source: "jsonpath", target: "$.data.id", op: "eq", expected: "42" }),
      createAssertionRule({ source: "jsonpath", target: "data.token", op: "startsWith", expected: "tok" }),
      createAssertionRule({ source: "jsonpath", target: "data.items", op: "lengthEq", expected: "2" }),
      createAssertionRule({ source: "jsonpath", target: "$.ok", op: "eq", expected: "true" }),
      createAssertionRule({ source: "jsonpath", target: "$.nope", op: "notExists" }),
      createAssertionRule({ source: "jsonpath", target: "$.data.id", op: "typeIs", expected: "integer" }),
      createAssertionRule({ source: "header", target: "X-Request-Id", op: "eq", expected: "r-9" }),
      createAssertionRule({ source: "status", op: "in", expected: "200, 201" }),
      createAssertionRule({ source: "body", op: "contains", expected: "tok-1" }),
      createAssertionRule({ source: "regex", target: '"token":"([^"]+)"', op: "eq", expected: "tok-1" }),
      createAssertionRule({ source: "jsonpath", target: "$..sku", op: "exists" }),
    ];
    const extractors = [
      createExtractorRule({ expression: "$.data.token", varName: "token", scope: "environment" }),
      createExtractorRule({ expression: "$.missing", varName: "fallback", scope: "local", defaultValue: "d" }),
    ];
    const code = checksToPostmanScript(assertions, extractors);
    expect(code).toContain("// Not exported: $..sku exists");

    const out = await executeRequestWithScripts({
      draft: createBlankRequestDraft({ url: "https://api.test/x" }),
      preRequestChain: [],
      postResponseChain: [{ source: { scope: "request", name: "X", phase: "test" }, code }],
      fetchImpl: jsonFetch().impl,
    });
    expect(out.scriptErrors).toEqual([]);
    expect(out.testResults).toHaveLength(12);
    expect(out.testResults.filter((t) => !t.passed).map((t) => [t.name, t.error])).toEqual([]);
    expect(out.mutations.environment.set).toEqual({ token: "tok-1" });
    expect(out.localVariables).toEqual({ fallback: "d" });
  });
});
