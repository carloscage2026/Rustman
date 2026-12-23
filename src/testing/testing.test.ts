import { describe, expect, test } from "nsh/test";
import { createWorkspaceStore } from "../state/workspace";
import { createMemoryStoreAdapter } from "../storage/adapter";
import type {
  AssertionRule,
  Collection,
  CollectionRequestItem,
  Environment,
  RequestDraft,
} from "../types/models";
import { createBlankRequestDraft, createId, createKeyValueRow, withRawBody } from "../types/models";
import {
  buildCollectionRunPlan,
  createCollectionRunConfig,
  orderedRunEntries,
  scenarioFromCollectionRun,
} from "./collectionRun";
import { DataFileError, detectDataFormat, parseCsvData, parseJsonData, rowForIteration } from "./dataFile";
import { redactHeaders, redactUrl } from "./redact";
import { createLegacyTestingRepository, createSqliteTestingRepository } from "./repository";
import type { RunnerDeps, RunInput } from "./runner";
import { mergeScopeMutations, runTests } from "./runner";
import {
  createConditionRule,
  createConditionSpec,
  createDelayStep,
  createGroupStep,
  createIfStep,
  createLoopStep,
  createParallelStep,
  createRequestStep,
  createScriptStep,
  createSetVariableStep,
  createSubScenarioStep,
  duplicateStep,
  findScenarioCycle,
  findStep,
  flattenSteps,
  indentStep,
  moveStep,
  outdentStep,
  unwrapGroup,
  validateSteps,
  wrapInBlock,
  wrapInGroup,
} from "./scenarioOps";
import { createEditHistory } from "./editHistory";
import { createTestingStore } from "./testingStore";
import type {
  IfStep,
  LoopStep,
  ParallelStep,
  RequestStep,
  RunReport,
  Scenario,
  ScenarioSettings,
  ScenarioStep,
  SetVariableStep,
  StepResult,
} from "./types";
import { createDefaultScenarioSettings } from "./types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error("Timed out waiting for condition");
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
}

type Handler = (call: Call, n: number, init?: RequestInit) => Response | Promise<Response>;

function router(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const counts = new Map<string, number>();
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name.toLowerCase()] = value;
    });
    const call = { method, url, headers };
    calls.push(call);
    const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
    const key = `${method} ${path}`;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    const handler = routes[key];
    return handler ? handler(call, n, init) : json(404, { error: "no route" });
  }) as typeof fetch;
  return { impl, calls };
}

function request(id: string, name: string, overrides?: Partial<RequestDraft>): CollectionRequestItem {
  return {
    id,
    name,
    draft: createBlankRequestDraft({ name, url: `https://api.test/${id}`, ...overrides }),
    updatedAt: 0,
  };
}

function statusIs200(): AssertionRule {
  return { id: createId("assert"), enabled: true, source: "status", op: "eq", expected: "200" };
}

function collectionOf(requests: CollectionRequestItem[], folders: Collection["folders"] = []): Collection {
  return { id: "col1", name: "Shop", folders, requests, variables: [], createdAt: 0, updatedAt: 0 };
}

const ENV: Environment = { id: "env1", name: "Dev", variables: [], updatedAt: 0 };

function makeDeps(
  collections: Collection[],
  fetchImpl: typeof fetch,
  extra?: Partial<RunnerDeps>,
): RunnerDeps & { commits: unknown[]; disposed: () => number } {
  const commits: unknown[] = [];
  let disposed = 0;
  return {
    collections: () => collections,
    environments: () => [ENV],
    activeEnvironmentId: () => ENV.id,
    globals: () => [],
    openSession: async () => ({
      fetchImpl,
      dispose: async () => {
        disposed += 1;
      },
    }),
    commitVariables: (bundle, target) => commits.push({ bundle, target }),
    ...extra,
    commits,
    disposed: () => disposed,
  };
}

function collectionRun(
  collection: Collection,
  settings: Partial<ScenarioSettings>,
  extra?: Partial<RunInput>,
): RunInput {
  const config = createCollectionRunConfig({ collectionId: collection.id, folderId: null }, settings);
  const plan = buildCollectionRunPlan(collection, config);
  return {
    source: { kind: "collection", id: collection.id, name: collection.name },
    mode: "collection",
    steps: plan.steps,
    folderPaths: plan.folderPaths,
    settings: config.settings,
    trigger: "manual",
    ...extra,
  };
}

function names(results: StepResult[]): string[] {
  return results.map((r) => r.name);
}

function recordResults() {
  const results: StepResult[] = [];
  return {
    results,
    onEvent: (event: Parameters<NonNullable<RunInput["onEvent"]>>[0]) => {
      if (event.type === "stepFinished") results.push(event.result);
    },
  };
}

// ---------------------------------------------------------------------------
// Data files
// ---------------------------------------------------------------------------

describe("data files", () => {
  test("CSV follows RFC 4180: quotes, escaped quotes, line breaks in fields, CRLF and a BOM", () => {
    const text = '\uFEFFname,note,city\r\n"Smith, Ann","said ""hi""",Paris\r\n\r\nBob,"two\nlines"\r\n';
    const parsed = parseCsvData(text);
    expect(parsed.columns).toEqual(["name", "note", "city"]);
    expect(parsed.rows).toEqual([
      { name: "Smith, Ann", note: 'said "hi"', city: "Paris" },
      { name: "Bob", note: "two\nlines", city: "" },
    ]);
    expect(parseCsvData("").rows).toEqual([]);
    expect(parseCsvData("a,b").rows).toEqual([]);
  });

  test("CSV and JSON errors explain the problem", () => {
    expect(() => parseCsvData('a,b\n"x,1\n')).toThrow("Unclosed quote starting on line 2.");
    expect(() => parseCsvData("id,id\n1,2")).toThrow('Column "id" appears twice in the header row.');
    expect(() => parseJsonData("{}")).toThrow("A JSON data file must be an array of objects.");
    expect(() => parseJsonData('[{"a":1}, 3]')).toThrow("Row 2 is not an object.");
    let caught: unknown = null;
    try {
      parseJsonData("[");
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof DataFileError).toBe(true);
  });

  test("JSON rows keep their types; later iterations reuse the last row", () => {
    const parsed = parseJsonData('[{"id":1,"tags":["a"]},{"id":2,"extra":true}]');
    expect(parsed.columns).toEqual(["id", "tags", "extra"]);
    expect(rowForIteration(parsed.rows, 0)).toEqual({ id: 1, tags: ["a"] });
    expect(rowForIteration(parsed.rows, 5)).toEqual({ id: 2, extra: true });
    expect(rowForIteration([], 0)).toBe(undefined);
    expect(detectDataFormat("users.JSON", "")).toBe("json");
    expect(detectDataFormat("rows", "  [1]")).toBe("json");
    expect(detectDataFormat("rows", "a,b")).toBe("csv");
  });
});

