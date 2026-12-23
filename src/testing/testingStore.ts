/**
 * Scenarios, data files, collection runner setups, live runs and reports.
 *
 * Runs execute through `runTests` with the workspace's collections and
 * variables, a transport with the run's own cookie jar, and the repository
 * for reports. Live runs keep their newest step results (without details)
 * in memory and refresh the UI a few times a second, not on every step.
 */

import { batch, computed, signal } from "nsh";
import type { AuthRuntime } from "../engine/auth";
import type { ChecksEvaluator } from "../engine/checks";
import { createStoreAdapter } from "../storage/adapter";
import { formatTimestampSlug } from "../storage/sqliteRepo";
import type { StoreAdapter, WorkspaceStore } from "../types/contracts";
import type { ConsoleEntry } from "../types/models";
import { createId } from "../types/models";
import type { CollectionRunConfig, CollectionRunTarget } from "./collectionRun";
import {
  buildCollectionRunPlan,
  createCollectionRunConfig,
  runSourceForTarget,
  runTargetKey,
  scenarioFromCollectionRun,
} from "./collectionRun";
import type { ParsedDataFile } from "./dataFile";
import { detectDataFormat, parseDataFile, utf8ByteLength } from "./dataFile";
import type { RunSession } from "./runner";
import { runTests } from "./runner";
import { cloneStepWithNewIds, createRequestStep } from "./scenarioOps";
import type {
  CookieMode,
  DataFile,
  DataFileInfo,
  ReportExportFormat,
  RequestStepRef,
  RunEvent,
  RunReport,
  RunSource,
  RunTotals,
  RunTrigger,
  Scenario,
  ScenarioSettings,
  ScenarioStep,
  StepQuery,
  StepResult,
  StepResultDetail,
  TestingRepository,
} from "./types";
import {
  DEFAULT_REPORT_LIMIT,
  MAX_DATA_FILE_BYTES,
  MAX_LIVE_RESULTS,
  MAX_RUN_CONSOLE_ENTRIES,
  REPORT_LIMIT_OPTIONS,
  createDefaultScenarioSettings,
  createEmptyTotals,
} from "./types";

export const TESTING_PREFS_KEY = "testing-prefs";
const RECENT_REPORTS = 50;
const LIVE_REFRESH_MS = 150;
const SCENARIO_SAVE_DEBOUNCE_MS = 300;
const RECENT_DETAILS = 100;
/** Finished runs whose results stay in memory (older ones are read back from storage). */
const FINISHED_RUNS_IN_MEMORY = 5;

export interface LiveRun {
  runId: string;
  sourceKey: string;
  report: RunReport;
  /** Newest step results, oldest first (at most `MAX_LIVE_RESULTS`). */
  results: StepResult[];
  /** Step results the run recorded in all. */
  resultCount: number;
  current: { iteration: number; stepId: string; path: string[] } | null;
  console: ConsoleEntry[];
}

export interface StartedRun {
  runId: string;
  done: Promise<RunReport>;
}

/** What a schedule runs (the scheduler's view of a schedule). */
export interface ScheduledRunRequest {
  scheduleId: string;
  scheduleName: string;
  target: { kind: "scenario" | "collection" | "folder"; id: string; collectionId?: string };
  environmentId: string | null;
}

export interface TestingStoreOptions {
  repository: TestingRepository;
  workspace: WorkspaceStore;
  /** The run's transport and cookie jar (default: NSH's fetch). */
  openRunSession?: (copyWorkspaceCookies: boolean) => Promise<RunSession>;
  authRuntime?: (interactive: boolean) => AuthRuntime | undefined;
  checks?: ChecksEvaluator | null;
  storeAdapter?: StoreAdapter;
  skipHydration?: boolean;
  scriptTimeoutMs?: number;
  stepBatchSize?: number;
  stepFlushIntervalMs?: number;
}

export interface TestingStore {
  ready(): boolean;
  scenarios(): Scenario[];
  scenario(scenarioId: string): Scenario | null;
  dataFiles(): DataFileInfo[];
  recentReports(): RunReport[];
  liveRuns(): LiveRun[];
  liveRun(runId: string): LiveRun | null;
  reportLimit(): number;
  setReportLimit(limit: number): void;

