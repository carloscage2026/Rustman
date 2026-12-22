/**
 * Where load tests and their results live: SQLite (schema v5) or the
 * StoreAdapter without a data directory (ten results kept).
 */

import { SqliteStore } from "rustman/native";
import type { StoreAdapter, WorkspaceRepository } from "../types/contracts";
import type { LoadRunResult, LoadRunSummary, LoadTestConfig, LoadTestRepository } from "./types";

export const LEGACY_LOAD_TESTS_KEY = "workspace-load-tests";
export const LEGACY_LOAD_RUNS_KEY = "workspace-load-runs";
const LEGACY_MAX_RESULTS = 10;

interface LoadSqliteBridge {
  listLoadTests(dbPath: string): Promise<string>;
  upsertLoadTest(dbPath: string, testJson: string, sortOrder: number): Promise<void>;
  deleteLoadTest(dbPath: string, testId: string): Promise<void>;
  saveLoadTestRun(dbPath: string, summaryJson: string, dataJson: string): Promise<void>;
  listLoadTestRuns(dbPath: string, testId: string | null | undefined, limit: number): Promise<string>;
  getLoadTestRun(dbPath: string, runId: string): Promise<string>;
  deleteLoadTestRun(dbPath: string, runId: string): Promise<void>;
}

function parse<T>(raw: string, fallback: T): T {
  try {
    return (JSON.parse(raw) as T) ?? fallback;
  } catch {
    return fallback;
  }
}

export function createSqliteLoadTestRepository(dbPath: string, bridge?: LoadSqliteBridge): LoadTestRepository {
  const b = bridge ?? (SqliteStore as unknown as LoadSqliteBridge);
  return {
    listTests: async () => parse<LoadTestConfig[]>(await b.listLoadTests(dbPath), []),
    upsertTest: (test, order) => b.upsertLoadTest(dbPath, JSON.stringify(test), order),
    deleteTest: (id) => b.deleteLoadTest(dbPath, id),
    saveResult: (result) => b.saveLoadTestRun(dbPath, JSON.stringify(result.summary), JSON.stringify(result)),
    listRuns: async (testId, limit) => parse<LoadRunSummary[]>(await b.listLoadTestRuns(dbPath, testId, limit), []),
    getResult: async (id) => parse<LoadRunResult | null>(await b.getLoadTestRun(dbPath, id), null),
    deleteResult: (id) => b.deleteLoadTestRun(dbPath, id),
  };
}

export function createLegacyLoadTestRepository(adapter: StoreAdapter): LoadTestRepository {
  let tests: LoadTestConfig[] | null = null;
  let results: LoadRunResult[] | null = null;
  const loadTests = async () => (tests ??= (await adapter.readJson<LoadTestConfig[]>(LEGACY_LOAD_TESTS_KEY)) ?? []);
  const loadResults = async () => (results ??= (await adapter.readJson<LoadRunResult[]>(LEGACY_LOAD_RUNS_KEY)) ?? []);
  return {
    listTests: async () => [...(await loadTests())],
    async upsertTest(test, order) {
      const list = (await loadTests()).filter((t) => t.id !== test.id);
      list.splice(Math.max(0, Math.min(order, list.length)), 0, test);
      tests = list;
      await adapter.writeJson(LEGACY_LOAD_TESTS_KEY, list);
    },
    async deleteTest(id) {
      tests = (await loadTests()).filter((t) => t.id !== id);
      results = (await loadResults()).filter((r) => r.summary.testId !== id);
      await adapter.writeJson(LEGACY_LOAD_TESTS_KEY, tests);
      await adapter.writeJson(LEGACY_LOAD_RUNS_KEY, results);
    },
    async saveResult(result) {
      const list = [result, ...(await loadResults()).filter((r) => r.summary.id !== result.summary.id)];
      list.sort((a, b) => b.summary.startedAt - a.summary.startedAt);
      results = list.slice(0, LEGACY_MAX_RESULTS);
      await adapter.writeJson(LEGACY_LOAD_RUNS_KEY, results);
    },
    async listRuns(testId, limit) {
      return (await loadResults())
        .filter((r) => !testId || r.summary.testId === testId)
        .slice(0, limit)
        .map((r) => r.summary);
    },
    async getResult(id) {
      return (await loadResults()).find((r) => r.summary.id === id) ?? null;
    },
    async deleteResult(id) {
      results = (await loadResults()).filter((r) => r.summary.id !== id);
      await adapter.writeJson(LEGACY_LOAD_RUNS_KEY, results);
    },
  };
}

export function createLoadTestRepositoryFor(
  workspace: Pick<WorkspaceRepository, "backendName" | "dbPath">,
  adapter: StoreAdapter,
): LoadTestRepository {
  const dbPath = workspace.dbPath();
  if (workspace.backendName() === "sqlite" && dbPath) return createSqliteLoadTestRepository(dbPath);
  return createLegacyLoadTestRepository(adapter);
}
