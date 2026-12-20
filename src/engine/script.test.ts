import { describe, expect, test } from "nsh/test";
import type {
  ConsoleEntry,
  ConsoleLogEntry,
  ConsoleNetworkEntry,
  HttpResponseData,
} from "../types/models";
import { createBlankRequestDraft, createEnvVariable } from "../types/models";
import {
  CryptoJS,
  applyScopeMutations,
  buildLayeredVariableMap,
  createExpect,
  createResponseToAssertion,
  enc,
  executeRequestWithScripts,
  findUnresolvedVariables,
  interpolateString,
  isDynamicVariable,
  resolveDynamicVariable,
} from "./index";

function makeJsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

// ---------------------------------------------------------------------------
// 1. Layered Variables & Built-in Dynamic Variables
// ---------------------------------------------------------------------------

describe("layered & dynamic variables", () => {
  test("buildLayeredVariableMap enforces local > environment > collection > globals precedence", () => {
    const merged = buildLayeredVariableMap({
      globals: [
        createEnvVariable("gOnly", "G"),
        createEnvVariable("shared", "from-global"),
        createEnvVariable("envWins", "from-global"),
        createEnvVariable("colWins", "from-global"),
        createEnvVariable("disabledVar", "skip", false),
      ],
      collection: [
        createEnvVariable("cOnly", "C"),
        createEnvVariable("colWins", "from-collection"),
        createEnvVariable("envWins", "from-collection"),
        createEnvVariable("shared", "from-collection"),
      ],
      environment: [
        createEnvVariable("eOnly", "E"),
        createEnvVariable("envWins", "from-env"),
        createEnvVariable("shared", "from-env"),
      ],
      local: {
        shared: "from-local",
      },
    });

    expect(merged).toEqual({
      gOnly: "G",
      cOnly: "C",
      eOnly: "E",
      colWins: "from-collection",
      envWins: "from-env",
      shared: "from-local",
    });
  });

  test("resolves built-in dynamic Postman variables and exempts them from unresolved warnings", () => {
    expect(isDynamicVariable("$guid")).toBe(true);
    expect(isDynamicVariable("$timestamp")).toBe(true);
    expect(isDynamicVariable("$unknownDyn")).toBe(false);

    const guid = resolveDynamicVariable("$guid") ?? "";
    expect(guid).toMatch(/^[0-9a-f-]{36}$/i);

    const ts = resolveDynamicVariable("$timestamp") ?? "";
    expect(Number(ts)).toBeGreaterThan(1_700_000_000);

    const iso = resolveDynamicVariable("$isoTimestamp") ?? "";
    expect(iso).toContain("T");

    const randInt = Number(resolveDynamicVariable("$randomInt"));
    expect(randInt).toBeGreaterThanOrEqual(0);
    expect(randInt).toBeLessThanOrEqual(1000);

    const out = interpolateString("id={{$guid}}&t={{$timestamp}}&x={{missing}}", {});
    expect(out).not.toContain("{{$guid}}");
    expect(out).not.toContain("{{$timestamp}}");
    expect(out).toContain("{{missing}}");

    expect(
      findUnresolvedVariables("{{$guid}}/{{$isoTimestamp}}/{{$randomEmail}}/{{missing}}", {}),
    ).toEqual(["missing"]);
  });
});

// ---------------------------------------------------------------------------
// 2. Chai-style Expect & pm.response.to.*
// ---------------------------------------------------------------------------