  createScenario(name: string, steps?: ScenarioStep[], settings?: Partial<ScenarioSettings>): Scenario;
  updateScenario(scenarioId: string, updater: (scenario: Scenario) => Scenario): void;
  renameScenario(scenarioId: string, name: string): void;
  duplicateScenario(scenarioId: string): Scenario | null;
  deleteScenario(scenarioId: string): void;
  addRequestToScenario(scenarioId: string, ref: RequestStepRef): void;

  /** Parses and stores a data file; rejects with a readable message when it does not parse. */
  importDataFile(name: string, content: string): Promise<DataFileInfo>;
  deleteDataFile(fileId: string): Promise<void>;
  previewDataFile(fileId: string): Promise<(ParsedDataFile & { rowCount: number }) | null>;

  runnerConfig(target: CollectionRunTarget): CollectionRunConfig;
  updateRunnerConfig(
    target: CollectionRunTarget,
    updater: (config: CollectionRunConfig) => CollectionRunConfig,
  ): void;
  saveRunnerAsScenario(target: CollectionRunTarget, name: string): Scenario | null;

  runCollection(target: CollectionRunTarget): StartedRun | null;
  runScenario(scenarioId: string): StartedRun | null;
  /**
   * Starts a schedule's run without opening its report: the schedule's
   * environment, no variable writes back, an empty cookie jar, details of
   * failed steps only. `null` with why when it cannot start.
   */
  runForSchedule(request: ScheduledRunRequest): StartedRun | { error: string; status: "skipped" | "error" };
  /** Saves a report for a scheduled run that did not happen (missed, skipped). */
  recordScheduleEvent(
    request: ScheduledRunRequest,
    status: "missed" | "skipped" | "error",
    reason: string,
    at?: number,
  ): Promise<RunReport>;
  cancelRun(runId: string): void;
  /** The live run of a collection (`collection:<id>`), folder or scenario (`scenario:<id>`). */
  activeRunFor(sourceKey: string): string | null;

  loadReport(runId: string): Promise<RunReport | null>;
  loadSteps(runId: string, query?: StepQuery): Promise<StepResult[]>;
  loadStepDetail(runId: string, seq: number): Promise<StepResultDetail | null>;
  deleteReport(runId: string): Promise<void>;
  clearReports(): Promise<void>;
  /** Writes the report file; returns its path, or `null` when there is nowhere to write. */
  exportReport(runId: string, format: ReportExportFormat): Promise<string | null>;

  openRunner(target: CollectionRunTarget): void;
  openScenario(scenarioId: string): void;
  openReport(runId: string): void;
  /** Writes pending scenario edits now. */
  flush(): Promise<void>;
}

interface LiveRunState {
  runId: string;
  sourceKey: string;
  controller: AbortController;
  report: RunReport;
  results: StepResult[];
  resultCount: number;
  current: LiveRun["current"];
  console: ConsoleEntry[];
  details: Map<number, StepResultDetail>;
}

function sourceKeyOf(source: RunSource): string {
  return `${source.kind}:${source.id}`;
}

function slug(text: string): string {
  return (
    text
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "run"
  );
}

const EXPORT_EXTENSIONS: Record<ReportExportFormat, string> = {
  html: "html",
  junit: "xml",
  json: "json",
};

function clampReportLimit(limit: number): number {
  const options = REPORT_LIMIT_OPTIONS as readonly number[];
  if (options.includes(limit)) return limit;
  return DEFAULT_REPORT_LIMIT;
}

