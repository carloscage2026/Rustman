/**
 * Test scenarios, data files, runs and their reports.
 *
 * A scenario is a tree of steps. A request step is one test case: a request
 * of a collection (by reference, so it runs the request as saved now, with
 * its collection's scripts, auth and variables) or a copy of one, plus the
 * case's own variables and checks. A collection run is a scenario built in
 * memory from the collection's requests.
 */

import type {
  AssertionOperator,
  AssertionRule,
  ExtractorRule,
  HttpTimingBreakdown,
  KeyValueRow,
  RequestDraft,
  ResponseHeader,
  ScriptErrorEntry,
  TestAssertionResult,
  VariableWriteScope,
} from "../types/models";

export const MAX_ITERATIONS = 10_000;
/** Step results a run may record before it stops (a guard against `setNextRequest` loops). */
export const MAX_RUN_STEPS = 100_000;
export const DEFAULT_MAX_RUN_DURATION_MS = 2 * 60 * 60 * 1000;
export const MAX_DETAIL_BYTES = 64 * 1024;
export const MAX_RUN_CONSOLE_ENTRIES = 5000;
/** Step results a live run keeps in memory; older ones are read back from storage. */
export const MAX_LIVE_RESULTS = 2000;
export const DEFAULT_REPORT_LIMIT = 500;
export const REPORT_LIMIT_OPTIONS = [50, 100, 200, 500, 1000, 2000] as const;
/** Largest data file accepted (bytes of its text). */
export const MAX_DATA_FILE_BYTES = 10 * 1024 * 1024;

export interface RequestStepRef {
  collectionId: string;
  requestId: string;
}

export interface RequestStep {
  kind: "request";
  id: string;
  enabled: boolean;
  /** Shown in reports; the request's name when empty. */
  name?: string;
  /**
   * `ref`: sends the referenced request as it is saved when the step runs.
   * `copy`: sends `draft`, a snapshot; `ref` (when set) is where it was
   * copied from and gives it that request's scope (collection scripts, auth
   * and variables) while the collection exists.
   */
  mode: "ref" | "copy";
  ref?: RequestStepRef;
  draft?: RequestDraft;
  /** The case's variables: the narrowest layer, for this step only (templates allowed). */
  caseVariables?: KeyValueRow[];
  /** Run after the request's own assertions and extractors. */
  assertions?: AssertionRule[];
  extractors?: ExtractorRule[];
  /** Sends again after a failure or error, up to `count` more times. */
  retry?: { count: number; delayMs: number };
}

export interface GroupStep {
  kind: "group";
  id: string;
  enabled: boolean;
  name: string;
  children: ScenarioStep[];
}

/** One comparison of a condition: `left` and `right` are templates (`{{var}}`). */
export interface ConditionRule {
  id: string;
  left: string;
  op: AssertionOperator;
  right?: string;
}

/**
 * When a block's branch or loop runs: rules compared like assertions (all
 * or any of them), or a JS expression the script sandbox evaluates (with
 * `pm` and the run's variables).
 */
export interface ConditionSpec {
  mode: "rules" | "expression";
  combine: "and" | "or";
  rules: ConditionRule[];
  expression?: string;
}

export interface IfStep {
  kind: "if";
  id: string;
  enabled: boolean;
  name?: string;
  condition: ConditionSpec;
  then: ScenarioStep[];
  else: ScenarioStep[];
}

export type LoopMode = "count" | "forEach" | "while";
/** What a forEach loop walks: a variable holding a JSON array, a JSONPath of the last response, or the data file's rows. */
export type LoopSourceKind = "variable" | "jsonpath" | "data";

export interface LoopStep {
  kind: "loop";
  id: string;
  enabled: boolean;
  name?: string;
  mode: LoopMode;
  /** Passes of a count loop (a template). */
  count?: string;
  source?: { kind: LoopSourceKind; value: string };
  /** The variable each forEach item is in (default `item`; objects also as `item.<path>`). */
  itemVariable?: string;
  /** A while loop runs while this holds (checked before each pass). */
  condition?: ConditionSpec;
  /** Leaves the loop after a pass where this holds. */
  breakCondition?: ConditionSpec | null;
  maxIterations: number;
  body: ScenarioStep[];
}

