/**
 * Load test configurations, the running test (one at a time) and saved
 * results. While a test runs the store asks the engine for a snapshot once
 * a second (the engine never calls into JS), keeps one point per second
 * (five seconds per point past an hour), refreshes OAuth 2.0 / JWT values
 * and, when it ends, saves the result and frees the engine's memory.
 */

import { batch, computed, signal } from "nsh";
import { LoadTest } from "rustman/native";
import type { AuthRuntime } from "../engine/auth";
import { createId } from "../types/models";
import type { StoreAdapter, WorkspaceStore } from "../types/contracts";
import type { DataFile, Scenario } from "../testing/types";
import type { CompiledLoadTest } from "./compile";
import { compileLoadTest, isPrivateHost } from "./compile";
import type {
  LoadPreferences,
  LoadRunResult,
  LoadRunSummary,
  LoadSnapshot,
  LoadSource,
  LoadTestBridge,
  LoadTestConfig,
  LoadTestRepository,
  SecondBucket,
} from "./types";
import { DEFAULT_LOAD_PREFS, HARD_MAX_RPS, HARD_MAX_VUS, MAX_LOAD_DURATION_SEC, MAX_POINTS } from "./types";

export const LOAD_PREFS_KEY = "loadtest-prefs";
const POLL_MS = 1000;
const REFRESH_MS = 60_000;

export interface LiveLoadRun {
  runId: string;
  testId: string;
  testName: string;
  snapshot: LoadSnapshot | null;
  points: SecondBucket[];
  notes: string[];
  hosts: string[];
  /** Saved as a result (the run ended). */
  savedResultId: string | null;
  error: string | null;
}

export interface LoadTestStoreOptions {
  repository: LoadTestRepository;
  workspace: Pick<
    WorkspaceStore,
    "collections" | "environments" | "globals" | "activeEnvId" | "showToast" | "openMainView" | "mainView" | "showRequestView" | "saveToDataFile"
  > &
    Partial<Pick<WorkspaceStore, "completeDraft">>;
  scenario: (id: string) => Scenario | null;
  dataFile: (id: string) => Promise<DataFile | null>;
  authRuntime?: () => AuthRuntime | undefined;
  bridge?: LoadTestBridge | null;
  prefsAdapter: StoreAdapter;
  pollMs?: number;
  skipHydration?: boolean;
}

export interface StartCheck {
  compiled: CompiledLoadTest;
  /** Hosts that are not this machine or a private network. */
  publicHosts: string[];
  peak: number;
  problems: string[];
}

export interface LoadTestStore {
  ready(): boolean;
  available(): boolean;
  tests(): LoadTestConfig[];
  test(id: string): LoadTestConfig | null;
  runs(): LoadRunSummary[];
  live(): LiveLoadRun | null;
  running(): boolean;
  prefs(): LoadPreferences;
  setPrefs(patch: Partial<LoadPreferences>): void;
  createTest(source?: LoadSource | null, name?: string): LoadTestConfig;
  updateTest(id: string, updater: (t: LoadTestConfig) => LoadTestConfig): void;
  duplicateTest(id: string): LoadTestConfig | null;
  deleteTest(id: string): void;
  /** Compiles and checks a test before it starts (what the confirmation shows). */
  prepare(id: string): Promise<StartCheck>;
  /** Starts a test; hosts outside this Mac and private networks need `authorized`. */
  start(id: string, check?: StartCheck, options?: { authorized?: boolean }): Promise<string | null>;
  stop(graceful: boolean): void;
  loadResult(runId: string): Promise<LoadRunResult | null>;
  deleteResult(runId: string): Promise<void>;
  exportResult(result: LoadRunResult, format: "html" | "json" | "csv"): Promise<string | null>;
  openTest(id: string): void;
  openRun(runId: string): void;
}

function detectBridge(): LoadTestBridge | null {
  try {
    if (typeof LoadTest !== "undefined" && LoadTest && typeof LoadTest.start === "function") {
      return LoadTest as unknown as LoadTestBridge;
    }
  } catch {
    // Not part of this build.
  }
  return null;
}

