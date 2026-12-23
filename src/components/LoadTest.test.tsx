import { expect, open, test } from "nsh/test";

const APP_ENTRY = "../../App.tsx";

function snapshot(id: string, phase: string, second: number, p95: number) {
  return {
    id,
    phase,
    model: "vus",
    startedAt: 1_766_390_400_000,
    finishedAt: phase === "running" ? null : 1_766_390_403_000,
    elapsedSec: second + 1,
    durationSec: 3,
    activeVus: 10,
    startedVus: 10,
    maxVus: 10,
    iterations: 100 * (second + 1),
    droppedIterations: 0,
    requests: 300 * (second + 1),
    failed: 0,
    bytes: 30000,
    rps: 300,
    checksPassed: 0,
    checksFailed: 0,
    latency: { count: 300, avg: 30, min: 5, p50: 25, p90: 50, p95, p99: 90, max: 120 },
    statusCodes: [["200", 300 * (second + 1)]],
    errors: [],
    errorExamples: [],
    steps: [],
    buckets: [{ second, requests: 300, failed: 0, bytes: 10000, checksFailed: 0, activeVus: 10, p50: 25, p95, p99: 90, max: 120 }],
    nextBucket: second + 1,
    thresholds: [{ id: "t", metric: "p95", stepId: null, op: "<", limit: 500, value: p95, ok: true }],
    stopReason: null,
  };
}

test("Load test a folder from its menu: check, confirm the hosts, watch the run, read the result", async () => {
  const polls = new Map<string, number>();
  const started: string[] = [];
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1440,
    height: 900,
    modules: {
      "rustman/native": {
        "LoadTest.start": (plan: string) => {
          started.push(plan);
          return `run-${started.length}`;
        },
        "LoadTest.snapshot": (runId: string) => {
          const n = (polls.get(runId) ?? 0) + 1;
          polls.set(runId, n);
          const p95 = runId === "run-1" ? 61 : 80;
          return JSON.stringify(snapshot(runId, n >= 3 ? "finished" : "running", Math.min(n, 3) - 1, p95));
        },
        "LoadTest.stop": () => true,
        "LoadTest.setVariable": () => true,
        "LoadTest.forget": () => true,
      },
    },
  });

  await app.press("id:col-menu-0");
  await app.press("id:col-action-loadtest");
  expect(app.shows("id:loadtest-editor")).toBe(true);
  expect(app.texts()).toContain("peak 10 VUs · 60 s");

  await app.press("id:loadtest-check");
  await app.waitUntil(() => app.texts().some((t) => t.includes(" requests · hosts ")));
  expect(app.texts().some((t) => t.includes("Pre-request and post-response scripts do not run in load tests"))).toBe(true);

  await app.press("id:loadtest-start");
  await app.waitUntil(() => app.shows("id:loadtest-confirm"));
  expect(app.texts().some((t) => t.startsWith("Send up to 10 virtual users for 60 s to: jsonplaceholder.typicode.com"))).toBe(true);
  // Public hosts need the confirmation first.
  expect(app.enabled("id:loadtest-confirm-start")).toBe(false);
  await app.press("id:loadtest-authorized");
  expect(app.enabled("id:loadtest-confirm-start")).toBe(true);
  await app.press("id:loadtest-confirm-start");

  await app.waitUntil(() => app.shows("id:loadrun-view"));
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("finished · ")), { timeout: 8000 });
  expect(started.length).toBe(1);
  const plan = JSON.parse(started[0]);
  expect(plan.model).toBe("vus");
  expect(plan.steps.length > 3).toBe(true);
  expect(app.texts()).toContain("900");
  expect(app.texts()).toContain("61 ms");
  await app.press("id:loadrun-tab-checks");
  expect(app.texts()).toContain("✓ p95 < 500: 61");

  // The result is kept and listed.
  await app.press("id:sidebar-tab-testing");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("Passed · 300 req/s · p95 61 ms")));

  // A second run, compared with the first.
  await app.press("id:loadrun-open-test");
  await app.press("id:loadtest-start");
  await app.waitUntil(() => app.shows("id:loadtest-confirm"));
  expect(app.enabled("id:loadtest-confirm-start")).toBe(false);
  await app.press("id:loadtest-authorized");
  await app.press("id:loadtest-confirm-start");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("finished · ")) && app.texts().includes("80 ms"), { timeout: 8000 });
  // Compare opens once the finished run is saved, a moment after it shows as finished.
  await app.waitUntil(() => app.enabled("id:loadrun-tab-compare"));
  await app.press("id:loadrun-tab-compare");
  await app.press("id:loadrun-compare");
  await app.press("id:loadrun-compare-opt-run-1");
  await app.waitUntil(() => app.shows("id:loadrun-comparison"));
  expect(app.texts().some((t) => t.includes("p95: 80 ms vs 61 ms (+31.1%)"))).toBe(true);
  expect(app.shows("id:loadrun-ghost-legend")).toBe(true);

  // The editor lists the runs.
  await app.press("id:loadrun-open-test");
  await app.press("id:loadtest-tab-results");
  expect(app.texts()).toContain("Results · 2");
  await app.press("id:loadtest-run-open-1");
  await app.waitUntil(() => app.texts().includes("61 ms"));

  // Settings hold the limits.
  await app.press("id:topbar-settings-btn");
  expect(app.shows("id:settings-load-limits")).toBe(true);
  expect(app.value("id:settings-load-max-vus")).toBe("2000");
});
