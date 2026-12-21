/**
 * Where scenarios, data files and run reports live: the app's SQLite file
 * (schema v3 tables), or, without a data directory (headless `nsh test`),
 * the StoreAdapter under small caps since its storage holds 5 MB.
 */

import { Reports, SqliteStore } from "rustman/native";
import { sanitizeExportFilename } from "../storage/adapter";
import type { StoreAdapter, WorkspaceRepository } from "../types/contracts";
import type {
  DataFile,
  DataFileInfo,
  ReportExportFormat,
  ReportExportResult,
  ReportQuery,
  RunReport,
  Scenario,
  StepQuery,
  StepResult,
  StepResultDetail,
  TestingRepository,
} from "./types";

export const LEGACY_SCENARIOS_KEY = "workspace-scenarios";
export const LEGACY_DATA_FILES_KEY = "workspace-data-files";
export const LEGACY_RUNS_KEY = "workspace-runs";
/** Caps of the StoreAdapter backend. */
export const LEGACY_MAX_RUNS = 20;
export const LEGACY_MAX_STEPS_PER_RUN = 1000;
export const LEGACY_MAX_DATA_FILE_CHARS = 1024 * 1024;
const LEGACY_DETAIL_BODY_CHARS = 2048;

export interface TestingSqliteBridge {
  listScenarios(dbPath: string): Promise<string>;
  upsertScenario(dbPath: string, scenarioJson: string, sortOrder: number): Promise<void>;
  deleteScenario(dbPath: string, scenarioId: string): Promise<void>;
  listDataFiles(dbPath: string): Promise<string>;
  getDataFile(dbPath: string, fileId: string): Promise<string>;
  upsertDataFile(dbPath: string, fileJson: string): Promise<void>;
  deleteDataFile(dbPath: string, fileId: string): Promise<void>;
  saveRunReport(dbPath: string, reportJson: string): Promise<void>;
  appendRunSteps(dbPath: string, runId: string, stepsJson: string): Promise<void>;
  listRunReports(
    dbPath: string,
    limit: number,
    offset: number,
    sourceKind?: string | null,
    sourceId?: string | null,
  ): Promise<string>;
  getRunReport(dbPath: string, runId: string): Promise<string>;
  listRunSteps(
    dbPath: string,
    runId: string,
    offset: number,
    limit: number,
    onlyFailed: boolean,
    iteration: number | null | undefined,
    withDetail: boolean,
  ): Promise<string>;
  getRunStepDetail(dbPath: string, runId: string, seq: number): Promise<string>;
  deleteRunReport(dbPath: string, runId: string): Promise<void>;
  pruneRunReports(dbPath: string, keep: number): Promise<number>;
  clearRunReports(dbPath: string): Promise<void>;
  exportRunReport(dbPath: string, runId: string, format: string, targetPath: string): Promise<string>;
}

/** Renders reports for the StoreAdapter backend (the native `Reports` module). */
export interface ReportRendererBridge {
  render(format: string, reportJson: string, stepsJson: string): Promise<string>;
}

function detectRenderer(): ReportRendererBridge | null {
  try {
    if (typeof Reports !== "undefined" && Reports && typeof Reports.render === "function") {
      return Reports as unknown as ReportRendererBridge;
    }
  } catch {
    // Not part of this build.
  }
  return null;
}

function parseOr<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const value = JSON.parse(raw) as T | null;
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function baseDirOf(dbPath: string): string | null {
  if (dbPath.startsWith(":memory:")) return null;
  const idx = Math.max(dbPath.lastIndexOf("/"), dbPath.lastIndexOf("\\"));
  return idx > 0 ? dbPath.slice(0, idx) : null;
}