/** Merges buckets in fives past `MAX_POINTS`, keeping memory and charts bounded. */
export function appendPoints(points: SecondBucket[], buckets: SecondBucket[]): SecondBucket[] {
  let out = [...points, ...buckets];
  if (out.length <= MAX_POINTS) return out;
  const head = out.slice(0, MAX_POINTS / 2);
  const tail = out.slice(MAX_POINTS / 2);
  const merged: SecondBucket[] = [];
  for (let i = 0; i < tail.length; i += 5) {
    const group = tail.slice(i, i + 5);
    const sum = (k: "requests" | "failed" | "bytes" | "checksFailed") => group.reduce((n, b) => n + b[k], 0);
    const max = (k: "p50" | "p95" | "p99" | "max" | "activeVus") => group.reduce((n, b) => Math.max(n, b[k]), 0);
    merged.push({
      second: group[0].second,
      requests: sum("requests") / group.length,
      failed: sum("failed") / group.length,
      bytes: sum("bytes") / group.length,
      checksFailed: sum("checksFailed") / group.length,
      activeVus: max("activeVus"),
      p50: max("p50"),
      p95: max("p95"),
      p99: max("p99"),
      max: max("max"),
    });
  }
  out = [...head, ...merged];
  return out.length > MAX_POINTS ? appendPoints([], out) : out;
}

export function summarizeSnapshot(snap: LoadSnapshot, testId: string, testName: string, points: SecondBucket[]): LoadRunSummary {
  return {
    id: snap.id,
    testId,
    testName,
    startedAt: snap.startedAt,
    finishedAt: snap.finishedAt,
    status: snap.phase,
    requests: snap.requests,
    failed: snap.failed,
    rps: snap.rps,
    p50: snap.latency.p50,
    p95: snap.latency.p95,
    p99: snap.latency.p99,
    peakVus: points.reduce((m, p) => Math.max(m, p.activeVus), snap.activeVus),
    durationSec: snap.elapsedSec,
    thresholdsOk: snap.thresholds.every((t) => t.ok),
  };
}