// ---------------------------------------------------------------------------
// Step tree edits
// ---------------------------------------------------------------------------

describe("scenario step tree", () => {
  function tree(): { steps: ScenarioStep[]; a: string; b: string; group: string; c: string } {
    const a = createRequestStep({ collectionId: "col1", requestId: "a" });
    const b = createRequestStep({ collectionId: "col1", requestId: "b" });
    const c = createRequestStep({ collectionId: "col1", requestId: "c" });
    const group = createGroupStep("Group", [c]);
    return { steps: [a, b, group], a: a.id, b: b.id, group: group.id, c: c.id };
  }

  const ids = (steps: ScenarioStep[]) => flattenSteps(steps).map((r) => `${r.depth}:${r.step.id}`);

  test("moves, indents and outdents; never moves a block into itself", () => {
    const t = tree();
    const moved = moveStep(t.steps, t.a, { parentId: t.group, slot: "children", index: 0 });
    expect(ids(moved)).toEqual([`0:${t.b}`, `0:${t.group}`, `1:${t.a}`, `1:${t.c}`]);
    expect(moveStep(t.steps, t.group, { parentId: t.group, slot: "children", index: 0 })).toBe(t.steps);

    const down = moveStep(t.steps, t.a, { parentId: null, index: 2 });
    expect(ids(down)).toEqual([`0:${t.b}`, `0:${t.a}`, `0:${t.group}`, `1:${t.c}`]);

    const reordered = moveStep(t.steps, t.group, { parentId: null, index: 1 });
    const indented = indentStep(reordered, t.b);
    expect(ids(indented)).toEqual([`0:${t.a}`, `0:${t.group}`, `1:${t.c}`, `1:${t.b}`]);
    expect(ids(outdentStep(indented, t.c))).toEqual([`0:${t.a}`, `0:${t.group}`, `1:${t.b}`, `0:${t.c}`]);
    // The input trees are untouched.
    expect(ids(t.steps)).toEqual([`0:${t.a}`, `0:${t.b}`, `0:${t.group}`, `1:${t.c}`]);
  });

  test("duplicates with new ids, wraps in and unwraps groups, hides collapsed children", () => {
    const t = tree();
    const dup = duplicateStep(t.steps, t.group);
    const rows = flattenSteps(dup.steps);
    expect(rows.length).toBe(6);
    expect(rows[4].step.id).toBe(dup.newId);
    expect(rows[5].step.id === t.c).toBe(false);

    const wrapped = wrapInGroup(t.steps, t.b, "Wrapper");
    expect(ids(wrapped.steps)).toEqual([`0:${t.a}`, `0:${wrapped.groupId}`, `1:${t.b}`, `0:${t.group}`, `1:${t.c}`]);
    expect(ids(unwrapGroup(wrapped.steps, wrapped.groupId!))).toEqual(ids(t.steps));
    expect(flattenSteps(t.steps, new Set([t.group])).length).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Collection runs
// ---------------------------------------------------------------------------

function outlineLabel(depth: number, step: ScenarioStep): string {
  if (step.kind === "group") return `${depth}:${step.name}`;
  if (step.kind === "request") return `${depth}:${step.ref?.requestId}`;
  return `${depth}:${step.kind}`;
}

describe("collection run plans", () => {
  const shop = collectionOf(
    [request("health", "Health")],
    [
      {
        id: "fAuth",
        name: "Auth",
        folders: [{ id: "fTok", name: "Tokens", folders: [], requests: [request("refresh", "Refresh")] }],
        requests: [request("login", "Login")],
      },
    ],
  );

  test("follows the sidebar order unless reordered, and leaves out unchecked requests", () => {
    const config = createCollectionRunConfig({ collectionId: "col1", folderId: null });
    expect(orderedRunEntries(shop, config).map((e) => e.entry.item.id)).toEqual(["refresh", "login", "health"]);
    const custom = { ...config, order: ["health", "refresh"], excluded: ["login"] };
    const plan = buildCollectionRunPlan(shop, custom);
    expect(plan.steps.map((s) => s.ref?.requestId)).toEqual(["health", "refresh"]);
    expect(plan.folderPaths).toEqual([[], ["Auth", "Tokens"]]);
    const folderOnly = createCollectionRunConfig({ collectionId: "col1", folderId: "fTok" });
    expect(buildCollectionRunPlan(shop, folderOnly).steps.map((s) => s.ref?.requestId)).toEqual(["refresh"]);
  });

  test("save as scenario mirrors folders as groups, split where the order leaves a folder", () => {
    const config = createCollectionRunConfig({ collectionId: "col1", folderId: null });
    const scenario = scenarioFromCollectionRun(shop, config, "Smoke");
    const outline = flattenSteps(scenario.steps).map(
      (r) => outlineLabel(r.depth, r.step),
    );
    expect(outline).toEqual(["0:Auth", "1:Tokens", "2:refresh", "1:login", "0:health"]);

    const mixed = scenarioFromCollectionRun(shop, { ...config, order: ["refresh", "health", "login"] }, "Mixed");
    const mixedOutline = flattenSteps(mixed.steps).map(
      (r) => outlineLabel(r.depth, r.step),
    );
    expect(mixedOutline).toEqual(["0:Auth", "1:Tokens", "2:refresh", "0:health", "0:Auth", "1:login"]);
  });
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

describe("runner", () => {
  test("a request whose large body was left out of memory is sent with the body read back", async () => {
    const big = "x".repeat(70_000);
    const item = request("big", "Big", {
      method: "POST",
      body: { mode: "raw", rawLanguage: "text", raw: "", urlencoded: [], formdata: [], rawOmitted: { length: big.length, requestId: "big" } },
    });
    const shop = collectionOf([item]);
    const sent: string[] = [];
    const net = router({
      "POST /big": (_c, _n, init) => {
        sent.push(String(init?.body ?? ""));
        return json(200, { ok: true });
      },
    });
    const read: string[] = [];
    const deps = makeDeps([shop], net.impl, {
      completeDraft: async (draft) => {
        read.push(draft.body.rawOmitted!.requestId);
        return withRawBody(draft, big);
      },
    });
    const rec = recordResults();
    const report = await runTests(collectionRun(shop, {}, { onEvent: rec.onEvent }), deps);
    expect(report.status).toBe("passed");
    expect(read).toEqual(["big"]);
    expect(sent).toEqual([big]);
    // The collection keeps the light draft.
    expect(shop.requests[0].draft.body.raw).toBe("");

    // Without a way to read it, the step fails instead of sending an empty body.
    const sentBefore = sent.length;
    const noRead = recordResults();
    await runTests(collectionRun(shop, {}, { onEvent: noRead.onEvent }), makeDeps([shop], net.impl));
    expect(noRead.results[0].outcome).toBe("error");
    expect(noRead.results[0].errorMessage).toContain("not loaded");
    expect(sent.length).toBe(sentBefore);
  });

  test("data-driven iterations carry variables between steps and persist them once at the end", async () => {
    const shop = collectionOf(
      [
        request("orders", "Orders", {
          url: "https://api.test/orders?user={{user}}",
          headers: [createKeyValueRow("Authorization", "Bearer {{token}}")],
          assertions: [statusIs200()],
        }),
      ],
      [
        {
          id: "fAuth",
          name: "Auth",
          folders: [],
          requests: [
            request("login", "Login", {
              method: "POST",
              url: "https://api.test/login?user={{user}}",
              scripts: {
                preRequest: "",
                postResponse:
                  'pm.environment.set("token", pm.response.json().token); pm.test("data row", () => pm.expect(pm.iterationData.get("user")).to.be.a("string"));',
              },
            }),
          ],
        },
      ],
    );
    const net = router({
      "POST /login": (_c, n) => json(200, { token: `t-${n}` }),
      "GET /orders": () => json(200, { count: 3 }),
    });
    const deps = makeDeps([shop], net.impl, {
      loadDataFile: async () => ({
        id: "d1",
        name: "users.csv",
        format: "csv",
        content: "user\nalice\nbob\n",
        rowCount: 2,
        sizeBytes: 16,
        createdAt: 0,
      }),
    });
    const rec = recordResults();
    const report = await runTests(
      collectionRun(shop, { iterations: 2, dataFileId: "d1", environmentId: "env1" }, { onEvent: rec.onEvent }),
      deps,
    );

    expect(report.status).toBe("passed");
    expect(report.environmentName).toBe("Dev");
    expect(report.dataFileName).toBe("users.csv");
    expect(report.totals.iterations).toBe(2);
    expect(report.totals.steps).toBe(4);
    expect(report.totals.testsPassed).toBe(4);
    expect(names(rec.results)).toEqual(["Login", "Orders", "Login", "Orders"]);
    expect(rec.results[0].path).toEqual(["Auth", "Login"]);
    const orders = net.calls.filter((c) => c.url.includes("/orders"));
    expect(orders.map((c) => c.url)).toEqual([
      "https://api.test/orders?user=alice",
      "https://api.test/orders?user=bob",
    ]);
    expect(orders.map((c) => c.headers.authorization)).toEqual(["Bearer t-1", "Bearer t-2"]);
    // Written back once: the environment's last token.
    expect(deps.commits.length).toBe(1);
    const commit = deps.commits[0] as { bundle: { environment: { set: Record<string, string> } }; target: unknown };
    expect(commit.bundle.environment.set).toEqual({ token: "t-2" });
    expect(commit.target).toEqual({ collectionId: null, environmentId: "env1" });
    expect(deps.disposed()).toBe(1);
  });

  test("failure policies: continue, stop the iteration, stop the run", async () => {
    const shop = collectionOf([
      request("a", "A", { assertions: [statusIs200()] }),
      request("b", "B", { assertions: [statusIs200()] }),
      request("c", "C", { assertions: [statusIs200()] }),
    ]);
    const routes = {
      "GET /a": () => json(200, {}),
      "GET /b": () => json(500, {}),
      "GET /c": () => json(200, {}),
    };
    const run = async (onFailure: ScenarioSettings["onFailure"]) => {
      const rec = recordResults();
      const report = await runTests(
        collectionRun(shop, { iterations: 2, onFailure }, { onEvent: rec.onEvent }),
        makeDeps([shop], router(routes).impl),
      );
      return { report, order: names(rec.results).join("") };
    };
    const cont = await run("continue");
    expect(cont.order).toBe("ABCABC");
    expect(cont.report.status).toBe("failed");
    expect(cont.report.totals.failed).toBe(2);
    const iter = await run("stopIteration");
    expect(iter.order).toBe("ABAB");
    expect(iter.report.totals.iterations).toBe(2);
    const stop = await run("stopRun");
    expect(stop.order).toBe("AB");
    expect(stop.report.status).toBe("failed");
    expect(stop.report.stopReason).toBe('Stopped after "B" failed.');
  });

  test("retries a failing step, and a network error is an error", async () => {
    const shop = collectionOf([request("flaky", "Flaky"), request("down", "Down")]);
    const net = router({
      "GET /flaky": (_c, n) => json(n === 1 ? 503 : 200, {}),
      "GET /down": () => {
        throw new TypeError("connection refused");
      },
    });
    const steps = [
      createRequestStep(
        { collectionId: "col1", requestId: "flaky" },
        { retry: { count: 2, delayMs: 0 }, assertions: [statusIs200()] },
      ),
      createRequestStep({ collectionId: "col1", requestId: "down" }),
    ];
    const rec = recordResults();
    const report = await runTests(
      {
        source: { kind: "scenario", id: "s1", name: "Retry" },
        mode: "scenario",
        steps,
        settings: createDefaultScenarioSettings(),
        trigger: "manual",
        onEvent: rec.onEvent,
      },
      makeDeps([shop], net.impl),
    );
    expect(rec.results[0].outcome).toBe("passed");
    expect(rec.results[0].attempts).toBe(2);
    expect(rec.results[1].outcome).toBe("error");
    expect(rec.results[1].errorMessage).toContain("connection refused");
    expect(rec.results[1].detail?.request?.url).toBe("https://api.test/down");
    expect(report.status).toBe("failed");
    expect(report.totals.errors).toBe(1);
  });

  test("setNextRequest jumps in collection runs, null ends the iteration; scenarios warn instead", async () => {
    const post = (code: string) => ({ scripts: { preRequest: "", postResponse: code } });
    const shop = collectionOf([
      request("one", "One", post('pm.execution.setNextRequest("Three");')),
      request("two", "Two"),
      request("three", "Three", post("if (pm.info.iteration === 0) postman.setNextRequest(null);")),
      request("four", "Four", post('pm.execution.setNextRequest("Nope");')),
    ]);
    const net = router({
      "GET /one": () => json(200, {}),
      "GET /two": () => json(200, {}),
      "GET /three": () => json(200, {}),
      "GET /four": () => json(200, {}),
    });
    const rec = recordResults();
    await runTests(collectionRun(shop, { iterations: 2 }, { onEvent: rec.onEvent }), makeDeps([shop], net.impl));
    expect(names(rec.results)).toEqual(["One", "Three", "One", "Three", "Four"]);
    expect(rec.results[4].warnings?.[0]).toContain('setNextRequest("Nope")');

    const scenarioRec = recordResults();
    await runTests(
      {
        source: { kind: "scenario", id: "s1", name: "Plain" },
        mode: "scenario",
        steps: shop.requests.map((r) => createRequestStep({ collectionId: "col1", requestId: r.id })),
        settings: createDefaultScenarioSettings(),
        trigger: "manual",
        onEvent: scenarioRec.onEvent,
      },
      makeDeps([shop], net.impl),
    );
    expect(names(scenarioRec.results)).toEqual(["One", "Two", "Three", "Four"]);
    expect(scenarioRec.results[0].warnings?.[0]).toContain("only works in collection runs");
    expect(scenarioRec.results[2].warnings).toBe(undefined);
  });

  test("case variables stay with their step; deleted references error; failed steps keep masked details", async () => {
    const shop = collectionOf([
      request("echo", "Echo", {
        url: "https://api.test/echo?v={{caseVar}}&token=abc",
        headers: [createKeyValueRow("Authorization", "Bearer secret-token")],
        assertions: [statusIs200()],
      }),
    ]);
    const net = router({
      "GET /echo": (call) =>
        json(call.url.includes("v=one") ? 200 : 400, { access_token: "leaked", ok: true }),
    });
    const steps = [
      createRequestStep(
        { collectionId: "col1", requestId: "echo" },
        { name: "With case", caseVariables: [createKeyValueRow("caseVar", "one")] },
      ),
      createRequestStep({ collectionId: "col1", requestId: "echo" }, { name: "Without" }),
      createRequestStep({ collectionId: "col1", requestId: "gone" }),
    ];
    const rec = recordResults();
    await runTests(
      {
        source: { kind: "scenario", id: "s1", name: "Cases" },
        mode: "scenario",
        steps,
        settings: createDefaultScenarioSettings(),
        trigger: "manual",
        onEvent: rec.onEvent,
      },
      makeDeps([shop], net.impl),
    );
    expect(net.calls[0].url).toContain("v=one");
    expect(net.calls[1].url.includes("v=one")).toBe(false);
    expect(rec.results[0].outcome).toBe("passed");
    expect(rec.results[0].detail).toBe(undefined);
    expect(rec.results[0].url).toBe("https://api.test/echo?v=one&token=••••••");

    const failed = rec.results[1];
    expect(failed.outcome).toBe("failed");
    const auth = failed.detail?.request?.headers.find((h) => h.name.toLowerCase() === "authorization");
    expect(auth?.value).toBe("Bearer ••••••");
    expect(failed.detail?.response?.status).toBe(400);
    expect(failed.detail?.response?.body).toContain('"access_token":"••••••"');

    expect(rec.results[2].outcome).toBe("error");
    expect(rec.results[2].errorMessage).toBe("The referenced request was deleted.");
  });

  test("cancelling stops the run and drops the session", async () => {
    const shop = collectionOf([request("slow", "Slow"), request("next", "Next")]);
    const controller = new AbortController();
    const net = router({
      "GET /slow": (_c, _n, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("The operation was aborted.");
            err.name = "AbortError";
            reject(err);
          });
        }),
    });
    const deps = makeDeps([shop], net.impl);
    const rec = recordResults();
    const pending = runTests(
      collectionRun(shop, { iterations: 3 }, { signal: controller.signal, onEvent: rec.onEvent }),
      deps,
    );
    await waitFor(() => net.calls.length > 0);
    controller.abort();
    const report = await pending;
    expect(report.status).toBe("cancelled");
    expect(names(rec.results)).toEqual(["Slow"]);
    expect(rec.results[0].outcome).toBe("skipped");
    expect(deps.disposed()).toBe(1);
    expect(deps.commits.length).toBe(1);
  });

  test("writes step results in batches and stops at the maximum run time", async () => {
    const shop = collectionOf([request("a", "A"), request("b", "B")]);
    const net = router({ "GET /a": () => json(200, {}), "GET /b": () => json(200, {}) });
    const batches: number[] = [];
    const saved: RunReport[] = [];
    const repository = {
      saveRunReport: async (r: RunReport) => {
        saved.push(r);
      },
      appendRunSteps: async (_id: string, steps: StepResult[]) => {
        batches.push(steps.length);
      },
    };
    const report = await runTests(
      collectionRun(shop, { iterations: 3 }),
      makeDeps([shop], net.impl, { repository, stepBatchSize: 4, stepFlushIntervalMs: 10_000 }),
    );
    expect(report.totals.steps).toBe(6);
    expect(batches).toEqual([4, 2]);
    expect(saved.map((r) => r.status)).toEqual(["running", "passed"]);

    let clock = 1_000_000;
    const timed = await runTests(
      collectionRun(shop, { iterations: 50, maxDurationMs: 1000 }),
      makeDeps([shop], net.impl, {
        now: () => {
          clock += 100;
          return clock;
        },
      }),
    );
    expect(timed.status).toBe("error");
    expect(timed.stopReason).toContain("maximum run time");
    expect(timed.totals.steps < 100).toBe(true);
  });

  test("variable changes merge in order", () => {
    const merged = mergeScopeMutations(
      { set: { a: "1", b: "1" }, unset: ["c"], cleared: false },
      { set: { c: "2" }, unset: ["a"], cleared: false },
    );
    expect(merged).toEqual({ set: { b: "1", c: "2" }, unset: ["c", "a"], cleared: false });
    expect(
      mergeScopeMutations({ set: { a: "1" }, unset: [], cleared: false }, { set: { z: "9" }, unset: [], cleared: true }),
    ).toEqual({ set: { z: "9" }, unset: [], cleared: true });
  });

  test("masks secrets in headers and URLs", () => {
    expect(
      redactHeaders([
        { name: "Cookie", value: "sid=abc; theme=dark" },
        { name: "Set-Cookie", value: "sid=abc; Path=/; HttpOnly" },
        { name: "X-Custom-Key", value: "k" },
        { name: "Accept", value: "*/*" },
      ], { headers: new Set(["x-custom-key"]), queryParams: new Set() }),
    ).toEqual([
      { name: "Cookie", value: "sid=••••••; theme=••••••" },
      { name: "Set-Cookie", value: "sid=••••••; Path=/; HttpOnly" },
      { name: "X-Custom-Key", value: "••••••" },
      { name: "Accept", value: "*/*" },
    ]);
    expect(redactUrl("https://user:pw@api.test/x?a=1&X-Amz-Signature=abc#top")).toBe(
      "https://user:••••••@api.test/x?a=1&X-Amz-Signature=••••••#top",
    );
  });
});

// ---------------------------------------------------------------------------
// Repositories
// ---------------------------------------------------------------------------

function sampleReport(id: string, startedAt: number): RunReport {
  return {
    id,
    sourceKind: "scenario",
    sourceId: "s1",
    sourceName: "Smoke",
    trigger: "manual",
    environmentName: null,
    dataFileName: null,
    status: "failed",
    startedAt,
    finishedAt: startedAt + 10,
    iterationCount: 1,
    totals: {
      iterations: 1, steps: 2, passed: 1, failed: 1, errors: 0, skipped: 0,
      tests: 2, testsPassed: 1, testsFailed: 1, testsSkipped: 0,
      responses: 2, responseTimeTotalMs: 20, bytesReceived: 10,
    },
    settings: createDefaultScenarioSettings(),
  };
}

function sampleStep(seq: number, outcome: StepResult["outcome"]): StepResult {
  return {
    seq,
    iteration: 0,
    stepId: `step${seq}`,
    path: [`Step ${seq}`],
    name: `Step ${seq}`,
    method: "GET",
    url: "https://api.test/x",
    status: outcome === "passed" ? 200 : 500,
    elapsedMs: 10,
    sizeBytes: 5,
    outcome,
    attempts: 1,
    tests: [{ id: "t", name: "ok", passed: outcome === "passed", durationMs: 0, source: { scope: "request", name: "x", phase: "assertion" } }],
    scriptErrors: [],
    startedAt: seq,
    ...(outcome === "failed"
      ? { detail: { request: null, response: { status: 500, statusText: "", headers: [], body: "x".repeat(5000) }, console: [] } }
      : {}),
  };
}

describe("testing repositories", () => {
  test("the StoreAdapter backend keeps scenarios, data files and capped reports", async () => {
    const adapter = createMemoryStoreAdapter({}, { supportTextFiles: true });
    const repo = createLegacyTestingRepository(adapter);
    const now = Date.now();
    const scenario = { id: "s1", name: "Smoke", steps: [], settings: createDefaultScenarioSettings(), createdAt: now, updatedAt: now };
    await repo.upsertScenario(scenario, 0);
    await repo.upsertScenario({ ...scenario, id: "s2", name: "Second" }, 0);
    expect((await repo.listScenarios()).map((s) => s.id)).toEqual(["s2", "s1"]);
    await repo.deleteScenario("s2");
    expect((await createLegacyTestingRepository(adapter).listScenarios()).map((s) => s.name)).toEqual(["Smoke"]);

    await repo.upsertDataFile({ id: "d1", name: "u.csv", format: "csv", content: "a\n1", rowCount: 1, sizeBytes: 3, createdAt: 1 });
    expect(await repo.listDataFiles()).toEqual([{ id: "d1", name: "u.csv", format: "csv", rowCount: 1, sizeBytes: 3, createdAt: 1 }]);
    expect((await repo.getDataFile("d1"))?.content).toBe("a\n1");

    await repo.saveRunReport(sampleReport("r1", 100));
    await repo.saveRunReport(sampleReport("r2", 200));
    await repo.appendRunSteps("r2", [sampleStep(1, "passed"), sampleStep(2, "failed")]);
    expect((await repo.listRunReports()).map((r) => r.id)).toEqual(["r2", "r1"]);
    const failedOnly = await repo.listRunSteps("r2", { onlyFailed: true });
    expect(failedOnly.map((s) => s.seq)).toEqual([2]);
    expect(failedOnly[0].detail).toBe(undefined);
    const detail = await repo.getRunStepDetail("r2", 2);
    expect(detail?.response?.body.length).toBe(2048);
    expect(detail?.response?.bodyOmitted).toBe(5000 - 2048);

    const exported = await repo.exportRunReport("r2", "junit", "smoke.xml");
    expect(exported?.path.endsWith("smoke.xml")).toBe(true);
    const xml = Array.from(adapter.files.values())[0] ?? "";
    expect(xml).toContain('<testsuite name="Smoke · iteration 1" tests="2" failures="1"');

    expect(await repo.pruneRunReports(1)).toBe(1);
    expect((await repo.listRunReports()).map((r) => r.id)).toEqual(["r2"]);
    expect(await repo.listRunSteps("r1")).toEqual([]);
  });

  test("the SQLite backend pages steps and exports reports from the database", async () => {
    const dir = `/tmp/rustman-testing-${createId("t")}`;
    const repo = createSqliteTestingRepository({ dbPath: `:memory:testing-${createId("db")}`, exportsDir: `${dir}/exports` });
    await repo.saveRunReport(sampleReport("r1", 100));
    await repo.appendRunSteps("r1", [sampleStep(1, "passed"), sampleStep(2, "failed"), sampleStep(3, "passed")]);
    expect((await repo.listRunSteps("r1", { offset: 1, limit: 1 })).map((s) => s.seq)).toEqual([2]);
    expect((await repo.getRunStepDetail("r1", 2))?.response?.status).toBe(500);
    expect((await repo.getRunReport("r1"))?.sourceName).toBe("Smoke");

    // The app may not read /tmp; the Rust tests check the file's content.
    const html = await repo.exportRunReport("r1", "html", "Smoke Report.html");
    expect(html?.path).toBe(`${dir}/exports/Smoke Report.html`);
    expect((html?.sizeBytes ?? 0) > 5000).toBe(true);

    await repo.upsertDataFile({ id: "d1", name: "u.json", format: "json", content: "[]", rowCount: 0, sizeBytes: 2, createdAt: 5 });
    expect((await repo.listDataFiles())[0].name).toBe("u.json");
    await repo.clearRunReports();
    expect(await repo.listRunReports()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

describe("testing store", () => {
  test("runs a collection with its own session, keeps the report and writes variables back", async () => {
    const ws = createWorkspaceStore(createMemoryStoreAdapter(), { skipHydration: true, saveDebounceMs: 5 });
    const col = ws.createCollection("API");
    ws.addRequestToCollection(
      col.id,
      null,
      createBlankRequestDraft({
        name: "Ping",
        url: "https://api.test/ping",
        scripts: { preRequest: "", postResponse: 'pm.collectionVariables.set("seen", "yes");' },
        assertions: [statusIs200()],
      }),
    );
    const net = router({ "GET /ping": () => json(200, { pong: true }) });
    const sessions: boolean[] = [];
    const testing = createTestingStore({
      repository: createLegacyTestingRepository(createMemoryStoreAdapter()),
      workspace: ws,
      storeAdapter: createMemoryStoreAdapter(),
      openRunSession: async (copy) => {
        sessions.push(copy);
        return { fetchImpl: net.impl, dispose: async () => undefined };
      },
      skipHydration: true,
    });

    const target = { collectionId: col.id, folderId: null };
    testing.updateRunnerConfig(target, (c) => ({ ...c, settings: { ...c.settings, iterations: 2, cookieMode: "workspace" } }));
    const started = testing.runCollection(target);
    expect(started === null).toBe(false);
    expect(ws.mainView()).toEqual({ kind: "report", runId: started!.runId });
    expect(testing.runCollection(target)).toBe(null);

    const report = await started!.done;
    expect(report.status).toBe("passed");
    expect(report.totals.steps).toBe(2);
    expect(sessions).toEqual([true]);
    await waitFor(() => testing.liveRun(started!.runId)?.report.status === "passed");
    expect(testing.liveRun(started!.runId)?.results.length).toBe(2);
    expect(testing.recentReports()[0].id).toBe(started!.runId);
    expect((await testing.loadSteps(started!.runId)).length).toBe(2);
    expect(ws.collections().find((c) => c.id === col.id)?.variables?.find((v) => v.key === "seen")?.value).toBe("yes");

    const scenario = testing.saveRunnerAsScenario(target, "Ping scenario");
    expect(scenario?.steps.length).toBe(1);
    expect(testing.scenarios().map((s) => s.name)).toEqual(["Ping scenario"]);
    await testing.flush();
  });
});

// ---------------------------------------------------------------------------
// Workflow blocks
// ---------------------------------------------------------------------------

function scenarioRun(steps: ScenarioStep[], extra?: Partial<RunInput>, settings?: Partial<ScenarioSettings>): RunInput {
  return {
    source: { kind: "scenario", id: "main", name: "Main" },
    mode: "scenario",
    steps,
    settings: createDefaultScenarioSettings(settings),
    trigger: "manual",
    ...extra,
  };
}

function ref(requestId: string, overrides?: Partial<RequestStep>): RequestStep {
  return createRequestStep({ collectionId: "col1", requestId }, overrides);
}

describe("workflow blocks", () => {
  test("if/else picks a branch by rules or by a JS expression", async () => {
    const shop = collectionOf([
      request("who", "Who", {
        extractors: [{ id: "x1", enabled: true, source: "jsonpath", expression: "$.role", varName: "role", scope: "local" }],
      }),
      request("admin", "Admin"),
      request("guest", "Guest"),
    ]);
    const net = router({
      "GET /who": () => json(200, { role: "admin" }),
      "GET /admin": () => json(200, {}),
      "GET /guest": () => json(200, {}),
    });
    const byRules: IfStep = {
      ...createIfStep(),
      condition: createConditionSpec({ rules: [createConditionRule({ left: "{{role}}", op: "eq", right: "admin" })] }),
      then: [ref("admin")],
      else: [ref("guest")],
    };
    const byExpression: IfStep = {
      ...createIfStep(),
      condition: createConditionSpec({ mode: "expression", expression: 'pm.variables.get("role") === "guest"' }),
      then: [ref("admin")],
      else: [ref("guest")],
    };
    const rec = recordResults();
    const report = await runTests(scenarioRun([ref("who"), byRules, byExpression], { onEvent: rec.onEvent }), makeDeps([shop], net.impl));
    expect(names(rec.results)).toEqual(["Who", "Admin", "Guest"]);
    expect(rec.results[1].path[0].startsWith("If {{role}} eq admin")).toBe(true);
    expect(report.status).toBe("passed");

    const broken: IfStep = {
      ...createIfStep(),
      condition: createConditionSpec({ mode: "expression", expression: "notDefined.x" }),
      then: [ref("admin")],
      else: [ref("guest")],
    };
    const rec2 = recordResults();
    await runTests(scenarioRun([broken], { onEvent: rec2.onEvent }), makeDeps([shop], net.impl));
    expect(rec2.results[0].outcome).toBe("error");
    expect(rec2.results[0].errorMessage).toContain("The condition could not be evaluated");
    expect(names(rec2.results.slice(1))).toEqual(["Guest"]);
  });

  test("count, forEach and while loops expose $loop and item variables", async () => {
    const shop = collectionOf([
      request("d", "D", { url: "https://api.test/d?i={{$loop.index}}&n={{$loop.iteration}}/{{$loop.count}}" }),
      request("e", "E", { url: "https://api.test/e?id={{item.id}}&raw={{item}}" }),
      request("list", "List"),
      request("f", "F", { url: "https://api.test/f?n={{row.name}}" }),
    ]);
    const net = router({
      "GET /d": () => json(200, {}),
      "GET /e": () => json(200, {}),
      "GET /list": () => json(200, { items: [{ name: "a" }, { name: "b" }, { name: "c" }] }),
      "GET /f": () => json(200, {}),
    });
    const count: LoopStep = { ...createLoopStep(), count: "3", body: [ref("d")] };
    const setIds: SetVariableStep = {
      ...createSetVariableStep(),
      assignments: [{ id: "a1", key: "ids", value: '[{"id":7},{"id":8}]', scope: "local" }],
    };
    const forEachVar: LoopStep = { ...createLoopStep(), mode: "forEach", source: { kind: "variable", value: "ids" }, body: [ref("e")] };
    const forEachPath: LoopStep = {
      ...createLoopStep(),
      mode: "forEach",
      itemVariable: "row",
      source: { kind: "jsonpath", value: "$.items" },
      breakCondition: createConditionSpec({ rules: [createConditionRule({ left: "{{row.name}}", op: "eq", right: "b" })] }),
      body: [ref("f")],
    };
    const rec = recordResults();
    await runTests(scenarioRun([count, setIds, forEachVar, ref("list"), forEachPath], { onEvent: rec.onEvent }), makeDeps([shop], net.impl));
    const urls = net.calls.map((c) => c.url.replace("https://api.test", ""));
    expect(urls).toEqual([
      "/d?i=0&n=1/3",
      "/d?i=1&n=2/3",
      "/d?i=2&n=3/3",
      '/e?id=7&raw={"id":7}',
      '/e?id=8&raw={"id":8}',
      "/list",
      "/f?n=a",
      "/f?n=b",
    ]);
    expect(rec.results[1].path).toEqual(["Repeat 3×[1]", "D"]);

    // While: a script counts up; the condition is checked before each pass.
    const countUp = createScriptStep('pm.variables.set("n", String(Number(pm.variables.get("n") || 0) + 1));');
    const whileLoop: LoopStep = {
      ...createLoopStep(),
      mode: "while",
      condition: createConditionSpec({ mode: "expression", expression: 'Number(pm.variables.get("n") || 0) < 3' }),
      body: [countUp, ref("d")],
    };
    const runaway: LoopStep = {
      ...createLoopStep(),
      mode: "while",
      maxIterations: 4,
      condition: createConditionSpec({ mode: "expression", expression: "true" }),
      body: [ref("d")],
    };
    const net2 = router({ "GET /d": () => json(200, {}) });
    const rec2 = recordResults();
    await runTests(scenarioRun([whileLoop, runaway], { onEvent: rec2.onEvent }), makeDeps([shop], net2.impl));
    expect(net2.calls.length).toBe(3 + 4);
    const limit = rec2.results.find((r) => r.warnings?.some((w) => w.includes("limit of 4 passes")));
    expect(limit === undefined).toBe(false);
    expect(rec2.results.filter((r) => r.method === "SCRIPT").length).toBe(3);
  });

  test("parallel branches run at once and join their variables in branch order", async () => {
    const shop = collectionOf([request("p1", "P1"), request("p2", "P2"), request("after", "After", { url: "https://api.test/after?v={{a}}{{b}}{{shared}}" })]);
    let inFlight = 0;
    let maxInFlight = 0;
    const slow = async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(20);
      inFlight -= 1;
      return json(200, {});
    };
    const net = router({ "GET /p1": slow, "GET /p2": slow, "GET /after": () => json(200, {}) });
    const set = (key: string, value: string, scope: "local" | "global" = "local"): SetVariableStep => ({
      ...createSetVariableStep(),
      assignments: [{ id: createId("a"), key, value, scope }],
    });
    const parallel: ParallelStep = {
      ...createParallelStep(),
      branches: [
        [ref("p1"), set("a", "1")],
        [ref("p2"), set("a", "2"), set("b", "2"), set("shared", "S", "global")],
      ],
    };
    const deps = makeDeps([shop], net.impl);
    await runTests(scenarioRun([parallel, ref("after")]), deps);
    expect(maxInFlight).toBe(2);
    expect(net.calls[2].url).toBe("https://api.test/after?v=22S");
    const commit = deps.commits[0] as { bundle: { globals: { set: Record<string, string> } } };
    expect(commit.bundle.globals.set).toEqual({ shared: "S" });
  });

  test("delay waits a template's milliseconds; scripts test the last response and write variables", async () => {
    const shop = collectionOf([request("a", "A")]);
    const net = router({ "GET /a": () => json(201, { ok: true }) });
    const waits: number[] = [];
    const script = createScriptStep(
      'pm.test("created", () => pm.expect(pm.response.code).to.equal(201)); pm.environment.set("seen", "yes");',
    );
    const deps = makeDeps([shop], net.impl, {
      sleep: async (ms: number) => {
        waits.push(ms);
      },
    });
    const rec = recordResults();
    const report = await runTests(
      scenarioRun(
        [
          { ...createSetVariableStep(), assignments: [{ id: "w", key: "wait", value: "25", scope: "local" }] },
          createDelayStep("{{wait}}"),
          ref("a"),
          script,
        ],
        { onEvent: rec.onEvent },
      ),
      deps,
    );
    expect(waits).toEqual([25]);
    const scriptResult = rec.results.find((r) => r.method === "SCRIPT");
    expect(scriptResult?.outcome).toBe("passed");
    expect(scriptResult?.tests.map((t) => t.name)).toEqual(["created"]);
    expect(report.totals.testsPassed).toBe(1);
    const commit = deps.commits[0] as { bundle: { environment: { set: Record<string, string> } } };
    expect(commit.bundle.environment.set).toEqual({ seen: "yes" });
  });

  test("sub-scenarios share variables and refuse to run in a circle", async () => {
    const shop = collectionOf([request("f", "F", { url: "https://api.test/f?v={{fromCaller}}" })]);
    const net = router({ "GET /f": () => json(200, {}) });
    const now = Date.now();
    const child: Scenario = {
      id: "child",
      name: "Child",
      steps: [ref("f"), { ...createSetVariableStep(), assignments: [{ id: "b", key: "back", value: "1", scope: "local" }] }],
      settings: createDefaultScenarioSettings(),
      createdAt: now,
      updatedAt: now,
    };
    const loopy: Scenario = { ...child, id: "loopy", name: "Loopy", steps: [createSubScenarioStep("loopy")] };
    const scenarios = new Map([
      [child.id, child],
      [loopy.id, loopy],
    ]);
    const deps = makeDeps([shop], net.impl, { scenario: (id: string) => scenarios.get(id) ?? null });
    const rec = recordResults();
    await runTests(
      scenarioRun(
        [
          { ...createSetVariableStep(), assignments: [{ id: "c", key: "fromCaller", value: "hi", scope: "local" }] },
          createSubScenarioStep("child"),
          { ...createIfStep(), condition: createConditionSpec({ rules: [createConditionRule({ left: "{{back}}", op: "eq", right: "1" })] }), then: [createSubScenarioStep("loopy")] },
        ],
        { onEvent: rec.onEvent },
      ),
      deps,
    );
    expect(net.calls[0].url).toBe("https://api.test/f?v=hi");
    expect(rec.results[0].path).toEqual(['Run "Child"', "↳ Child", "F"].slice(1));
    const circle = rec.results.find((r) => r.outcome === "error");
    expect(circle?.errorMessage).toContain("may not run in a circle");

    expect(findScenarioCycle("loopy", [loopy])).toEqual(["loopy", "loopy"]);
    expect(validateSteps(loopy.steps, [shop], { scenarioId: "loopy", scenarios: [loopy] }).some((p) => p.includes("in a circle"))).toBe(true);
  });

  test("tree edits reach every slot of a block, and undo/redo restores states", () => {
    const inner = ref("x");
    const block: IfStep = { ...createIfStep(), then: [], else: [inner] };
    const parallel: ParallelStep = { ...createParallelStep(), branches: [[], []] };
    let steps: ScenarioStep[] = [block, parallel];
    steps = moveStep(steps, inner.id, { parentId: parallel.id, slot: "branch:1", index: 0 });
    const moved = findStep(steps, inner.id);
    expect(moved?.parentId).toBe(parallel.id);
    expect(moved?.slot).toBe("branch:1");
    expect(flattenSteps(steps).map((r) => `${r.depth}:${r.slot}`)).toEqual(["0:root", "0:root", "1:branch:1"]);
    const wrapped = wrapInBlock(steps, parallel.id, "loop");
    expect(findStep(wrapped.steps, parallel.id)?.slot).toBe("body");
    expect(unwrapGroup(wrapped.steps, wrapped.blockId!).map((s) => s.kind)).toEqual(["if", "parallel"]);

    let clock = 0;
    const history = createEditHistory<string>({ now: () => clock });
    history.record("a", "name");
    clock = 100;
    history.record("ab", "name");
    clock = 5000;
    history.record("abc");
    expect(history.undo("abcd")).toBe("abc");
    expect(history.undo("abc")).toBe("a");
    expect(history.canUndo()).toBe(false);
    expect(history.redo("a")).toBe("abc");
  });
});
