/**
 * Load tests: a scenario's requests (or a collection's / folder's) sent by
 * many virtual users at once by the Rust engine, with per-second metrics,
 * thresholds and saved results.
 */

export type LoadModel = "vus" | "arrival";
export type DataMode = "sequential" | "random" | "unique";

export interface LoadStage {
  durationSec: number;
  /** VUs (closed model) or iterations per second (open model) at the stage's end. */
  target: number;
}

export type ThresholdMetric = "p50" | "p90" | "p95" | "p99" | "avg" | "max" | "errorRate" | "checks" | "rps";
export type ThresholdOp = "<" | "<=" | ">" | ">=";

export interface LoadThreshold {
  id: string;
  metric: ThresholdMetric;
  /** A request step's id, or `null` for all requests. */
  stepId: string | null;
  op: ThresholdOp;
  value: number;
  abortOnFail: boolean;
}

export type LoadSource =
  | { kind: "scenario"; scenarioId: string }
  | { kind: "collection"; collectionId: string; folderId: string | null };

export interface LoadTestConfig {
  id: string;
  name: string;
  source: LoadSource | null;
  environmentId: string | null;
  model: LoadModel;
  stages: LoadStage[];
  /** Open model: VUs ready at the start, and at most. */
  preAllocatedVus: number;
  maxVus: number;
  maxIterations: number | null;
  gracefulStopSec: number;
  /** Pause after each request. */
  thinkTimeMs: number;
  http: { timeoutMs: number; keepAlive: boolean; followRedirects: boolean; perVuCookies: boolean };
  dataFileId: string | null;
  dataMode: DataMode;
  thresholds: LoadThreshold[];
  createdAt: number;
  updatedAt: number;
}

export interface LatencySummary {
  count: number;
  avg: number;
  min: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
}

export interface SecondBucket {
  second: number;
  requests: number;
  failed: number;
  bytes: number;
  checksFailed: number;
  activeVus: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

export interface StepSnapshot {
  id: string;
  name: string;
  requests: number;
  failed: number;
  bytes: number;
  checksPassed: number;
  checksFailed: number;
  latency: LatencySummary;
}

export interface ThresholdStatus {
  id: string;
  metric: string;
  stepId: string | null;
  op: string;
  limit: number;
  value: number | null;
  ok: boolean;
}

export type LoadPhase = "running" | "stopping" | "finished" | "aborted";

/** What the engine reports (`LoadTest.snapshot`). */
export interface LoadSnapshot {
  id: string;
  phase: LoadPhase;
  model: LoadModel;
  startedAt: number;
  finishedAt: number | null;
  elapsedSec: number;
  durationSec: number;
  activeVus: number;
  startedVus: number;
  maxVus: number;
  iterations: number;
  droppedIterations: number;
  requests: number;
  failed: number;
  bytes: number;
  rps: number;
  checksPassed: number;
  checksFailed: number;
  latency: LatencySummary;
  statusCodes: [string, number][];
  errors: [string, number][];
  errorExamples: [string, string][];
  steps: StepSnapshot[];
  buckets: SecondBucket[];
  nextBucket: number;
  thresholds: ThresholdStatus[];
  stopReason: string | null;
}

export interface LoadRunSummary {
  id: string;
  testId: string;
  testName: string;
  startedAt: number;
  finishedAt: number | null;
  status: LoadPhase;
  requests: number;
  failed: number;
  rps: number;
  p50: number;
  p95: number;
  p99: number;
  peakVus: number;
  durationSec: number;
  thresholdsOk: boolean;
}

export interface LoadRunResult {
  summary: LoadRunSummary;
  /** The final snapshot (its buckets are in `points`). */
  snapshot: LoadSnapshot;
  /** One per second (five seconds each past an hour). */
  points: SecondBucket[];
  notes: string[];
  hosts: string[];
}

export interface LoadPreferences {
  /** Most VUs a test may use (2,000 by default, 10,000 at most). */
  maxVus: number;
  /** Most iterations per second an open-model test may start. */
  maxRps: number;
}

export interface LoadTestRepository {
  listTests(): Promise<LoadTestConfig[]>;
  upsertTest(test: LoadTestConfig, sortOrder: number): Promise<void>;
  deleteTest(testId: string): Promise<void>;
  saveResult(result: LoadRunResult): Promise<void>;
  listRuns(testId: string | null, limit: number): Promise<LoadRunSummary[]>;
  getResult(runId: string): Promise<LoadRunResult | null>;
  deleteResult(runId: string): Promise<void>;
}

/** The engine (the native `LoadTest` module). */
export interface LoadTestBridge {
  start(planJson: string): Promise<string>;
  snapshot(runId: string, sinceBucket: number): Promise<string>;
  stop(runId: string, graceful: boolean): boolean | Promise<boolean>;
  setVariable(runId: string, name: string, value: string): boolean | Promise<boolean>;
  forget(runId: string): boolean | Promise<boolean>;
}

export const MAX_POINTS = 3600;
export const DEFAULT_LOAD_PREFS: LoadPreferences = { maxVus: 2000, maxRps: 10_000 };
export const HARD_MAX_VUS = 10_000;
export const HARD_MAX_RPS = 100_000;
export const MAX_LOAD_DURATION_SEC = 7200;