export interface ParallelStep {
  kind: "parallel";
  id: string;
  enabled: boolean;
  name?: string;
  branches: ScenarioStep[][];
  /** Branches running at once (at least 1). */
  maxConcurrency: number;
}

export interface DelayStep {
  kind: "delay";
  id: string;
  enabled: boolean;
  name?: string;
  /** Milliseconds (a template). */
  ms: string;
}

export interface ScriptStep {
  kind: "script";
  id: string;
  enabled: boolean;
  name?: string;
  code: string;
}

export interface VariableAssignment {
  id: string;
  key: string;
  /** A template. */
  value: string;
  scope: VariableWriteScope;
}

export interface SetVariableStep {
  kind: "setVariable";
  id: string;
  enabled: boolean;
  name?: string;
  assignments: VariableAssignment[];
}

export interface SubScenarioStep {
  kind: "subScenario";
  id: string;
  enabled: boolean;
  name?: string;
  scenarioId: string;
}

export type ScenarioStep =
  | RequestStep
  | GroupStep
  | IfStep
  | LoopStep
  | ParallelStep
  | DelayStep
  | ScriptStep
  | SetVariableStep
  | SubScenarioStep;

export const DEFAULT_LOOP_MAX_ITERATIONS = 100;
export const MAX_LOOP_ITERATIONS = 10_000;
export const MAX_SUB_SCENARIO_DEPTH = 10;
/** Blocks a run may execute (loops of blocks without requests count too). */
export const MAX_RUN_BLOCKS = 1_000_000;
export type ScenarioStepKind = ScenarioStep["kind"];

export type FailurePolicy = "continue" | "stopIteration" | "stopRun";
/** `isolated`: an empty cookie jar; `workspace`: a copy of the workspace jar (runs never write it back). */
export type CookieMode = "isolated" | "workspace";
/** Which steps keep their request/response snapshot. */
export type DetailMode = "none" | "failed" | "all";

export interface ScenarioSettings {
  /** An environment id, `"active"` (the active one when the run starts) or `null` (none). */
  environmentId: string | null;
  iterations: number;
  dataFileId: string | null;
  /** Pause between requests. */
  delayMs: number;
  onFailure: FailurePolicy;
  /** Writes the run's global, collection and environment variable changes back when it ends. */
  persistVariables: boolean;
  cookieMode: CookieMode;
  saveDetails: DetailMode;
  maxDurationMs: number;
}

export const ACTIVE_ENVIRONMENT = "active";

export interface Scenario {
  id: string;
  name: string;
  description?: string;
  steps: ScenarioStep[];
  settings: ScenarioSettings;
  createdAt: number;
  updatedAt: number;
}

export type DataFileFormat = "csv" | "json";

export interface DataFileInfo {
  id: string;
  name: string;
  format: DataFileFormat;
  rowCount: number;
  sizeBytes: number;
  createdAt: number;
}

export interface DataFile extends DataFileInfo {
  content: string;
}

export type RunSourceKind = "collection" | "folder" | "scenario";
export type RunTrigger = "manual" | "schedule";
/** `missed` and `skipped`: scheduled runs that did not run (the app was away; the last run was still going). */
export type RunStatus = "running" | "passed" | "failed" | "error" | "cancelled" | "missed" | "skipped";
export type StepOutcome = "passed" | "failed" | "error" | "skipped";

export interface RunSource {
  kind: RunSourceKind;
  /** The collection, folder or scenario id. */
  id: string;
  name: string;
  /** The folder's collection, for folder runs. */
  collectionId?: string;
}

export interface RunTotals {
  /** Iterations started. */
  iterations: number;
  steps: number;
  passed: number;
  failed: number;
  errors: number;
  skipped: number;
  tests: number;
  testsPassed: number;
  testsFailed: number;
  testsSkipped: number;
  /** Requests that got a response, and their response times summed. */
  responses: number;
  responseTimeTotalMs: number;
  bytesReceived: number;
}

export interface RunReport {
  id: string;
  sourceKind: RunSourceKind;
  sourceId: string;
  sourceName: string;
  collectionId?: string;
  trigger: RunTrigger;
  scheduleId?: string | null;
  environmentName: string | null;
  dataFileName: string | null;
  status: RunStatus;
  startedAt: number;
  finishedAt: number | null;
  /** Iterations planned. */
  iterationCount: number;
  totals: RunTotals;
  /** Why the run ended early (cancelled, a failure policy, a limit, an error). */
  stopReason?: string;
  settings: ScenarioSettings;
}