function csvOf(result: LoadRunResult): string {
  const lines = ["second,requests,failed,bytes,checks_failed,active_vus,p50_ms,p95_ms,p99_ms,max_ms"];
  for (const p of result.points) {
    lines.push([p.second, p.requests, p.failed, p.bytes, p.checksFailed, p.activeVus, p.p50, p.p95, p.p99, p.max].join(","));
  }
  lines.push("", "step,requests,failed,p50_ms,p95_ms,p99_ms,avg_ms,max_ms,checks_failed");
  for (const s of result.snapshot.steps) {
    const name = `"${s.name.replace(/"/g, '""')}"`;
    lines.push([name, s.requests, s.failed, s.latency.p50, s.latency.p95, s.latency.p99, s.latency.avg, s.latency.max, s.checksFailed].join(","));
  }
  return `${lines.join("\n")}\n`;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function svgLine(points: SecondBucket[], pick: (p: SecondBucket) => number, color: string, label: string): string {
  if (points.length === 0) return "";
  const w = 900;
  const h = 160;
  const max = Math.max(1, ...points.map(pick));
  const step = points.length > 1 ? w / (points.length - 1) : w;
  const path = points.map((p, i) => `${i === 0 ? "M" : "L"}${(i * step).toFixed(1)},${(h - (pick(p) / max) * (h - 10)).toFixed(1)}`).join(" ");
  return `<figure><figcaption>${escapeHtml(label)} (max ${max.toFixed(1)})</figcaption><svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}"><path d="${path}" fill="none" stroke="${color}" stroke-width="1.5"/></svg></figure>`;
}

function htmlOf(result: LoadRunResult): string {
  const s = result.snapshot;
  const sum = result.summary;
  const rows = s.steps
    .map((st) => `<tr><td>${escapeHtml(st.name)}</td><td>${st.requests}</td><td>${st.failed}</td><td>${st.latency.p50}</td><td>${st.latency.p95}</td><td>${st.latency.p99}</td><td>${st.latency.max}</td><td>${st.checksFailed}</td></tr>`)
    .join("");
  const thresholds = s.thresholds
    .map((t) => `<li class="${t.ok ? "ok" : "bad"}">${escapeHtml(`${t.metric}${t.stepId ? ` (${t.stepId})` : ""} ${t.op} ${t.limit}: ${t.value ?? "–"}`)} ${t.ok ? "✓" : "✗"}</li>`)
    .join("");
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(sum.testName)} · Rustman load test</title>
<style>body{font:13px -apple-system,Segoe UI,sans-serif;margin:24px;color:#1f2328}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:4px 8px;text-align:left}.cards{display:flex;gap:12px;flex-wrap:wrap}.card{border:1px solid #ddd;border-radius:8px;padding:8px 12px}.card b{display:block;font-size:18px}.ok{color:#1a7f37}.bad{color:#cf222e}figure{margin:16px 0}</style></head><body>
<h1>${escapeHtml(sum.testName)} <small>${escapeHtml(sum.status)}</small></h1>
<p>${new Date(sum.startedAt).toISOString()} · ${sum.durationSec.toFixed(1)} s · hosts: ${escapeHtml(result.hosts.join(", "))}${s.stopReason ? ` · ${escapeHtml(s.stopReason)}` : ""}</p>
<div class="cards"><div class="card"><b>${s.requests}</b>requests</div><div class="card"><b>${s.rps}</b>req/s</div><div class="card"><b>${s.requests ? ((s.failed / s.requests) * 100).toFixed(2) : "0"}%</b>failed</div><div class="card"><b>${s.latency.p50} ms</b>p50</div><div class="card"><b>${s.latency.p95} ms</b>p95</div><div class="card"><b>${s.latency.p99} ms</b>p99</div><div class="card"><b>${sum.peakVus}</b>peak VUs</div><div class="card"><b>${s.droppedIterations}</b>dropped</div></div>
${svgLine(result.points, (p) => p.requests, "#0969da", "Requests per second")}
${svgLine(result.points, (p) => p.p95, "#bc4c00", "p95 latency (ms)")}
${svgLine(result.points, (p) => p.activeVus, "#8250df", "Active VUs")}
<h2>Thresholds</h2><ul>${thresholds || "<li>None</li>"}</ul>
<h2>Steps</h2><table><thead><tr><th>Step</th><th>Requests</th><th>Failed</th><th>p50</th><th>p95</th><th>p99</th><th>max</th><th>Checks failed</th></tr></thead><tbody>${rows}</tbody></table>
<h2>Status codes</h2><p>${s.statusCodes.map(([c, n]) => `${c}: ${n}`).join(" · ") || "–"}</p>
<h2>Errors</h2><p>${s.errors.map(([k, n]) => `${escapeHtml(k)}: ${n}`).join(" · ") || "None"}</p>
</body></html>
`;
}

export function createLoadTestStore(options: LoadTestStoreOptions): LoadTestStore {
  const repo = options.repository;
  const ws = options.workspace;
  const bridge = options.bridge !== undefined ? options.bridge : detectBridge();
  const pollMs = options.pollMs ?? POLL_MS;

  const ready = signal(Boolean(options.skipHydration));
  const tests = signal<LoadTestConfig[]>([]);
  const runs = signal<LoadRunSummary[]>([]);
  const live = signal<LiveLoadRun | null>(null);
  const prefs = signal<LoadPreferences>({ ...DEFAULT_LOAD_PREFS });
  const byId = computed(() => new Map(tests().map((t) => [t.id, t])));
  let pollTimer: number | undefined;
  let refreshTimer: number | undefined;
  let polling = false;

  function persist(test: LoadTestConfig): void {
    const index = Math.max(0, tests().findIndex((t) => t.id === test.id));
    void repo.upsertTest(test, index).catch((err: unknown) => {
      ws.showToast(`Failed to save the load test: ${err instanceof Error ? err.message : String(err)}`, "error");
    });
  }

  async function refreshRuns(): Promise<void> {
    try {
      runs.set(await repo.listRuns(null, 100));
    } catch {
      // Keep the list.
    }
  }

  function stopTimers(): void {
    if (pollTimer !== undefined) clearInterval(pollTimer);
    if (refreshTimer !== undefined) clearInterval(refreshTimer);
    pollTimer = undefined;
    refreshTimer = undefined;
  }

  async function finish(current: LiveLoadRun, snap: LoadSnapshot): Promise<void> {
    stopTimers();
    const summary = summarizeSnapshot(snap, current.testId, current.testName, current.points);
    const result: LoadRunResult = {
      summary,
      snapshot: { ...snap, buckets: [] },
      points: current.points,
      notes: current.notes,
      hosts: current.hosts,
    };
    try {
      await repo.saveResult(result);
    } catch (err) {
      ws.showToast(`The load test result was not saved: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
    try {
      await bridge?.forget(current.runId);
    } catch {
      // Freed with the app.
    }
    live.set({ ...current, snapshot: snap, savedResultId: summary.id });
    await refreshRuns();
    ws.showToast(
      `${current.testName}: ${snap.phase === "aborted" ? "stopped by a threshold" : "finished"} · ${snap.requests} requests, ${snap.rps} req/s, p95 ${snap.latency.p95} ms`,
      snap.phase === "aborted" || !summary.thresholdsOk ? "error" : "success",
    );
  }

  async function poll(): Promise<void> {
    const current = live();
    if (!current || !bridge || polling || current.savedResultId) return;
    polling = true;
    try {
      const since = current.snapshot?.nextBucket ?? 0;
      const raw = await bridge.snapshot(current.runId, since);
      const snap = JSON.parse(raw) as LoadSnapshot | null;
      if (!snap) return;
      const points = appendPoints(current.points, snap.buckets);
      const next = { ...current, snapshot: snap, points };
      live.set(next);
      if (snap.phase === "finished" || snap.phase === "aborted") await finish(next, snap);
    } catch (err) {
      live.set({ ...current, error: err instanceof Error ? err.message : String(err) });
    } finally {
      polling = false;
    }
  }

  const store: LoadTestStore = {
    ready,
    available: () => bridge !== null,
    tests,
    test: (id) => byId().get(id) ?? null,
    runs,
    live,
    running: () => {
      const l = live();
      return Boolean(l && !l.savedResultId && !l.error);
    },
    prefs,

    setPrefs(patch) {
      const next = {
        maxVus: Math.max(1, Math.min(HARD_MAX_VUS, Math.floor(patch.maxVus ?? prefs().maxVus))),
        maxRps: Math.max(1, Math.min(HARD_MAX_RPS, Math.floor(patch.maxRps ?? prefs().maxRps))),
      };
      prefs.set(next);
      void options.prefsAdapter.writeJson(LOAD_PREFS_KEY, next).catch(() => undefined);
    },

    createTest(source = null, name) {
      const now = Date.now();
      const test: LoadTestConfig = {
        id: createId("load"),
        name: name?.trim() || "New load test",
        source,
        environmentId: ws.activeEnvId(),
        model: "vus",
        stages: [
          { durationSec: 10, target: 10 },
          { durationSec: 40, target: 10 },
          { durationSec: 10, target: 0 },
        ],
        preAllocatedVus: 10,
        maxVus: 100,
        maxIterations: null,
        gracefulStopSec: 10,
        thinkTimeMs: 0,
        http: { timeoutMs: 30_000, keepAlive: true, followRedirects: true, perVuCookies: false },
        dataFileId: null,
        dataMode: "sequential",
        thresholds: [
          { id: createId("thr"), metric: "p95", stepId: null, op: "<", value: 500, abortOnFail: false },
          { id: createId("thr"), metric: "errorRate", stepId: null, op: "<", value: 1, abortOnFail: false },
        ],
        createdAt: now,
        updatedAt: now,
      };
      tests.update((list) => [...list, test]);
      persist(test);
      return test;
    },

    updateTest(id, updater) {
      let saved: LoadTestConfig | null = null;
      tests.update((list) =>
        list.map((t) => {
          if (t.id !== id) return t;
          saved = { ...updater(t), id: t.id, updatedAt: Date.now() };
          return saved;
        }),
      );
      if (saved) persist(saved);
    },

    duplicateTest(id) {
      const source = byId().get(id);
      if (!source) return null;
      const copy: LoadTestConfig = {
        ...JSON.parse(JSON.stringify(source)),
        id: createId("load"),
        name: `${source.name} copy`,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      tests.update((list) => [...list, copy]);
      persist(copy);
      return copy;
    },

    deleteTest(id) {
      if (live()?.testId === id && store.running()) {
        ws.showToast("Stop the load test before deleting it.", "info");
        return;
      }
      tests.update((list) => list.filter((t) => t.id !== id));
      void repo.deleteTest(id).then(refreshRuns).catch(() => undefined);
      const view = ws.mainView();
      if (view.kind === "loadtest" && view.testId === id) ws.showRequestView();
    },

    async prepare(id) {
      const test = byId().get(id);
      if (!test) throw new Error("The load test was deleted.");
      const compiled = await compileLoadTest(test, {
        collections: ws.collections(),
        ...(ws.completeDraft ? { completeDraft: ws.completeDraft } : {}),
        environments: ws.environments(),
        globals: ws.globals(),
        scenario: options.scenario,
        dataFile: options.dataFile,
        authRuntime: options.authRuntime?.(),
      });
      const problems: string[] = [];
      const peak = test.stages.reduce((m, s) => Math.max(m, s.target), 0);
      const duration = test.stages.reduce((n, s) => n + s.durationSec, 0);
      if (test.model === "vus" && peak > prefs().maxVus) {
        problems.push(`${peak} VUs is over the limit of ${prefs().maxVus} (Settings → Load tests).`);
      }
      if (test.model === "arrival") {
        if (peak > prefs().maxRps) problems.push(`${peak} iterations/s is over the limit of ${prefs().maxRps} (Settings → Load tests).`);
        if (test.maxVus > prefs().maxVus) problems.push(`${test.maxVus} VUs is over the limit of ${prefs().maxVus} (Settings → Load tests).`);
      }
      if (duration > MAX_LOAD_DURATION_SEC) problems.push("A load test runs at most 2 hours.");
      if (duration <= 0) problems.push("Add a stage with a duration.");
      const publicHosts = compiled.hosts.filter((h) => !isPrivateHost(h));
      return { compiled, publicHosts, peak, problems };
    },

    async start(id, check, options) {
      if (!bridge) {
        ws.showToast("Load tests need Rustman's native module.", "error");
        return null;
      }
      if (store.running()) {
        ws.showToast("A load test is already running.", "info");
        return null;
      }
      const test = byId().get(id);
      if (!test) return null;
      let prepared: StartCheck;
      try {
        prepared = check ?? (await store.prepare(id));
      } catch (err) {
        ws.showToast(err instanceof Error ? err.message : String(err), "error");
        return null;
      }
      if (prepared.problems.length > 0) {
        ws.showToast(prepared.problems[0], "error");
        return null;
      }
      if (prepared.publicHosts.length > 0 && !options?.authorized) {
        ws.showToast(`Confirm that you may load test ${prepared.publicHosts.join(", ")} first.`, "error");
        return null;
      }
      let runId: string;
      try {
        runId = await bridge.start(JSON.stringify(prepared.compiled.plan));
      } catch (err) {
        ws.showToast(`The load test did not start: ${err instanceof Error ? err.message : String(err)}`, "error");
        return null;
      }
      batch(() => {
        live.set({
          runId,
          testId: test.id,
          testName: test.name,
          snapshot: null,
          points: [],
          notes: prepared.compiled.notes,
          hosts: prepared.compiled.hosts,
          savedResultId: null,
          error: null,
        });
      });
      stopTimers();
      pollTimer = setInterval(() => void poll(), pollMs);
      if (prepared.compiled.refreshers.length > 0) {
        refreshTimer = setInterval(() => {
          for (const r of prepared.compiled.refreshers) {
            void r
              .refresh()
              .then((value) => bridge.setVariable(runId, r.variable, value))
              .catch(() => undefined);
          }
        }, REFRESH_MS);
      }
      store.openRun(runId);
      void poll();
      return runId;
    },

    stop(graceful) {
      const current = live();
      if (!current || !bridge || current.savedResultId) return;
      void bridge.stop(current.runId, graceful);
      void poll();
    },

    async loadResult(runId) {
      const current = live();
      if (current && current.runId === runId && current.snapshot) {
        return {
          summary: summarizeSnapshot(current.snapshot, current.testId, current.testName, current.points),
          snapshot: current.snapshot,
          points: current.points,
          notes: current.notes,
          hosts: current.hosts,
        };
      }
      return repo.getResult(runId);
    },

    async deleteResult(runId) {
      await repo.deleteResult(runId);
      if (live()?.runId === runId && live()?.savedResultId) live.set(null);
      await refreshRuns();
      const view = ws.mainView();
      if (view.kind === "loadrun" && view.runId === runId) ws.showRequestView();
    },

    async exportResult(result, format) {
      const slug = result.summary.testName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "load-test";
      const stamp = new Date(result.summary.startedAt).toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const name = `${slug}-${stamp}.${format}`;
      const content = format === "json" ? JSON.stringify(result, null, 2) : format === "csv" ? csvOf(result) : htmlOf(result);
      return ws.saveToDataFile(name, content);
    },

    openTest(id) {
      ws.openMainView({ kind: "loadtest", testId: id });
    },

    openRun(runId) {
      ws.openMainView({ kind: "loadrun", runId });
    },
  };

  if (!options.skipHydration) {
    void (async () => {
      try {
        const [list, saved] = await Promise.all([
          repo.listTests(),
          options.prefsAdapter.readJson<Partial<LoadPreferences>>(LOAD_PREFS_KEY).catch(() => null),
        ]);
        batch(() => {
          tests.update((current) => [...list, ...current.filter((c) => !list.some((l) => l.id === c.id))]);
          if (saved) {
            prefs.set({
              maxVus: Math.max(1, Math.min(HARD_MAX_VUS, saved.maxVus ?? DEFAULT_LOAD_PREFS.maxVus)),
              maxRps: Math.max(1, Math.min(HARD_MAX_RPS, saved.maxRps ?? DEFAULT_LOAD_PREFS.maxRps)),
            });
          }
        });
        await refreshRuns();
      } catch {
        // Start empty.
      } finally {
        ready.set(true);
      }
    })();
  }

  return store;
}
