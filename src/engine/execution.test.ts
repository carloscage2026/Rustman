import { describe, expect, test } from "nsh/test";
import { createWorkspaceStore } from "../state/workspace";
import { createMemoryStoreAdapter } from "../storage/adapter";
import type {
  Collection,
  CollectionRequestItem,
  RequestDraft,
} from "../types/models";
import {
  createBlankRequestDraft,
  createBlankWebSocketDraft,
  createEnvVariable,
} from "../types/models";
import {
  CryptoJS,
  applyMutationsToContext,
  createExecutionContext,
  executeRequestWithScripts,
  flattenRunOrder,
  prepareRequestExecution,
} from "./index";
import { generateCurlCommand } from "./curl";
import { executeHttpRequest } from "./http";
import { runSandboxedScript } from "./jsInterpreter";

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function recordingFetch(body: unknown = { ok: true }) {
  const urls: string[] = [];
  const impl = (async (url: string | URL | Request) => {
    urls.push(String(url));
    return makeJsonResponse(200, body);
  }) as typeof fetch;
  return { urls, impl };
}

function makeRequest(
  id: string,
  name: string,
  overrides?: Partial<RequestDraft>,
): CollectionRequestItem {
  return {
    id,
    name,
    draft: createBlankRequestDraft({ name, url: `https://api.test/${id}`, ...overrides }),
    updatedAt: 0,
  };
}

function makeCollection(): Collection {
  return {
    id: "col1",
    name: "Shop",
    folders: [
      {
        id: "fA",
        name: "Auth",
        folders: [
          {
            id: "fA1",
            name: "Tokens",
            folders: [],
            requests: [makeRequest("r3", "Refresh")],
            scripts: { preRequest: "pm.variables.set('level', 'tokens');", postResponse: "" },
          },
        ],
        requests: [makeRequest("r2", "Login")],
        scripts: { preRequest: "pm.variables.set('level', 'auth');", postResponse: "" },
      },
      {
        id: "fB",
        name: "Orders",
        folders: [],
        requests: [
          makeRequest("r4", "List"),
          {
            id: "ws1",
            name: "Feed",
            draft: createBlankWebSocketDraft({ name: "Feed", url: "wss://api.test/feed" }),
            updatedAt: 0,
          },
        ],
      },
    ],
    requests: [makeRequest("r1", "Health")],
    scripts: {
      preRequest: "pm.variables.set('level', 'collection');",
      postResponse: "pm.test('collection post', () => {});",
    },
    variables: [createEnvVariable("baseUrl", "https://api.test")],
    createdAt: 0,
    updatedAt: 0,
  };
}

async function runScript(code: string, extraGlobals: Record<string, unknown> = {}) {
  const out: unknown[] = [];
  let error: unknown = null;
  try {
    await runSandboxedScript({
      code,
      globals: { emit: (v: unknown) => out.push(v), ...extraGlobals },
    });
  } catch (err) {
    error = err;
  }
  return { out, error, message: error instanceof Error ? error.message : String(error) };
}

// ---------------------------------------------------------------------------
// Collection tree & request preparation
// ---------------------------------------------------------------------------

describe("collection run order", () => {
  test("visits each level's folders depth first, then its requests, and skips WebSocket requests", () => {
    const col = makeCollection();
    expect(flattenRunOrder(col).map((e) => e.item.name)).toEqual([
      "Refresh",
      "Login",
      "List",
      "Health",
    ]);

    const auth = flattenRunOrder(col, "fA");
    expect(auth.map((e) => e.item.name)).toEqual(["Refresh", "Login"]);
    expect(auth[0].folderId).toBe("fA1");
    expect(auth[0].folderPath.map((f) => f.name)).toEqual(["Auth", "Tokens"]);
    expect(flattenRunOrder(col, "missing")).toEqual([]);
  });
});