export function createTestingStore(options: TestingStoreOptions): TestingStore {
  const repo = options.repository;
  const ws = options.workspace;
  const prefsAdapter = options.storeAdapter ?? createStoreAdapter();

  const ready = signal(Boolean(options.skipHydration));
  const scenarios = signal<Scenario[]>([]);
  const dataFiles = signal<DataFileInfo[]>([]);
  const recentReports = signal<RunReport[]>([]);
  const liveRuns = signal<LiveRun[]>([]);
  const reportLimit = signal(DEFAULT_REPORT_LIMIT);
  const runnerConfigs = signal<Record<string, CollectionRunConfig>>({});

  const live = new Map<string, LiveRunState>();
  const runBySource = new Map<string, string>();
  const scenarioSaveTimers = new Map<string, number>();
  const pendingWrites = new Set<Promise<void>>();
  let liveTimer: number | undefined;
  let userChangedLimit = false;

  const scenarioById = computed(() => new Map(scenarios().map((s) => [s.id, s])));

  function track(promise: Promise<unknown>, failure: string): Promise<void> {
    const wrapped = promise.then(
      () => undefined,
      (err: unknown) => {
        ws.showToast(`${failure}: ${err instanceof Error ? err.message : String(err)}`, "error");
      },
    );
    pendingWrites.add(wrapped);
    void wrapped.finally(() => pendingWrites.delete(wrapped));
    return wrapped;
  }

  function writeScenarioNow(scenarioId: string): void {
    const timer = scenarioSaveTimers.get(scenarioId);
    if (timer !== undefined) clearTimeout(timer);
    scenarioSaveTimers.delete(scenarioId);
    const list = scenarios();
    const index = list.findIndex((s) => s.id === scenarioId);
    if (index < 0) return;
    void track(repo.upsertScenario(list[index], index), "Failed to save the scenario");
  }

  function scheduleScenarioSave(scenarioId: string): void {
    const timer = scenarioSaveTimers.get(scenarioId);
    if (timer !== undefined) clearTimeout(timer);
    scenarioSaveTimers.set(
      scenarioId,
      setTimeout(() => writeScenarioNow(scenarioId), SCENARIO_SAVE_DEBOUNCE_MS),
    );
  }

  function snapshotLive(state: LiveRunState): LiveRun {
    return {
      runId: state.runId,
      sourceKey: state.sourceKey,
      report: { ...state.report, totals: { ...state.report.totals } },
      results: state.results.slice(),
      resultCount: state.resultCount,
      current: state.current,
      console: state.console.slice(),
    };
  }

  function publishLive(): void {
    if (liveTimer !== undefined) {
      clearTimeout(liveTimer);
      liveTimer = undefined;
    }
    liveRuns.set(Array.from(live.values()).map(snapshotLive));
  }

  function scheduleLivePublish(): void {
    if (liveTimer !== undefined) return;
    liveTimer = setTimeout(() => {
      liveTimer = undefined;
      publishLive();
    }, LIVE_REFRESH_MS);
  }

  function upsertRecent(report: RunReport): void {
    recentReports.update((list) => {
      const next = [report, ...list.filter((r) => r.id !== report.id)];
      next.sort((a, b) => b.startedAt - a.startedAt);
      return next.slice(0, RECENT_REPORTS);
    });
  }

  async function refreshRecent(): Promise<void> {
    try {
      const list = await repo.listRunReports({ limit: RECENT_REPORTS });
      const running = Array.from(live.values()).map((s) => s.report);
      const merged = [...running, ...list.filter((r) => !live.has(r.id))];
      merged.sort((a, b) => b.startedAt - a.startedAt);
      recentReports.set(merged.slice(0, RECENT_REPORTS));
    } catch {
      // Keep the list as it is.
    }
  }

  function handleEvent(state: LiveRunState, event: RunEvent): void {
    switch (event.type) {
      case "runStarted":
        state.report = event.report;
        upsertRecent(event.report);
        break;
      case "iterationStarted":
        break;
      case "stepStarted":
        state.current = { iteration: event.iteration, stepId: event.stepId, path: event.path };
        break;
      case "stepFinished": {
        const { detail, ...rest } = event.result;
        if (detail) {
          state.details.set(rest.seq, detail);
          if (state.details.size > RECENT_DETAILS) {
            const oldest = state.details.keys().next().value;
            if (oldest !== undefined) state.details.delete(oldest);
          }
        }
        state.results.push(rest);
        if (state.results.length > MAX_LIVE_RESULTS) {
          state.results.splice(0, state.results.length - MAX_LIVE_RESULTS);
        }
        state.resultCount += 1;
        state.report = { ...state.report, totals: event.totals as RunTotals };
        break;
      }
      case "runFinished":
        state.report = event.report;
        state.current = null;
        break;
    }
    scheduleLivePublish();
  }

  function startRun(args: {
    source: RunSource;
    mode: "collection" | "scenario";
    steps: ScenarioStep[];
    folderPaths?: string[][];
    settings: ScenarioSettings;
    trigger?: RunTrigger;
    scheduleId?: string;
  }): StartedRun | null {
    const trigger = args.trigger ?? "manual";
    const key = sourceKeyOf(args.source);
    const existing = runBySource.get(key);
    if (existing) {
      if (trigger === "manual") {
        ws.showToast(`"${args.source.name}" is already running.`, "info");
        openReport(existing);
      }
      return null;
    }
    const runId = createId("run");
    const controller = new AbortController();
    const state: LiveRunState = {
      runId,
      sourceKey: key,
      controller,
      report: {
        id: runId,
        sourceKind: args.source.kind,
        sourceId: args.source.id,
        sourceName: args.source.name,
        trigger,
        scheduleId: args.scheduleId ?? null,
        environmentName: null,
        dataFileName: null,
        status: "running",
        startedAt: Date.now(),
        finishedAt: null,
        iterationCount: args.settings.iterations,
        totals: {
          iterations: 0,
          steps: 0,
          passed: 0,
          failed: 0,
          errors: 0,
          skipped: 0,
          tests: 0,
          testsPassed: 0,
          testsFailed: 0,
          testsSkipped: 0,
          responses: 0,
          responseTimeTotalMs: 0,
          bytesReceived: 0,
        },
        settings: args.settings,
      },
      results: [],
      resultCount: 0,
      current: null,
      console: [],
      details: new Map(),
    };
    live.set(runId, state);
    runBySource.set(key, runId);
    publishLive();
    if (trigger === "manual") openReport(runId);

    const done = (async (): Promise<RunReport> => {
      let report: RunReport;
      try {
        report = await runTests(
          {
            runId,
            source: args.source,
            mode: args.mode,
            steps: args.steps,
            folderPaths: args.folderPaths,
            settings: args.settings,
            trigger,
            ...(args.scheduleId ? { scheduleId: args.scheduleId } : {}),
            signal: controller.signal,
            onEvent: (event) => handleEvent(state, event),
            onConsoleEntry: (entry) => {
              state.console.push(entry);
              if (state.console.length > MAX_RUN_CONSOLE_ENTRIES) {
                state.console.splice(0, state.console.length - MAX_RUN_CONSOLE_ENTRIES);
              }
              scheduleLivePublish();
            },
            onConsoleClear: () => {
              state.console = [];
              scheduleLivePublish();
            },
          },
          {
            collections: () => ws.collections(),
            completeDraft: (draft) => ws.completeDraft(draft),
            environments: () => ws.environments(),
            activeEnvironmentId: () => ws.activeEnvId(),
            globals: () => ws.globals(),
            openSession: (cookieMode: CookieMode) =>
              options.openRunSession
                ? options.openRunSession(cookieMode === "workspace")
                : Promise.resolve({ dispose: async () => undefined }),
            ...(options.authRuntime ? { authRuntime: options.authRuntime } : {}),
            ...(options.checks !== undefined ? { checks: options.checks } : {}),
            loadDataFile: (fileId) => repo.getDataFile(fileId),
            scenario: (id) => scenarioById().get(id) ?? null,
            commitVariables: (bundle, target) => ws.commitVariableMutations(bundle, target),
            repository: repo,
            ...(options.scriptTimeoutMs !== undefined ? { scriptTimeoutMs: options.scriptTimeoutMs } : {}),
            ...(options.stepBatchSize !== undefined ? { stepBatchSize: options.stepBatchSize } : {}),
            ...(options.stepFlushIntervalMs !== undefined
              ? { stepFlushIntervalMs: options.stepFlushIntervalMs }
              : {}),
          },
        );
      } catch (err) {
        report = {
          ...state.report,
          status: "error",
          finishedAt: Date.now(),
          stopReason: `The run stopped unexpectedly: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      batch(() => {
        state.report = report;
        state.current = null;
        runBySource.delete(key);
        upsertRecent(report);
        const finished = Array.from(live.values()).filter((s) => s.report.status !== "running");
        for (const old of finished.slice(0, Math.max(0, finished.length - FINISHED_RUNS_IN_MEMORY))) {
          live.delete(old.runId);
        }
        publishLive();
      });
      if (trigger === "manual") {
        const summary =
          report.status === "passed"
            ? `"${report.sourceName}" passed (${report.totals.passed} steps)`
            : report.status === "cancelled"
              ? `"${report.sourceName}" was cancelled`
              : `"${report.sourceName}" ${report.status}: ${report.totals.failed} failed, ${report.totals.errors} errors`;
        ws.showToast(summary, report.status === "passed" ? "success" : report.status === "cancelled" ? "info" : "error");
      }
      try {
        const pruned = await repo.pruneRunReports(reportLimit());
        if (pruned > 0) await refreshRecent();
      } catch {
        // Old reports stay until the next run prunes them.
      }
      return report;
    })();
    return { runId, done };
  }

  function openReport(runId: string): void {
    ws.openMainView({ kind: "report", runId });
  }

  const store: TestingStore = {
    ready,
    scenarios,
    scenario: (id) => scenarioById().get(id) ?? null,
    dataFiles,
    recentReports,
    liveRuns,
    liveRun: (runId) => liveRuns().find((r) => r.runId === runId) ?? null,
    reportLimit,

    setReportLimit(limit: number): void {
      userChangedLimit = true;
      const next = clampReportLimit(limit);
      reportLimit.set(next);
      void prefsAdapter.writeJson(TESTING_PREFS_KEY, { reportLimit: next }).catch(() => undefined);
      void repo
        .pruneRunReports(next)
        .then((pruned) => (pruned > 0 ? refreshRecent() : undefined))
        .catch(() => undefined);
    },

    createScenario(name, steps = [], settings) {
      const now = Date.now();
      const scenario: Scenario = {
        id: createId("scn"),
        name: name.trim() || "New Scenario",
        steps,
        settings: createDefaultScenarioSettings(settings),
        createdAt: now,
        updatedAt: now,
      };
      scenarios.update((list) => [...list, scenario]);
      writeScenarioNow(scenario.id);
      return scenario;
    },

    updateScenario(scenarioId, updater) {
      let changed = false;
      scenarios.update((list) =>
        list.map((s) => {
          if (s.id !== scenarioId) return s;
          const next = updater(s);
          if (next === s) return s;
          changed = true;
          return { ...next, id: s.id, updatedAt: Date.now() };
        }),
      );
      if (changed) scheduleScenarioSave(scenarioId);
    },

    renameScenario(scenarioId, name) {
      const trimmed = name.trim();
      if (!trimmed) return;
      store.updateScenario(scenarioId, (s) => ({ ...s, name: trimmed }));
      writeScenarioNow(scenarioId);
    },

    duplicateScenario(scenarioId) {
      const source = scenarioById().get(scenarioId);
      if (!source) return null;
      return store.createScenario(
        `${source.name} copy`,
        source.steps.map(cloneStepWithNewIds),
        { ...source.settings },
      );
    },

    deleteScenario(scenarioId) {
      const timer = scenarioSaveTimers.get(scenarioId);
      if (timer !== undefined) clearTimeout(timer);
      scenarioSaveTimers.delete(scenarioId);
      scenarios.update((list) => list.filter((s) => s.id !== scenarioId));
      void track(repo.deleteScenario(scenarioId), "Failed to delete the scenario");
      const view = ws.mainView();
      if (view.kind === "scenario" && view.scenarioId === scenarioId) ws.showRequestView();
    },

    addRequestToScenario(scenarioId, ref) {
      store.updateScenario(scenarioId, (s) => ({
        ...s,
        steps: [...s.steps, createRequestStep(ref)],
      }));
      writeScenarioNow(scenarioId);
    },

    async importDataFile(name, content) {
      const format = detectDataFormat(name, content);
      const sizeBytes = utf8ByteLength(content);
      if (sizeBytes > MAX_DATA_FILE_BYTES) {
        throw new Error(
          `Data files can be at most ${Math.round(MAX_DATA_FILE_BYTES / (1024 * 1024))} MB.`,
        );
      }
      const parsed = parseDataFile(format, content);
      const file: DataFile = {
        id: createId("data"),
        name: name.trim() || `data.${format}`,
        format,
        content,
        rowCount: parsed.rows.length,
        sizeBytes,
        createdAt: Date.now(),
      };
      await repo.upsertDataFile(file);
      const { content: _content, ...info } = file;
      dataFiles.update((list) => [info, ...list.filter((f) => f.id !== info.id)]);
      return info;
    },

    async deleteDataFile(fileId) {
      await repo.deleteDataFile(fileId);
      dataFiles.update((list) => list.filter((f) => f.id !== fileId));
    },

    async previewDataFile(fileId) {
      const file = await repo.getDataFile(fileId);
      if (!file) return null;
      const parsed = parseDataFile(file.format, file.content);
      return { columns: parsed.columns, rows: parsed.rows.slice(0, 5), rowCount: parsed.rows.length };
    },

    runnerConfig(target) {
      return runnerConfigs()[runTargetKey(target)] ?? createCollectionRunConfig(target);
    },

    updateRunnerConfig(target, updater) {
      const key = runTargetKey(target);
      runnerConfigs.update((map) => ({
        ...map,
        [key]: updater(map[key] ?? createCollectionRunConfig(target)),
      }));
    },

    saveRunnerAsScenario(target, name) {
      const collection = ws.collections().find((c) => c.id === target.collectionId);
      if (!collection) return null;
      const built = scenarioFromCollectionRun(collection, store.runnerConfig(target), name);
      scenarios.update((list) => [...list, built]);
      writeScenarioNow(built.id);
      return built;
    },

    runCollection(target) {
      const collections = ws.collections();
      const source = runSourceForTarget(collections, target);
      const collection = collections.find((c) => c.id === target.collectionId);
      if (!source || !collection) {
        ws.showToast("The collection or folder no longer exists.", "error");
        return null;
      }
      const config = store.runnerConfig(target);
      const plan = buildCollectionRunPlan(collection, config);
      if (plan.steps.length === 0) {
        ws.showToast("Pick at least one HTTP request to run.", "info");
        return null;
      }
      return startRun({
        source,
        mode: "collection",
        steps: plan.steps,
        folderPaths: plan.folderPaths,
        settings: { ...config.settings },
      });
    },

    runScenario(scenarioId) {
      const scenario = scenarioById().get(scenarioId);
      if (!scenario) {
        ws.showToast("The scenario was deleted.", "error");
        return null;
      }
      writeScenarioNow(scenarioId);
      return startRun({
        source: { kind: "scenario", id: scenario.id, name: scenario.name },
        mode: "scenario",
        steps: scenario.steps,
        settings: { ...scenario.settings },
      });
    },

    runForSchedule(request) {
      const scheduled = {
        environmentId: request.environmentId,
        persistVariables: false,
        saveDetails: "failed" as const,
        cookieMode: "isolated" as const,
      };
      if (request.target.kind === "scenario") {
        const scenario = scenarioById().get(request.target.id);
        if (!scenario) return { error: "The scheduled scenario was deleted.", status: "error" };
        const started = startRun({
          source: { kind: "scenario", id: scenario.id, name: scenario.name },
          mode: "scenario",
          steps: scenario.steps,
          settings: { ...scenario.settings, ...scheduled },
          trigger: "schedule",
          scheduleId: request.scheduleId,
        });
        return started ?? { error: "The previous run of it was still going.", status: "skipped" };
      }
      const target: CollectionRunTarget = {
        collectionId: request.target.kind === "collection" ? request.target.id : (request.target.collectionId ?? ""),
        folderId: request.target.kind === "folder" ? request.target.id : null,
      };
      const collections = ws.collections();
      const source = runSourceForTarget(collections, target);
      const collection = collections.find((c) => c.id === target.collectionId);
      if (!source || !collection) return { error: "The scheduled collection or folder was deleted.", status: "error" };
      const config = store.runnerConfig(target);
      const plan = buildCollectionRunPlan(collection, config);
      if (plan.steps.length === 0) return { error: "The scheduled collection has no HTTP requests.", status: "error" };
      const started = startRun({
        source,
        mode: "collection",
        steps: plan.steps,
        folderPaths: plan.folderPaths,
        settings: { ...config.settings, ...scheduled },
        trigger: "schedule",
        scheduleId: request.scheduleId,
      });
      return started ?? { error: "The previous run of it was still going.", status: "skipped" };
    },

    async recordScheduleEvent(request, status, reason, at) {
      const now = at ?? Date.now();
      const sourceName =
        request.target.kind === "scenario"
          ? (scenarioById().get(request.target.id)?.name ?? request.scheduleName)
          : (runSourceForTarget(ws.collections(), {
              collectionId: request.target.kind === "collection" ? request.target.id : (request.target.collectionId ?? ""),
              folderId: request.target.kind === "folder" ? request.target.id : null,
            })?.name ?? request.scheduleName);
      const report: RunReport = {
        id: createId("run"),
        sourceKind: request.target.kind,
        sourceId: request.target.id,
        sourceName,
        ...(request.target.collectionId ? { collectionId: request.target.collectionId } : {}),
        trigger: "schedule",
        scheduleId: request.scheduleId,
        environmentName: null,
        dataFileName: null,
        status,
        startedAt: now,
        finishedAt: now,
        iterationCount: 0,
        totals: createEmptyTotals(),
        stopReason: reason,
        settings: createDefaultScenarioSettings(),
      };
      try {
        await repo.saveRunReport(report);
      } catch {
        // The schedule keeps its last status even when the report is not saved.
      }
      upsertRecent(report);
      return report;
    },

    cancelRun(runId) {
      live.get(runId)?.controller.abort();
    },

    activeRunFor(sourceKey) {
      return runBySource.get(sourceKey) ?? null;
    },

    async loadReport(runId) {
      const state = live.get(runId);
      if (state) return { ...state.report, totals: { ...state.report.totals } };
      return repo.getRunReport(runId);
    },

    loadSteps(runId, query) {
      return repo.listRunSteps(runId, query);
    },

    async loadStepDetail(runId, seq) {
      const pending = live.get(runId)?.details.get(seq);
      if (pending) return pending;
      return repo.getRunStepDetail(runId, seq);
    },

    async deleteReport(runId) {
      const state = live.get(runId);
      if (state && runBySource.get(state.sourceKey) === runId) {
        ws.showToast("Stop the run before deleting its report.", "info");
        return;
      }
      await repo.deleteRunReport(runId);
      live.delete(runId);
      batch(() => {
        recentReports.update((list) => list.filter((r) => r.id !== runId));
        publishLive();
        const view = ws.mainView();
        if (view.kind === "report" && view.runId === runId) ws.showRequestView();
      });
    },

    async clearReports() {
      if (runBySource.size > 0) {
        ws.showToast("Wait for running tests to finish before clearing reports.", "info");
        return;
      }
      await repo.clearRunReports();
      live.clear();
      batch(() => {
        recentReports.set([]);
        publishLive();
        if (ws.mainView().kind === "report") ws.showRequestView();
      });
    },

    async exportReport(runId, format) {
      const report = await store.loadReport(runId);
      if (!report) throw new Error("The run report was deleted.");
      if (report.status === "running") throw new Error("Wait for the run to finish.");
      const filename = `${slug(report.sourceName)}-${formatTimestampSlug(new Date(report.startedAt))}.${EXPORT_EXTENSIONS[format]}`;
      const result = await repo.exportRunReport(runId, format, filename);
      return result?.path ?? null;
    },

    openRunner(target) {
      ws.openMainView({ kind: "runner", collectionId: target.collectionId, folderId: target.folderId });
    },

    openScenario(scenarioId) {
      ws.openMainView({ kind: "scenario", scenarioId });
    },

    openReport,

    async flush() {
      for (const id of Array.from(scenarioSaveTimers.keys())) writeScenarioNow(id);
      while (pendingWrites.size > 0) {
        await Promise.all(Array.from(pendingWrites));
      }
    },
  };

  if (!options.skipHydration) {
    void (async () => {
      try {
        const [loadedScenarios, loadedFiles, prefs] = await Promise.all([
          repo.listScenarios(),
          repo.listDataFiles(),
          prefsAdapter.readJson<{ reportLimit?: number }>(TESTING_PREFS_KEY).catch(() => null),
        ]);
        batch(() => {
          // Scenarios created before hydration finished stay (after the stored ones).
          scenarios.update((current) => [
            ...loadedScenarios,
            ...current.filter((s) => !loadedScenarios.some((l) => l.id === s.id)),
          ]);
          dataFiles.update((current) => [
            ...current.filter((f) => !loadedFiles.some((l) => l.id === f.id)),
            ...loadedFiles,
          ]);
          if (!userChangedLimit && typeof prefs?.reportLimit === "number") {
            reportLimit.set(clampReportLimit(prefs.reportLimit));
          }
        });
        await refreshRecent();
      } catch {
        // Start empty when storage cannot be read.
      } finally {
        ready.set(true);
      }
    })();
  }

  return store;
}
