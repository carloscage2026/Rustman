import { describe, expect, test } from "nsh/test";
import { createMemoryStoreAdapter } from "../storage/adapter";
import {
  createConditionSpec,
  createDelayStep,
  createIfStep,
  createLoopStep,
  createRequestStep,
  createScriptStep,
  createSubScenarioStep,
} from "../testing/scenarioOps";
import type { Scenario } from "../testing/types";
import { createDefaultScenarioSettings } from "../testing/types";
import type { Collection, CollectionRequestItem, RequestDraft } from "../types/models";
import {
  createBlankRequestDraft,
  createBlankWebSocketDraft,
  createDefaultAuth,
  createEnvVariable,
  createKeyValueRow,
} from "../types/models";
import type { CompileContext } from "./compile";
import { compileLoadTest, isPrivateHost, LoadCompileError } from "./compile";
import { appendPoints, createLoadTestStore } from "./loadTestStore";
import { createLegacyLoadTestRepository } from "./repository";
import type { LoadSnapshot, LoadTestBridge, LoadTestConfig, SecondBucket } from "./types";

function item(id: string, name: string, draft: Partial<RequestDraft>): CollectionRequestItem {
  return { id, name, draft: createBlankRequestDraft({ name, ...draft }), updatedAt: 0 };
}

function shop(): Collection {
  return {
    id: "col1",
    name: "Shop",
    variables: [createEnvVariable("base", "https://api.shop.test")],
    folders: [],
    requests: [
      item("login", "Login", {
        method: "POST",
        url: "{{base}}/login",
        body: { mode: "raw", rawLanguage: "json", raw: '{"user":"{{user}}","n":"{{$randomInt}}"}', urlencoded: [], formdata: [] },
        extractors: [{ id: "x", enabled: true, source: "jsonpath", expression: "$.token", varName: "token", scope: "local" }],
        scripts: { preRequest: "pm.variables.set('a', 1)", postResponse: "" },
      }),
      item("orders", "Orders", {
        url: "{{base}}/orders/:id?ignored=1",
        pathVariables: [createKeyValueRow("id", "{{orderId}}")],
        params: [createKeyValueRow("page", "{{page}}"), createKeyValueRow("off", "x", false)],
        headers: [createKeyValueRow("X-Token", "{{token}}"), createKeyValueRow("X-Env", "{{envOnly}}")],
        cookies: [createKeyValueRow("sid", "s1")],
        auth: { ...createDefaultAuth(), type: "bearer", bearerToken: "{{apiToken}}" },
        assertions: [{ id: "a", enabled: true, source: "status", op: "eq", expected: "{{okStatus}}" }],
      }),
      { id: "feed", name: "Feed", draft: createBlankWebSocketDraft({ name: "Feed", url: "wss://api.shop.test/feed" }), updatedAt: 0 },
    ],
    createdAt: 0,
    updatedAt: 0,
  };
}