describe("prepareRequestExecution", () => {
  test("builds the scope chain, script chains and pm.info from a link without tab state", () => {
    const col = makeCollection();
    const item = col.folders[0].folders[0].requests[0];
    const prepared = prepareRequestExecution({
      collections: [col],
      link: { collectionId: "col1", folderId: "fA1", requestId: "r3" },
      draft: item.draft,
      requestScopeId: item.id,
      context: createExecutionContext({ globals: [createEnvVariable("g", "1")] }),
    });

    expect(prepared.collectionId).toBe("col1");
    expect(prepared.options.preRequestChain.map((e) => e.source.name)).toEqual([
      "Shop",
      "Auth",
      "Tokens",
    ]);
    expect(prepared.options.postResponseChain.map((e) => e.source.scope)).toEqual([
      "collection",
    ]);
    expect(prepared.options.info).toEqual({
      requestId: "r3",
      iteration: 0,
      iterationCount: 1,
      location: ["Shop", "Auth", "Tokens", "Refresh"],
    });
    expect(prepared.options.environmentVariables).toEqual([]);
    expect(prepared.baseCollectionVariables.map((v) => v.key)).toEqual(["baseUrl"]);
  });

  test("threads variables written by one request into the next", async () => {
    const col = makeCollection();
    const login = col.folders[0].requests[0];
    let ctx = createExecutionContext({
      environment: [createEnvVariable("envName", "staging")],
    });

    const first = prepareRequestExecution({
      collections: [col],
      link: { collectionId: "col1", folderId: "fA", requestId: login.id },
      draft: {
        ...login.draft,
        scripts: {
          preRequest: "",
          postResponse: `
            pm.environment.set("token", pm.response.json().token);
            pm.collectionVariables.set("seen", "1");
            pm.globals.set("g", "2");
            pm.variables.set("carry", "yes");
          `,
        },
      },
      requestScopeId: login.id,
      context: ctx,
    });
    const fetch1 = recordingFetch({ token: "abc123" });
    const out1 = await executeRequestWithScripts({ ...first.options, fetchImpl: fetch1.impl });
    expect(out1.scriptErrors).toEqual([]);
    ctx = applyMutationsToContext(ctx, first, out1);

    expect(ctx.environment?.find((v) => v.key === "token")?.value).toBe("abc123");
    expect(ctx.collectionVariables.col1.map((v) => v.key)).toEqual(["baseUrl", "seen"]);
    expect(ctx.globals.find((v) => v.key === "g")?.value).toBe("2");
    expect(ctx.local.carry).toBe("yes");

    const list = col.folders[1].requests[0];
    const second = prepareRequestExecution({
      collections: [col],
      link: { collectionId: "col1", folderId: "fB", requestId: list.id },
      draft: {
        ...list.draft,
        url: "{{baseUrl}}/orders?token={{token}}&carry={{carry}}&seen={{seen}}",
      },
      requestScopeId: list.id,
      context: ctx,
    });
    const fetch2 = recordingFetch();
    await executeRequestWithScripts({ ...second.options, fetchImpl: fetch2.impl });
    expect(fetch2.urls).toEqual(["https://api.test/orders?token=abc123&carry=yes&seen=1"]);
  });

  test("drops environment writes when the request runs without an environment", async () => {
    const col = makeCollection();
    const health = col.requests[0];
    const ctx = createExecutionContext();
    const prepared = prepareRequestExecution({
      collections: [col],
      link: { collectionId: "col1", folderId: null, requestId: health.id },
      draft: {
        ...health.draft,
        scripts: { preRequest: "pm.environment.set('x', '1');", postResponse: "" },
      },
      requestScopeId: health.id,
      context: ctx,
    });
    const out = await executeRequestWithScripts({
      ...prepared.options,
      fetchImpl: recordingFetch().impl,
    });
    const next = applyMutationsToContext(ctx, prepared, out);
    expect(next.environment).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Runner-facing pm APIs
// ---------------------------------------------------------------------------

describe("runner pm APIs", () => {
  test("iteration data is a layer between environment and local, with pm.info and pm.execution.location", async () => {
    const { urls, impl } = recordingFetch();
    const out = await executeRequestWithScripts({
      draft: createBlankRequestDraft({
        name: "Req",
        url: "https://api.test/users/{{userId}}?shared={{shared}}&mine={{mine}}",
      }),
      preRequestChain: [
        {
          source: { scope: "request", name: "Req", phase: "prerequest" },
          code: `
            pm.test("data", () => {
              pm.expect(pm.iterationData.get("userId")).to.equal(7);
              pm.expect(pm.iterationData.has("userId")).to.equal(true);
              pm.expect(pm.iterationData.toObject().shared).to.equal("from-data");
              pm.expect(pm.variables.get("userId")).to.equal("7");
              pm.expect(pm.variables.get("shared")).to.equal("from-data");
              pm.expect(pm.variables.get("mine")).to.equal("from-local");
              pm.expect(data.userId).to.equal(7);
              pm.expect(iteration).to.equal(2);
              pm.expect(pm.info.iteration).to.equal(2);
              pm.expect(pm.info.iterationCount).to.equal(5);
              pm.expect(pm.info.requestId).to.equal("req-9");
              pm.expect(pm.execution.location.current).to.equal("Req");
              pm.expect(pm.execution.location.join("/")).to.equal("Col/Req");
            });
          `,
        },
      ],
      postResponseChain: [],
      environmentVariables: [
        createEnvVariable("shared", "from-env"),
        createEnvVariable("mine", "from-env"),
      ],
      localVariables: { mine: "from-local" },
      iterationData: { userId: 7, shared: "from-data", mine: "from-data" },
      info: { requestId: "req-9", iteration: 2, iterationCount: 5, location: ["Col", "Req"] },
      fetchImpl: impl,
    });

    expect(out.scriptErrors).toEqual([]);
    expect(out.testResults.map((t) => [t.name, t.passed, t.error ?? ""])).toEqual([
      ["data", true, ""],
    ]);
    expect(urls).toEqual(["https://api.test/users/7?shared=from-data&mine=from-local"]);
    expect(out.localVariables).toEqual({ mine: "from-local" });
  });

  test("setNextRequest records the next request or a stop", async () => {
    const run = async (code: string) =>
      executeRequestWithScripts({
        draft: createBlankRequestDraft({ url: "https://api.test/a" }),
        preRequestChain: [],
        postResponseChain: [
          { source: { scope: "request", name: "A", phase: "test" }, code },
        ],
        fetchImpl: recordingFetch().impl,
      });

    expect((await run(`pm.execution.setNextRequest("Login");`)).control).toEqual({
      nextRequest: "Login",
      skipRequest: false,
    });
    expect((await run(`postman.setNextRequest(null);`)).control.nextRequest).toBeNull();
    expect((await run(`pm.test("x", () => {});`)).control.nextRequest).toBeUndefined();
  });

  test("skipRequest stops the remaining pre-request scripts, the request and the tests", async () => {
    const { urls, impl } = recordingFetch();
    const out = await executeRequestWithScripts({
      draft: createBlankRequestDraft({ url: "https://api.test/skip" }),
      preRequestChain: [
        {
          source: { scope: "collection", name: "C", phase: "prerequest" },
          code: `pm.execution.skipRequest(); pm.variables.set("after", "ran");`,
        },
        {
          source: { scope: "request", name: "R", phase: "prerequest" },
          code: `pm.variables.set("second", "ran");`,
        },
      ],
      postResponseChain: [
        {
          source: { scope: "request", name: "R", phase: "test" },
          code: `pm.test("never", () => {});`,
        },
      ],
      fetchImpl: impl,
    });

    expect(urls).toEqual([]);
    expect(out.control.skipRequest).toBe(true);
    expect(out.httpResult.ok).toBe(false);
    if (!out.httpResult.ok) {
      expect(out.httpResult.error.kind).toBe("skipped");
    }
    expect(out.testResults).toEqual([]);
    expect(out.localVariables).toEqual({ after: "ran" });
  });

  test("skipRequest outside a pre-request script is a script error", async () => {
    const out = await executeRequestWithScripts({
      draft: createBlankRequestDraft({ url: "https://api.test/a" }),
      preRequestChain: [],
      postResponseChain: [
        {
          source: { scope: "request", name: "A", phase: "test" },
          code: `pm.execution.skipRequest();`,
        },
      ],
      fetchImpl: recordingFetch().impl,
    });
    expect(out.scriptErrors.map((e) => e.message)).toEqual([
      "pm.execution.skipRequest() can only be called from a pre-request script.",
    ]);
  });

  test("pm.test.skip records a skipped result without running it", async () => {
    const out = await executeRequestWithScripts({
      draft: createBlankRequestDraft({ url: "https://api.test/a" }),
      preRequestChain: [],
      postResponseChain: [
        {
          source: { scope: "request", name: "A", phase: "test" },
          code: `
            pm.test.skip("later", () => { throw new Error("must not run"); });
            pm.test("now", () => {});
          `,
        },
      ],
      fetchImpl: recordingFetch().impl,
    });
    expect(out.testResults.map((t) => [t.name, t.passed, Boolean(t.skipped)])).toEqual([
      ["later", true, true],
      ["now", true, false],
    ]);
  });

  test("clearTimeout lets the script finish without waiting for its timeout", async () => {
    const t0 = Date.now();
    const out = await executeRequestWithScripts({
      draft: createBlankRequestDraft({ url: "https://api.test/a" }),
      preRequestChain: [
        {
          source: { scope: "request", name: "A", phase: "prerequest" },
          code: `
            const id = setTimeout(() => pm.variables.set("fired", "yes"), 1000);
            clearTimeout(id);
            pm.variables.set("done", "1");
          `,
        },
      ],
      postResponseChain: [],
      scriptTimeoutMs: 3000,
      fetchImpl: recordingFetch().impl,
    });
    expect(Date.now() - t0).toBeLessThan(900);
    expect(out.scriptErrors).toEqual([]);
    expect(out.localVariables).toEqual({ done: "1" });
  });
});

// ---------------------------------------------------------------------------
// Interpreter: sandbox guards and language fixes
// ---------------------------------------------------------------------------

describe("script sandbox guards", () => {
  test("built-in prototypes and namespaces cannot be changed", async () => {
    const attempts = [
      `Array.prototype.map = function () { return "pwned"; };`,
      `JSON.parse = null;`,
      `delete Math.max;`,
      `Math.PI++;`,
      `Object.assign(Object.prototype, { polluted: true });`,
      `({}).constructor.assign(Object.prototype, { polluted: true });`,
      `Object.defineProperty(Array.prototype, "evil", { value: 1 });`,
      `({})["__proto__"].polluted = true;`,
      `Object.setPrototypeOf(Promise.prototype, null);`,
      `Object.getPrototypeOf([].values()).next = null;`,
    ];
    for (const code of attempts) {
      const { error, message } = await runScript(code);
      expect(error instanceof TypeError).toBe(true);
      expect(message).toMatch(/blocked in Rustman script sandbox/);
    }
    expect([1, 2].map((x) => x * 2)).toEqual([2, 4]);
    expect(typeof JSON.parse).toBe("function");
    expect(typeof Math.max).toBe("function");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getOwnPropertyNames(Array.prototype).includes("evil")).toBe(false);
  });

  test("the Function constructor cannot be reached", async () => {
    const attempts = [
      `emit((function () {}).constructor("return 1")());`,
      `emit((() => 1).constructor.constructor("return 1")());`,
      `emit(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(emit), "constructor").value("return 1")());`,
      `const { constructor: F } = function () {}; emit(F("return 1")());`,
    ];
    for (const code of attempts) {
      const { out, error } = await runScript(code);
      expect(error === null).toBe(false);
      expect(out).toEqual([]);
    }
    // Hardened VMs (release builds, \`nsh test\`) hide the constructor already;
    // the sandbox also blocks it where development builds still expose it.
    const held = await runScript(`emit(holder.F("return 1")());`, { holder: { F: Function } });
    expect(held.message).toMatch(/Function constructor is not available/);
    expect(held.out).toEqual([]);
    const fnGlobal = await runScript(`Function("return 1");`);
    expect(fnGlobal.message).toMatch(/Function is not defined/);
    const accessor = await runScript(`({}).__defineGetter__("x", () => 1);`);
    expect(accessor.message).toMatch(/not available in Rustman script sandbox/);
  });

  test("the shared CryptoJS object is read-only for scripts", async () => {
    const { message } = await runScript(`CryptoJS.SHA256 = null;`, { CryptoJS });
    expect(message).toMatch(/blocked in Rustman script sandbox/);
    const nested = await runScript(`CryptoJS.enc.Hex.stringify = null;`, { CryptoJS });
    expect(nested.message).toMatch(/blocked in Rustman script sandbox/);
    expect(typeof CryptoJS.SHA256).toBe("function");
  });

  test("scripts keep normal object operations", async () => {
    const { out, error } = await runScript(`
      emit(Object.keys({ a: 1 }).join());
      emit([] instanceof Object);
      emit(({}).constructor === Object);
      emit(Object.assign({}, { b: 2 }).b);
      const o = {};
      Object.defineProperty(o, "x", { value: 3 });
      emit(o.x);
      emit(Object.freeze({ y: 1 }).y);
      const mine = { n: 1 };
      mine.n += 1;
      delete mine.n;
      emit("n" in mine);
      emit(Object.getOwnPropertyDescriptor({ z: 4 }, "z").value);
    `);
    expect(error).toBeNull();
    expect(out).toEqual(["a", true, true, 2, 3, 1, false, 4]);
  });
});

describe("interpreter language fixes", () => {
  test("for (let …) gives closures a binding per iteration; var keeps one", async () => {
    const { out, error } = await runScript(`
      const fns = [];
      for (let i = 0; i < 3; i++) { fns.push(() => i); }
      emit(fns.map((f) => f()).join(","));
      var gs = [];
      for (var j = 0; j < 3; j++) { gs.push(() => j); }
      emit(gs.map((g) => g()).join(","));
      let sum = 0;
      for (let k = 0; k < 5; k++) { if (k % 2) continue; sum += k; }
      emit(sum);
      let last = -1;
      for (let m = 0; m < 10; m++) { last = m; if (m === 4) break; }
      emit(last);
    `);
    expect(error).toBeNull();
    expect(out).toEqual(["0,1,2", "3,3,3", 6, 4]);
  });

  test("optional chaining short-circuits the whole chain", async () => {
    const { out, error } = await runScript(`
      const a = null;
      emit(a?.b.c);
      emit(a?.b());
      emit(a?.[0].x);
      const o = { b: { c: 1 }, f() { return { g: 2 }; } };
      emit(o?.b.c);
      emit(o.f?.().g);
      emit(o.missing?.x.y);
      emit(o.nothing?.());
      const d = { x: 1 };
      delete d?.x;
      emit(d.x);
      emit(a?.x ?? "fallback");
    `);
    expect(error).toBeNull();
    expect(out).toEqual([undefined, undefined, undefined, 1, 2, undefined, undefined, undefined, "fallback"]);

    const paren = await runScript(`const a = null; (a?.b).c;`);
    expect(paren.error instanceof TypeError).toBe(true);
  });

  test("cached programs run with each call's own globals", async () => {
    const first = await runScript(`emit(n * 2);`, { n: 1 });
    const second = await runScript(`emit(n * 2);`, { n: 2 });
    expect(first.out).toEqual([2]);
    expect(second.out).toEqual([4]);
  });
});

// ---------------------------------------------------------------------------
// Store commit
// ---------------------------------------------------------------------------

describe("WorkspaceStore.commitVariableMutations", () => {
  test("applies and persists writes per scope and drops writes without a target", async () => {
    const adapter = createMemoryStoreAdapter();
    const ws = createWorkspaceStore(adapter, { skipHydration: true, saveDebounceMs: 10 });
    const col = ws.createCollection("Vars");
    const env = ws.createEnvironment("Stage");

    ws.commitVariableMutations(
      {
        globals: { set: { g: "1" }, unset: [], cleared: false },
        collection: { set: { c: "2" }, unset: [], cleared: false },
        environment: { set: { e: "3" }, unset: [], cleared: false },
      },
      { collectionId: col.id, environmentId: env.id },
    );
    expect(ws.globals().map((v) => [v.key, v.value])).toEqual([["g", "1"]]);
    expect(
      ws.collections().find((c) => c.id === col.id)?.variables?.map((v) => [v.key, v.value]),
    ).toEqual([["c", "2"]]);
    expect(
      ws.environments().find((e) => e.id === env.id)?.variables.map((v) => [v.key, v.value]),
    ).toEqual([["e", "3"]]);

    ws.commitVariableMutations(
      {
        globals: { set: {}, unset: [], cleared: false },
        collection: { set: { lost: "x" }, unset: [], cleared: false },
        environment: { set: { lost: "y" }, unset: [], cleared: false },
      },
      { collectionId: null, environmentId: null },
    );
    expect(ws.collections().some((c) => (c.variables ?? []).some((v) => v.key === "lost"))).toBe(false);
    expect(ws.environments().some((e) => e.variables.some((v) => v.key === "lost"))).toBe(false);

    await ws.flushPersistence();
    const saved = await adapter.readJson<{ globals?: { key: string; value: string }[] }>("workspace");
    expect(saved?.globals?.map((v) => [v.key, v.value])).toEqual([["g", "1"]]);
  });
});

describe("requests whose large body was left out of memory", () => {
  test("are never sent or exported as cURL with an empty body", async () => {
    const draft = createBlankRequestDraft({
      method: "POST",
      url: "https://api.test/upload",
      body: { mode: "raw", rawLanguage: "json", raw: "", urlencoded: [], formdata: [], rawOmitted: { length: 70_000, requestId: "req1" } },
    });
    let fetched = 0;
    const result = await executeHttpRequest(draft, {
      fetchImpl: (async () => {
        fetched += 1;
        return new Response("{}");
      }) as typeof fetch,
    });
    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error.message).toContain("not loaded");
    expect(fetched).toBe(0);
    let thrown = "";
    try {
      generateCurlCommand(draft);
    } catch (err) {
      thrown = String(err);
    }
    expect(thrown).toContain("not loaded");
  });
});