export interface StepRequestSnapshot {
  method: string;
  url: string;
  headers: ResponseHeader[];
  body: string;
}

export interface StepResponseSnapshot {
  status: number;
  statusText: string;
  headers: ResponseHeader[];
  body: string;
  /** Characters of the body left out. */
  bodyOmitted?: number;
}

/** A step's request and response, secrets masked, at most `MAX_DETAIL_BYTES`. */
export interface StepResultDetail {
  request: StepRequestSnapshot | null;
  response: StepResponseSnapshot | null;
  /** Console lines the step's scripts wrote. */
  console: string[];
}

export interface StepResult {
  seq: number;
  iteration: number;
  stepId: string;
  /** Group (or folder) names, then the step's name. */
  path: string[];
  name: string;
  method: string;
  url: string;
  status: number | null;
  statusText?: string;
  elapsedMs: number;
  timings?: HttpTimingBreakdown;
  sizeBytes: number;
  outcome: StepOutcome;
  /** Sends, retries included. */
  attempts: number;
  tests: TestAssertionResult[];
  scriptErrors: ScriptErrorEntry[];
  errorMessage?: string;
  warnings?: string[];
  startedAt: number;
  detail?: StepResultDetail;
}

export type RunEvent =
  | { type: "runStarted"; report: RunReport }
  | { type: "iterationStarted"; runId: string; iteration: number }
  | { type: "stepStarted"; runId: string; iteration: number; stepId: string; path: string[] }
  | { type: "stepFinished"; runId: string; result: StepResult; totals: RunTotals }
  | { type: "runFinished"; report: RunReport };

export interface StepQuery {
  offset?: number;
  limit?: number;
  onlyFailed?: boolean;
  iteration?: number | null;
  withDetail?: boolean;
}

export interface ReportQuery {
  limit?: number;
  offset?: number;
  sourceKind?: RunSourceKind;
  sourceId?: string;
}

export type ReportExportFormat = "html" | "junit" | "json";

export interface ReportExportResult {
  path: string;
  sizeBytes: number;
}

/** Storage of scenarios, data files and run reports (SQLite, or the StoreAdapter in headless runs). */
export interface TestingRepository {
  backendName(): "sqlite" | "adapter";
  listScenarios(): Promise<Scenario[]>;
  upsertScenario(scenario: Scenario, sortOrder: number): Promise<void>;
  deleteScenario(scenarioId: string): Promise<void>;

  listDataFiles(): Promise<DataFileInfo[]>;
  getDataFile(fileId: string): Promise<DataFile | null>;
  upsertDataFile(file: DataFile): Promise<void>;
  deleteDataFile(fileId: string): Promise<void>;

  saveRunReport(report: RunReport): Promise<void>;
  appendRunSteps(runId: string, steps: StepResult[]): Promise<void>;
  listRunReports(query?: ReportQuery): Promise<RunReport[]>;
  getRunReport(runId: string): Promise<RunReport | null>;
  listRunSteps(runId: string, query?: StepQuery): Promise<StepResult[]>;
  getRunStepDetail(runId: string, seq: number): Promise<StepResultDetail | null>;
  deleteRunReport(runId: string): Promise<void>;
  pruneRunReports(keep: number): Promise<number>;
  clearRunReports(): Promise<void>;
  /** Writes the report as a file under the exports directory; `null` when there is none. */
  exportRunReport(
    runId: string,
    format: ReportExportFormat,
    filename: string,
  ): Promise<ReportExportResult | null>;
}

export function createEmptyTotals(): RunTotals {
  return {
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
  };
}

export function createDefaultScenarioSettings(
  overrides?: Partial<ScenarioSettings>,
): ScenarioSettings {
  return {
    environmentId: ACTIVE_ENVIRONMENT,
    iterations: 1,
    dataFileId: null,
    delayMs: 0,
    onFailure: "continue",
    persistVariables: true,
    cookieMode: "isolated",
    saveDetails: "failed",
    maxDurationMs: DEFAULT_MAX_RUN_DURATION_MS,
    ...overrides,
  };
}

export function isRunFinished(status: RunStatus): boolean {
  return status !== "running";
}