function config(overrides: Partial<LoadTestConfig>): LoadTestConfig {
  return {
    id: "lt1",
    name: "Spike",
    source: { kind: "collection", collectionId: "col1", folderId: null },
    environmentId: "env1",
    model: "vus",
    stages: [{ durationSec: 30, target: 50 }],
    preAllocatedVus: 10,
    maxVus: 100,
    maxIterations: null,
    gracefulStopSec: 10,
    thinkTimeMs: 100,
    http: { timeoutMs: 5000, keepAlive: true, followRedirects: true, perVuCookies: false },
    dataFileId: "d1",
    dataMode: "random",
    thresholds: [{ id: "t", metric: "p95", stepId: null, op: "<", value: 300, abortOnFail: true }],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

function context(collections: Collection[], scenarios: Scenario[] = []): CompileContext {
  return {
    collections,
    environments: [
      {
        id: "env1",
        name: "Staging",
        variables: [
          createEnvVariable("apiToken", "secret-1"),
          createEnvVariable("envOnly", "e"),
          createEnvVariable("page", "2"),
          createEnvVariable("okStatus", "200"),
          // The data file and the extractor set these at run time: not baked in.
          createEnvVariable("user", "env-user"),
          createEnvVariable("token", "env-token"),
        ],
        updatedAt: 0,
      },
    ],
    globals: [createEnvVariable("orderId", "77")],
    scenario: (id) => scenarios.find((s) => s.id === id) ?? null,
    dataFile: async () => ({
      id: "d1",
      name: "users.csv",
      format: "csv",
      content: "user,pass\nann,1\nbob,2\n",
      rowCount: 2,
      sizeBytes: 20,
      createdAt: 0,
    }),
  };
}

type PlanRequest = {
  kind: "request";
  url: string;
  method: string;
  headers: { name: string; value: string }[];
  body?: string;
  assertions: { expected: string | null }[];
  extractors: { varName: string }[];
  auth?: { type: string };
  thinkTimeMs: number;
};

describe("load test compile", () => {
  test("a request whose large body was left out of memory is compiled with the body read back", async () => {
    const big = "y".repeat(70_000);
    const col = shop();
    const login = col.requests[0];
    login.draft = { ...login.draft, body: { ...login.draft.body, raw: "", rawOmitted: { length: big.length, requestId: "login" } } };
    const ctx: CompileContext = {
      ...context([col]),
      completeDraft: async (draft) => ({ ...draft, body: { ...draft.body, raw: big, rawOmitted: undefined } }),
    };
    const out = await compileLoadTest(config({}), ctx);
    expect((out.plan.steps as PlanRequest[])[0].body).toBe(big);
    expect(login.draft.body.raw).toBe("");

    let error: unknown = null;
    try {
      await compileLoadTest(config({}), context([col]));
    } catch (err) {
      error = err;
    }
    expect(error instanceof LoadCompileError).toBe(true);
    expect(String((error as Error).message)).toContain("could not be read");
  });

  test("a collection's requests: static values baked in, run-time names and engine variables kept", async () => {
    const out = await compileLoadTest(config({}), context([shop()]));
    const steps = out.plan.steps as PlanRequest[];
    expect(steps.length).toBe(2);
    const [login, orders] = steps;
    expect(login.url).toBe("https://api.shop.test/login");
    expect(login.body).toBe('{"user":"{{user}}","n":"{{$randomInt}}"}');
    expect(login.headers).toEqual([{ name: "Content-Type", value: "application/json" }]);
    expect(login.extractors.map((e) => e.varName)).toEqual(["token"]);
    expect(orders.url).toBe("https://api.shop.test/orders/77?page=2");
    expect(orders.headers).toEqual([
      { name: "X-Token", value: "{{token}}" },
      { name: "X-Env", value: "e" },
      { name: "Cookie", value: "sid=s1" },
      { name: "Authorization", value: "Bearer secret-1" },
    ]);
    expect(orders.assertions[0].expected).toBe("200");
    expect(orders.thinkTimeMs).toBe(100);
    expect(out.plan.data).toEqual({ rows: [{ user: "ann", pass: "1" }, { user: "bob", pass: "2" }], mode: "random" });
    expect(out.plan.thresholds).toEqual([{ id: "t", metric: "p95", op: "<", value: 300, abortOnFail: true }]);
    expect(out.hosts).toEqual(["api.shop.test"]);
    expect(out.notes).toEqual([
      "1 WebSocket request is left out: load tests send HTTP requests only.",
      "Pre-request and post-response scripts do not run in load tests; assertions and extractors do.",
    ]);
    expect(out.requestSteps.map((s) => s.name)).toEqual(["Login", "Orders"]);
  });

  test("a scenario: count loops, delays and sub-scenarios compile; other blocks are listed and left out", async () => {
    const sub: Scenario = {
      id: "sub",
      name: "Sub",
      steps: [createRequestStep({ collectionId: "col1", requestId: "login" })],
      settings: createDefaultScenarioSettings(),
      createdAt: 0,
      updatedAt: 0,
    };
    const main: Scenario = {
      ...sub,
      id: "main",
      name: "Main",
      steps: [
        createSubScenarioStep("sub"),
        createDelayStep("250"),
        { ...createLoopStep(), count: "3", body: [createRequestStep({ collectionId: "col1", requestId: "orders" }, { caseVariables: [createKeyValueRow("page", "9")] })] },
        { ...createIfStep(), condition: createConditionSpec(), then: [createRequestStep({ collectionId: "col1", requestId: "orders" })] },
        createScriptStep("pm.test('x', () => {})"),
      ],
    };
    const out = await compileLoadTest(
      config({ source: { kind: "scenario", scenarioId: "main" }, dataFileId: null }),
      context([shop()], [sub, main]),
    );
    const steps = out.plan.steps as { kind: string; ms?: number; count?: number; children?: PlanRequest[] }[];
    expect(steps.map((s) => s.kind)).toEqual(["group", "delay", "loop"]);
    expect(steps[1].ms).toBe(250);
    expect(steps[2].count).toBe(3);
    expect(steps[2].children![0].url).toBe("https://api.shop.test/orders/77?page=9");
    expect(out.notes).toContain("If / else blocks do not run in load tests: both branches are left out.");
    expect(out.notes).toContain("Script blocks do not run in load tests.");
  });

  test("OAuth 2.0 becomes a refreshed variable, Digest is signed by the engine, errors explain", async () => {
    const col = shop();
    col.requests = [
      item("me", "Me", {
        url: "https://api.shop.test/me",
        auth: {
          ...createDefaultAuth(),
          type: "oauth2",
          oauth2: { ...((createDefaultAuth().oauth2 ?? {}) as object), grantType: "client_credentials", accessToken: "" } as never,
        },
      }),
      item("dig", "Digest", {
        url: "http://10.0.0.5/secure",
        auth: { ...createDefaultAuth(), type: "digest", digest: { username: "u", password: "p" } as never },
      }),
    ];
    let calls = 0;
    const ctx = {
      ...context([col]),
      authRuntime: {
        oauth2Token: async () => {
          calls += 1;
          return { accessToken: `tok-${calls}`, tokenType: "Bearer" };
        },
      },
    };
    const out = await compileLoadTest(config({ dataFileId: null }), ctx);
    const [me, dig] = out.plan.steps as PlanRequest[];
    expect(me.headers).toEqual([{ name: "Authorization", value: "{{__auth_1}}" }]);
    expect(out.plan.variables).toEqual({ __auth_1: "Bearer tok-1" });
    expect(out.refreshers.length).toBe(1);
    expect(await out.refreshers[0].refresh()).toBe("Bearer tok-2");
    expect(dig.auth?.type).toBe("digest");
    expect(out.hosts).toEqual(["api.shop.test", "10.0.0.5"]);

    let error: unknown = null;
    try {
      await compileLoadTest(config({ source: { kind: "scenario", scenarioId: "gone" } }), ctx);
    } catch (err) {
      error = err;
    }
    expect(error instanceof LoadCompileError).toBe(true);
    expect((error as Error).message).toBe("The load test's scenario was deleted.");
  });

  test("private hosts and downsampled points", () => {
    expect(isPrivateHost("localhost:8080")).toBe(true);
    expect(isPrivateHost("192.168.1.20")).toBe(true);
    expect(isPrivateHost("172.20.0.1:3000")).toBe(true);
    expect(isPrivateHost("api.shop.test")).toBe(false);
    expect(isPrivateHost("8.8.8.8")).toBe(false);
    const bucket = (second: number): SecondBucket => ({
      second, requests: 10, failed: 0, bytes: 100, checksFailed: 0, activeVus: second % 7, p50: 1, p95: second % 11, p99: 3, max: 4,
    });
    const points = appendPoints([], Array.from({ length: 4000 }, (_, i) => bucket(i)));
    expect(points.length <= 3600).toBe(true);
    expect(points[0].second).toBe(0);
    expect(points[points.length - 1].requests).toBe(10);
  });
});

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

function snapshot(phase: LoadSnapshot["phase"], buckets: SecondBucket[], next: number): LoadSnapshot {
  return {
    id: "run-1",
    phase,
    model: "vus",
    startedAt: 1000,
    finishedAt: phase === "running" ? null : 4000,
    elapsedSec: 3,
    durationSec: 3,
    activeVus: 5,
    startedVus: 5,
    maxVus: 5,
    iterations: 30,
    droppedIterations: 0,
    requests: 60,
    failed: 1,
    bytes: 6000,
    rps: 20,
    checksPassed: 59,
    checksFailed: 1,
    latency: { count: 60, avg: 40, min: 10, p50: 35, p90: 60, p95: 80, p99: 120, max: 150 },
    statusCodes: [["200", 59], ["500", 1]],
    errors: [],
    errorExamples: [],
    steps: [{ id: "login", name: "Login", requests: 60, failed: 1, bytes: 6000, checksPassed: 59, checksFailed: 1, latency: { count: 60, avg: 40, min: 10, p50: 35, p90: 60, p95: 80, p99: 120, max: 150 } }],
    buckets,
    nextBucket: next,
    thresholds: [{ id: "t", metric: "p95", stepId: null, op: "<", limit: 300, value: 80, ok: true }],
    stopReason: null,
  };
}

describe("load test store", () => {
  test("starts on the engine, polls its snapshots, saves the result and exports it", async () => {
    const b = (s: number): SecondBucket => ({ second: s, requests: 20, failed: 0, bytes: 2000, checksFailed: 0, activeVus: 5, p50: 35, p95: 80, p99: 120, max: 150 });
    const script: LoadSnapshot[] = [snapshot("running", [b(0)], 1), snapshot("running", [b(1)], 2), snapshot("finished", [b(2)], 3)];
    const started: string[] = [];
    const sinceAsked: number[] = [];
    let forgotten = 0;
    const bridge: LoadTestBridge = {
      start: async (planJson) => {
        started.push(planJson);
        return "run-1";
      },
      snapshot: async (_id, since) => {
        sinceAsked.push(since);
        return JSON.stringify(script.shift() ?? snapshot("finished", [], 3));
      },
      stop: () => true,
      setVariable: () => true,
      forget: () => {
        forgotten += 1;
        return true;
      },
    };
    const files = new Map<string, string>();
    const toasts: string[] = [];
    let view: { kind: string } = { kind: "request" };
    const store = createLoadTestStore({
      repository: createLegacyLoadTestRepository(createMemoryStoreAdapter()),
      workspace: {
        collections: () => [shop()],
        environments: () => context([]).environments,
        globals: () => [],
        activeEnvId: () => "env1",
        showToast: (t: string) => toasts.push(t),
        openMainView: (v: { kind: string }) => {
          view = v;
        },
        mainView: () => view as never,
        showRequestView: () => undefined,
        saveToDataFile: async (name: string, content: string) => {
          files.set(name, content);
          return `/exports/${name}`;
        },
      },
      scenario: () => null,
      dataFile: async () => null,
      bridge,
      prefsAdapter: createMemoryStoreAdapter(),
      pollMs: 10,
      skipHydration: true,
    });
    const testCfg = store.createTest({ kind: "collection", collectionId: "col1", folderId: null }, "Spike");
    store.updateTest(testCfg.id, (t) => ({ ...t, stages: [{ durationSec: 3, target: 5 }] }));

    // Limits are checked before anything starts.
    store.setPrefs({ maxVus: 4 });
    const check = await store.prepare(testCfg.id);
    expect(check.problems).toEqual(["5 VUs is over the limit of 4 (Settings → Load tests)."]);
    expect(check.publicHosts).toEqual(["api.shop.test"]);
    expect(await store.start(testCfg.id)).toBe(null);
    store.setPrefs({ maxVus: 2000 });

    // Public hosts need the user's confirmation.
    expect(await store.start(testCfg.id)).toBe(null);
    expect(toasts[toasts.length - 1]).toBe("Confirm that you may load test api.shop.test first.");
    expect(started.length).toBe(0);
    const runId = await store.start(testCfg.id, undefined, { authorized: true });
    expect(runId).toBe("run-1");
    expect(view).toEqual({ kind: "loadrun", runId: "run-1" });
    expect(JSON.parse(started[0]).stages).toEqual([{ durationSec: 3, target: 5 }]);
    const deadline = Date.now() + 3000;
    while (!store.live()?.savedResultId && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(store.live()?.savedResultId).toBe("run-1");
    expect(store.live()?.points.map((p) => p.second)).toEqual([0, 1, 2]);
    expect(sinceAsked.slice(0, 3)).toEqual([0, 1, 2]);
    expect(forgotten).toBe(1);
    expect(store.runs().map((r) => r.id)).toEqual(["run-1"]);
    expect(store.runs()[0].peakVus).toBe(5);
    expect(store.running()).toBe(false);

    const result = await store.loadResult("run-1");
    expect(result?.summary.p95).toBe(80);
    await store.exportResult(result!, "csv");
    await store.exportResult(result!, "html");
    const csv = Array.from(files.entries()).find(([n]) => n.endsWith(".csv"))![1];
    expect(csv.split("\n")[1]).toBe("0,20,0,2000,0,5,35,80,120,150");
    const html = Array.from(files.entries()).find(([n]) => n.endsWith(".html"))![1];
    expect(html).toContain("<h1>Spike <small>finished</small></h1>");
    expect(html).toContain("<td>Login</td><td>60</td><td>1</td>");
  });
});