export function createSqliteTestingRepository(options: {
  dbPath: string;
  /** Where exports go (default: `exports/` next to the database file). */
  exportsDir?: string | null;
  bridge?: TestingSqliteBridge;
}): TestingRepository {
  const dbPath = options.dbPath;
  const bridge = options.bridge ?? (SqliteStore as unknown as TestingSqliteBridge);
  const base = baseDirOf(dbPath);
  const exportsDir =
    options.exportsDir !== undefined ? options.exportsDir : base ? `${base}/exports` : null;

  let tail: Promise<void> = Promise.resolve();
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.catch(() => undefined).then(task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return {
    backendName: () => "sqlite",

    listScenarios: () =>
      enqueue(async () => parseOr<Scenario[]>(await bridge.listScenarios(dbPath), [])),
    upsertScenario: (scenario, sortOrder) =>
      enqueue(() => bridge.upsertScenario(dbPath, JSON.stringify(scenario), sortOrder)),
    deleteScenario: (id) => enqueue(() => bridge.deleteScenario(dbPath, id)),

    listDataFiles: () =>
      enqueue(async () => parseOr<DataFileInfo[]>(await bridge.listDataFiles(dbPath), [])),
    getDataFile: (id) =>
      enqueue(async () => parseOr<DataFile | null>(await bridge.getDataFile(dbPath, id), null)),
    upsertDataFile: (file) => enqueue(() => bridge.upsertDataFile(dbPath, JSON.stringify(file))),
    deleteDataFile: (id) => enqueue(() => bridge.deleteDataFile(dbPath, id)),

    saveRunReport: (report) => enqueue(() => bridge.saveRunReport(dbPath, JSON.stringify(report))),
    appendRunSteps: (runId, steps) =>
      enqueue(() => bridge.appendRunSteps(dbPath, runId, JSON.stringify(steps))),
    listRunReports: (query?: ReportQuery) =>
      enqueue(async () =>
        parseOr<RunReport[]>(
          await bridge.listRunReports(
            dbPath,
            query?.limit ?? 50,
            query?.offset ?? 0,
            query?.sourceKind ?? null,
            query?.sourceId ?? null,
          ),
          [],
        ),
      ),
    getRunReport: (runId) =>
      enqueue(async () => parseOr<RunReport | null>(await bridge.getRunReport(dbPath, runId), null)),
    listRunSteps: (runId, query?: StepQuery) =>
      enqueue(async () =>
        parseOr<StepResult[]>(
          await bridge.listRunSteps(
            dbPath,
            runId,
            query?.offset ?? 0,
            query?.limit ?? 500,
            query?.onlyFailed ?? false,
            query?.iteration ?? null,
            query?.withDetail ?? false,
          ),
          [],
        ),
      ),
    getRunStepDetail: (runId, seq) =>
      enqueue(async () =>
        parseOr<StepResultDetail | null>(await bridge.getRunStepDetail(dbPath, runId, seq), null),
      ),
    deleteRunReport: (runId) => enqueue(() => bridge.deleteRunReport(dbPath, runId)),
    pruneRunReports: (keep) => enqueue(() => bridge.pruneRunReports(dbPath, keep)),
    clearRunReports: () => enqueue(() => bridge.clearRunReports(dbPath)),

    async exportRunReport(
      runId: string,
      format: ReportExportFormat,
      filename: string,
    ): Promise<ReportExportResult | null> {
      if (!exportsDir) return null;
      const target = `${exportsDir}/${sanitizeExportFilename(filename)}`;
      return enqueue(async () =>
        parseOr<ReportExportResult | null>(
          await bridge.exportRunReport(dbPath, runId, format, target),
          null,
        ),
      );
    },
  };
}

interface LegacyRunsBlob {
  reports: RunReport[];
  steps: Record<string, StepResult[]>;
}

function trimDetailForLegacy(step: StepResult): StepResult {
  if (!step.detail) return step;
  const cut = (text: string) =>
    text.length > LEGACY_DETAIL_BODY_CHARS ? text.slice(0, LEGACY_DETAIL_BODY_CHARS) : text;
  return {
    ...step,
    detail: {
      request: step.detail.request ? { ...step.detail.request, body: cut(step.detail.request.body) } : null,
      response: step.detail.response
        ? {
            ...step.detail.response,
            body: cut(step.detail.response.body),
            ...(step.detail.response.body.length > LEGACY_DETAIL_BODY_CHARS
              ? {
                  bodyOmitted:
                    (step.detail.response.bodyOmitted ?? 0) +
                    step.detail.response.body.length -
                    LEGACY_DETAIL_BODY_CHARS,
                }
              : {}),
          }
        : null,
      console: step.detail.console.slice(-10),
    },
  };
}

/** The StoreAdapter backend: whole lists under one key each, kept small. */
export function createLegacyTestingRepository(
  adapter: StoreAdapter,
  options?: { renderer?: ReportRendererBridge | null },
): TestingRepository {
  const renderer = options?.renderer !== undefined ? options.renderer : detectRenderer();
  let scenarios: Scenario[] | null = null;
  let files: DataFile[] | null = null;
  let runs: LegacyRunsBlob | null = null;

  let tail: Promise<void> = Promise.resolve();
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.catch(() => undefined).then(task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function loadScenarios(): Promise<Scenario[]> {
    if (!scenarios) scenarios = (await adapter.readJson<Scenario[]>(LEGACY_SCENARIOS_KEY)) ?? [];
    return scenarios;
  }
  async function loadFiles(): Promise<DataFile[]> {
    if (!files) files = (await adapter.readJson<DataFile[]>(LEGACY_DATA_FILES_KEY)) ?? [];
    return files;
  }
  async function loadRuns(): Promise<LegacyRunsBlob> {
    if (!runs) {
      const saved = await adapter.readJson<LegacyRunsBlob>(LEGACY_RUNS_KEY);
      runs = {
        reports: Array.isArray(saved?.reports) ? saved.reports : [],
        steps: saved?.steps && typeof saved.steps === "object" ? saved.steps : {},
      };
    }
    return runs;
  }
  const saveRuns = () => adapter.writeJson(LEGACY_RUNS_KEY, runs);

  function sortedReports(blob: LegacyRunsBlob): RunReport[] {
    return [...blob.reports].sort((a, b) => b.startedAt - a.startedAt);
  }

  function prune(blob: LegacyRunsBlob, keep: number): number {
    const sorted = sortedReports(blob);
    const dropped = sorted.slice(Math.max(1, keep));
    for (const r of dropped) delete blob.steps[r.id];
    const keepIds = new Set(sorted.slice(0, Math.max(1, keep)).map((r) => r.id));
    blob.reports = blob.reports.filter((r) => keepIds.has(r.id));
    return dropped.length;
  }

  function queryStepsOf(blob: LegacyRunsBlob, runId: string, query?: StepQuery): StepResult[] {
    let list = blob.steps[runId] ?? [];
    if (query?.onlyFailed) list = list.filter((s) => s.outcome === "failed" || s.outcome === "error");
    if (query?.iteration !== undefined && query.iteration !== null) {
      list = list.filter((s) => s.iteration === query.iteration);
    }
    const offset = Math.max(0, query?.offset ?? 0);
    const limit = Math.max(1, query?.limit ?? 500);
    return list.slice(offset, offset + limit).map((s) => {
      if (query?.withDetail) return { ...s };
      const { detail: _detail, ...rest } = s;
      return rest;
    });
  }

  return {
    backendName: () => "adapter",

    listScenarios: () => enqueue(async () => [...(await loadScenarios())]),
    upsertScenario: (scenario, sortOrder) =>
      enqueue(async () => {
        const list = (await loadScenarios()).filter((s) => s.id !== scenario.id);
        list.splice(Math.max(0, Math.min(sortOrder, list.length)), 0, scenario);
        scenarios = list;
        await adapter.writeJson(LEGACY_SCENARIOS_KEY, list);
      }),
    deleteScenario: (id) =>
      enqueue(async () => {
        scenarios = (await loadScenarios()).filter((s) => s.id !== id);
        await adapter.writeJson(LEGACY_SCENARIOS_KEY, scenarios);
      }),

    listDataFiles: () =>
      enqueue(async () =>
        (await loadFiles())
          .map(({ content: _content, ...info }) => info)
          .sort((a, b) => b.createdAt - a.createdAt),
      ),
    getDataFile: (id) =>
      enqueue(async () => {
        const file = (await loadFiles()).find((f) => f.id === id);
        return file ? { ...file } : null;
      }),
    upsertDataFile: (file) =>
      enqueue(async () => {
        if (file.content.length > LEGACY_MAX_DATA_FILE_CHARS) {
          throw new Error("Data files over 1 MB need the app's database.");
        }
        files = [...(await loadFiles()).filter((f) => f.id !== file.id), { ...file }];
        await adapter.writeJson(LEGACY_DATA_FILES_KEY, files);
      }),
    deleteDataFile: (id) =>
      enqueue(async () => {
        files = (await loadFiles()).filter((f) => f.id !== id);
        await adapter.writeJson(LEGACY_DATA_FILES_KEY, files);
      }),

    saveRunReport: (report) =>
      enqueue(async () => {
        const blob = await loadRuns();
        const idx = blob.reports.findIndex((r) => r.id === report.id);
        if (idx >= 0) blob.reports[idx] = { ...report };
        else {
          blob.reports.push({ ...report });
          prune(blob, LEGACY_MAX_RUNS);
        }
        await saveRuns();
      }),
    appendRunSteps: (runId, steps) =>
      enqueue(async () => {
        const blob = await loadRuns();
        if (!blob.reports.some((r) => r.id === runId)) return;
        const list = blob.steps[runId] ?? [];
        for (const step of steps) {
          if (list.length >= LEGACY_MAX_STEPS_PER_RUN) break;
          const existing = list.findIndex((s) => s.seq === step.seq);
          const trimmed = trimDetailForLegacy(step);
          if (existing >= 0) list[existing] = trimmed;
          else list.push(trimmed);
        }
        blob.steps[runId] = list;
        await saveRuns();
      }),
    listRunReports: (query?: ReportQuery) =>
      enqueue(async () => {
        const blob = await loadRuns();
        const offset = Math.max(0, query?.offset ?? 0);
        const limit = Math.max(1, query?.limit ?? 50);
        return sortedReports(blob)
          .filter(
            (r) =>
              (!query?.sourceKind || r.sourceKind === query.sourceKind) &&
              (!query?.sourceId || r.sourceId === query.sourceId),
          )
          .slice(offset, offset + limit);
      }),
    getRunReport: (runId) =>
      enqueue(async () => {
        const report = (await loadRuns()).reports.find((r) => r.id === runId);
        return report ? { ...report } : null;
      }),
    listRunSteps: (runId, query) => enqueue(async () => queryStepsOf(await loadRuns(), runId, query)),
    getRunStepDetail: (runId, seq) =>
      enqueue(async () => {
        const step = ((await loadRuns()).steps[runId] ?? []).find((s) => s.seq === seq);
        return step?.detail ?? null;
      }),
    deleteRunReport: (runId) =>
      enqueue(async () => {
        const blob = await loadRuns();
        blob.reports = blob.reports.filter((r) => r.id !== runId);
        delete blob.steps[runId];
        await saveRuns();
      }),
    pruneRunReports: (keep) =>
      enqueue(async () => {
        const blob = await loadRuns();
        const dropped = prune(blob, Math.min(keep, LEGACY_MAX_RUNS));
        if (dropped > 0) await saveRuns();
        return dropped;
      }),
    clearRunReports: () =>
      enqueue(async () => {
        runs = { reports: [], steps: {} };
        await saveRuns();
      }),

    exportRunReport: (runId, format, filename) =>
      enqueue(async () => {
        const blob = await loadRuns();
        const report = blob.reports.find((r) => r.id === runId);
        if (!report) throw new Error("The run report was deleted.");
        const steps = blob.steps[runId] ?? [];
        let content: string;
        if (renderer) {
          content = await renderer.render(format, JSON.stringify(report), JSON.stringify(steps));
        } else if (format === "json") {
          content = JSON.stringify({ format: "rustman-run-report", version: 1, report, steps });
        } else {
          throw new Error("HTML and JUnit reports need Rustman's native module.");
        }
        const path = await adapter.writeTextFile(filename, content);
        return path ? { path, sizeBytes: content.length } : null;
      }),
  };
}

/** The testing repository that matches a workspace repository's backend. */
export function createTestingRepositoryFor(
  workspace: Pick<WorkspaceRepository, "backendName" | "dbPath">,
  adapter: StoreAdapter,
): TestingRepository {
  const dbPath = workspace.dbPath();
  if (workspace.backendName() === "sqlite" && dbPath) {
    return createSqliteTestingRepository({ dbPath });
  }
  return createLegacyTestingRepository(adapter);
}