describe("expect & response assertions", () => {
  const expectFn = createExpect();

  test("supports core Chai chains, flags, and methods", () => {
    expectFn(42).to.equal(42);
    expectFn(42).to.not.equal(43);
    expectFn("hello world").to.be.a("string").and.include("world");
    expectFn([1, 2, 3]).to.be.an("array").with.lengthOf(3);
    expectFn({ a: 1, b: { c: 2 } }).to.deep.equal({ a: 1, b: { c: 2 } });
    expectFn({ a: 1, b: { c: 2 } }).to.eql({ a: 1, b: { c: 2 } });
    expectFn({ a: 1, b: { c: 2 } }).to.have.nested.property("b.c", 2);
    expectFn({ a: 1, b: 2 }).to.have.keys("a", "b");
    expectFn({ a: 1, b: 2 }).to.have.any.keys("b", "z");
    expectFn(10).to.be.above(5).and.below(20).and.within(10, 10);
    expectFn(10).to.be.least(10).and.most(10);
    expectFn(3.1415).to.be.closeTo(3.14, 0.01);
    expectFn("abc-123").to.match(/^abc-\d+$/);
    expectFn("foo").to.be.oneOf(["foo", "bar"]);
    expectFn(null).to.be.null;
    expectFn(undefined).to.be.undefined;
    expectFn(true).to.be.true.and.ok;
    expectFn(false).to.be.false;
    expectFn({}).to.be.empty;
    expectFn([1]).to.not.be.empty;
    expectFn(() => {
      throw new Error("boom");
    }).to.throw("boom");

    // property() with 1 argument checks existence without comparing to undefined
    const propVal = { foo: "bar" };
    expectFn(propVal).to.have.property("foo");
    expect(() => expectFn(propVal).to.have.property("missing")).toThrow();
    expect(() => expectFn(1).to.equal(2)).toThrow();
    expect(() => expectFn("a").to.be.a("number")).toThrow();
  });

  test("supports Postman pm.response.to.* assertions", () => {
    const resp: HttpResponseData = {
      status: 201,
      statusText: "Created",
      ok: true,
      finalUrl: "https://example.com/items",
      redirected: false,
      elapsedMs: 120,
      sizeBytes: 34,
      contentType: "application/json; charset=utf-8",
      headers: [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
      cookies: [],
      bodyText: JSON.stringify({ id: 7, nested: { name: "rustman" } }),
      timestamp: Date.now(),
    };

    const to = createResponseToAssertion(resp);
    to.have.status(201);
    to.have.status("Created");
    to.be.success;
    to.be.json;
    to.have.header("content-type", /application\/json/);
    to.have.jsonBody("id", 7);
    to.have.jsonBody("nested.name", "rustman");
    to.not.have.status(404);
    expect(() => to.have.status(200)).toThrow();
    expect(() => to.have.jsonBody("id", 99)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// 3. CryptoJS Shim (standard RFC test vectors)
// ---------------------------------------------------------------------------

describe("CryptoJS shim", () => {
  test("computes exact MD5, SHA1, SHA256, SHA512, and HMAC-SHA256 vectors", () => {
    // Standard test vectors for "abc" / "hello"
    expect(CryptoJS.MD5("hello").toString()).toBe("5d41402abc4b2a76b9719d911017c592");
    expect(CryptoJS.SHA1("abc").toString()).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
    expect(CryptoJS.SHA256("abc").toString()).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(CryptoJS.SHA512("abc").toString()).toBe(
      "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
    );
    expect(CryptoJS.HmacSHA256("data", "secret").toString(enc.Hex)).toBe(
      "1b2c16b75bd2a870c114153ccda5bcfca63314bc722fa160d690de133ccbb9db",
    );
    expect(CryptoJS.HmacMD5("The quick brown fox jumps over the lazy dog", "key").toString()).toBe(
      "80070713463e7749b90c2dc24911e275",
    );

    const b64 = enc.Base64.stringify(enc.Utf8.parse("Rustman:123"));
    expect(b64).toBe("UnVzdG1hbjoxMjM=");
    expect(enc.Utf8.stringify(enc.Base64.parse(b64))).toBe("Rustman:123");

    const rnd = CryptoJS.lib.WordArray.random(16);
    expect(rnd.sigBytes).toBe(16);
    expect(rnd.toString(enc.Hex)).toHaveLength(32);
  });
});

// ---------------------------------------------------------------------------
// 4. 3-Tier Script Execution Pipeline & Sandbox
// ---------------------------------------------------------------------------

describe("executeRequestWithScripts", () => {
  test("executes Collection -> Outer Folder -> Inner Folder -> Request in strict order for both phases", async () => {
    const logs: ConsoleEntry[] = [];
    const seenHeaders: Record<string, string> = {};

    const mockFetch: typeof fetch = (async (_url, init) => {
      const h = new Headers(init?.headers);
      h.forEach((v, k) => {
        seenHeaders[k.toLowerCase()] = v;
      });
      return makeJsonResponse(200, { ok: true, id: 42 });
    }) as typeof fetch;

    const draft = createBlankRequestDraft({
      name: "LeafReq",
      method: "GET",
      url: "https://api.example.com/v1/items?a=1",
    });

    const out = await executeRequestWithScripts({
      draft,
      preRequestChain: [
        {
          source: { scope: "collection", name: "Col", phase: "prerequest" },
          code: `
            pm.variables.set("order", "col");
            console.log("pre:col");
            pm.request.headers.upsert({ key: "X-Chain", value: "col" });
          `,
        },
        {
          source: { scope: "folder", name: "Outer", phase: "prerequest" },
          code: `
            pm.variables.set("order", pm.variables.get("order") + ">outer");
            console.log("pre:outer");
          `,
        },
        {
          source: { scope: "folder", name: "Inner", phase: "prerequest" },
          code: `
            pm.variables.set("order", pm.variables.get("order") + ">inner");
            console.log("pre:inner");
          `,
        },
        {
          source: { scope: "request", name: "LeafReq", phase: "prerequest" },
          code: `
            const full = pm.variables.get("order") + ">req";
            pm.variables.set("order", full);
            pm.request.headers.upsert({ key: "X-Order", value: full });
            pm.request.headers.upsert({ key: "X-Sig", value: CryptoJS.HmacSHA256("payload", "k").toString() });
            console.log("pre:req", full);
            pm.environment.set("lastOrder", full);
            pm.collectionVariables.set("colFlag", "yes");
            pm.globals.set("globalFlag", "global-val");
          `,
        },
      ],
      postResponseChain: [
        {
          source: { scope: "collection", name: "Col", phase: "test" },
          code: `
            console.log("post:col");
            pm.test("col status 200", () => pm.response.to.have.status(200));
          `,
        },
        {
          source: { scope: "folder", name: "Outer", phase: "test" },
          code: `
            console.log("post:outer");
            pm.test("outer json", () => pm.response.to.be.json);
          `,
        },
        {
          source: { scope: "request", name: "LeafReq", phase: "test" },
          code: `
            console.log("post:req");
            pm.test("id equals 42", () => {
              pm.expect(pm.response.json().id).to.equal(42);
            });
            pm.test("intentional failure", () => {
              pm.expect(pm.response.json().id).to.equal(99);
            });
            tests["legacy ok"] = pm.response.code === 200;
          `,
        },
      ],
      fetchImpl: mockFetch,
      onConsoleEntry: (entry) => logs.push(entry),
    });

    expect(out.httpResult.ok).toBe(true);
    expect(seenHeaders["x-order"]).toBe("col>outer>inner>req");
    expect(seenHeaders["x-chain"]).toBe("col");
    expect(seenHeaders["x-sig"]).toBe(CryptoJS.HmacSHA256("payload", "k").toString());

    const logSummaries = logs
      .filter((e): e is ConsoleLogEntry => e.kind === "log")
      .map((e) => e.summary);
    expect(logSummaries).toEqual([
      "pre:col",
      "pre:outer",
      "pre:inner",
      "pre:req col>outer>inner>req",
      "post:col",
      "post:outer",
      "post:req",
    ]);

    expect(out.testResults.map((t) => [t.name, t.passed])).toEqual([
      ["col status 200", true],
      ["outer json", true],
      ["id equals 42", true],
      ["intentional failure", false],
      ["legacy ok", true],
    ]);

    expect(out.mutations.environment.set).toEqual({
      lastOrder: "col>outer>inner>req",
    });
    expect(out.mutations.collection.set).toEqual({ colFlag: "yes" });
    expect(out.mutations.globals.set).toEqual({ globalFlag: "global-val" });

    // applyScopeMutations preserves secret flag & existing IDs
    const existing = [
      createEnvVariable("colFlag", "old", true, true),
      createEnvVariable("keepMe", "123", false, false),
    ];
    const updated = applyScopeMutations(existing, out.mutations.collection);
    expect(updated[0].id).toBe(existing[0].id);
    expect(updated[0].secret).toBe(true);
    expect(updated[0].value).toBe("yes");
    expect(updated[1]).toEqual(existing[1]);
  });

  test("supports pm.sendRequest in both async/await and callback styles and logs network entries", async () => {
    const entries: ConsoleEntry[] = [];
    const seenUrls: string[] = [];

    const mockFetch: typeof fetch = (async (url, init) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.endsWith("/auth/token")) {
        return makeJsonResponse(200, { token: "tok_abc_123" });
      }
      if (u.endsWith("/callback-check")) {
        return makeJsonResponse(200, { pong: true });
      }
      const auth = new Headers(init?.headers).get("authorization");
      return makeJsonResponse(200, { receivedAuth: auth });
    }) as typeof fetch;

    const draft = createBlankRequestDraft({
      method: "GET",
      url: "https://api.example.com/protected",
      headers: [],
    });

    const out = await executeRequestWithScripts({
      draft,
      preRequestChain: [
        {
          source: { scope: "request", name: "Protected", phase: "prerequest" },
          code: `
            const authRes = await pm.sendRequest({
              url: "https://api.example.com/auth/token",
              method: "POST",
              body: { mode: "raw", raw: JSON.stringify({ user: "demo" }) },
            });
            const tok = authRes.json().token;
            pm.environment.set("token", tok);
            pm.request.headers.upsert({ key: "Authorization", value: "Bearer " + tok });

            pm.sendRequest("https://api.example.com/callback-check", (err, res) => {
              if (err) throw err;
              pm.variables.set("cbPong", String(res.json().pong));
            });
          `,
        },
      ],
      postResponseChain: [
        {
          source: { scope: "request", name: "Protected", phase: "test" },
          code: `
            pm.test("Main request received injected Bearer token", () => {
              pm.expect(pm.response.json().receivedAuth).to.equal("Bearer tok_abc_123");
            });
            pm.test("Callback sub-request completed", () => {
              pm.expect(pm.variables.get("cbPong")).to.equal("true");
            });
          `,
        },
      ],
      fetchImpl: mockFetch,
      onConsoleEntry: (e) => entries.push(e),
    });

    expect(out.httpResult.ok).toBe(true);
    expect(out.scriptErrors).toHaveLength(0);
    expect(out.testResults.every((t) => t.passed)).toBe(true);

    const networkEntries = entries.filter(
      (e): e is ConsoleNetworkEntry => e.kind === "network",
    );
    expect(networkEntries.length).toBe(3);
    expect(networkEntries.filter((n) => n.origin === "sendRequest")).toHaveLength(2);
    expect(networkEntries.filter((n) => n.origin === "request")).toHaveLength(1);
    expect(networkEntries.find((n) => n.origin === "request")?.requestHeaders.some(
      (h) => h.name.toLowerCase() === "authorization" && h.value === "Bearer tok_abc_123",
    )).toBe(true);
  });

  test("handles circular console objects, shadowed globals, runtime errors, and async timeouts", async () => {
    const entries: ConsoleEntry[] = [];
    const mockFetch: typeof fetch = (async () =>
      makeJsonResponse(200, { ok: true })) as typeof fetch;

    const draft = createBlankRequestDraft({
      method: "GET",
      url: "https://api.example.com/safe",
    });

    const out = await executeRequestWithScripts({
      draft,
      preRequestChain: [
        {
          source: { scope: "request", name: "SandboxTest", phase: "prerequest" },
          code: `
            const obj = { name: "loop" };
            obj.self = obj;
            console.log("circular:", obj);
            console.log("processType:", typeof process, "storageType:", typeof Storage, "fetchType:", typeof fetch);
            const CryptoMod = require("crypto-js");
            console.info("sha:", CryptoMod.SHA256("abc").toString().slice(0, 8));
            throw new Error("boom in pre");
          `,
        },
      ],
      postResponseChain: [
        {
          source: { scope: "request", name: "SandboxTest", phase: "test" },
          code: `
            await new Promise((resolve) => setTimeout(resolve, 5000));
          `,
        },
      ],
      scriptTimeoutMs: 60,
      fetchImpl: mockFetch,
      onConsoleEntry: (e) => entries.push(e),
    });

    expect(out.httpResult.ok).toBe(true);
    expect(out.scriptErrors).toHaveLength(2);
    expect(out.scriptErrors[0].message).toContain("boom in pre");
    expect(out.scriptErrors[1].message).toContain("timed out");

    const logs = entries.filter((e): e is ConsoleLogEntry => e.kind === "log");
    expect(logs[0].summary).toContain("[Circular]");
    expect(logs[1].summary).toBe("processType: undefined storageType: undefined fetchType: undefined");
    expect(logs[2].summary).toBe("sha: ba7816bf");
  });

  test("terminates synchronous infinite loops via execution step budget without hanging", async () => {
    const mockFetch: typeof fetch = (async () =>
      makeJsonResponse(200, { ok: true })) as typeof fetch;

    const out = await executeRequestWithScripts({
      draft: createBlankRequestDraft({
        method: "GET",
        url: "https://api.example.com/loop",
      }),
      preRequestChain: [
        {
          source: { scope: "request", name: "InfiniteLoop", phase: "prerequest" },
          code: "while (true) {}",
        },
      ],
      postResponseChain: [],
      fetchImpl: mockFetch,
    });

    expect(out.httpResult.ok).toBe(true);
    expect(out.scriptErrors).toHaveLength(1);
    expect(out.scriptErrors[0].message).toContain("step limit");
  });
});
