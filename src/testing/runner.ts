/**
 * Runs a scenario, or a collection run's request list, without touching UI
 * state: iterations (one data row each), every request step through
 * `executeRequestWithScripts`, variables carried from step to step, retries,
 * the failure policy, `setNextRequest` jumps (collection runs only), limits,
 * cancellation, and a report whose step results are written in batches.
 *
 * Variables: the run starts from a copy of the globals, the run's
 * environment and the collections' variables. Scripts and extractors change
 * that copy; when `persistVariables` is on, the changes are written back once,
 * at the end (merged onto the values the scopes have then).
 */

import { buildLayeredVariableMap, interpolateString } from "../engine/variables";
import { findRequestLocationInCollection } from "../engine/collectionTree";
import type { RequestExecutionContext, RequestExecutionLink } from "../engine/requestExecution";
import {
  applyMutationsToContext,
  createExecutionContext,
  prepareRequestExecution,
} from "../engine/requestExecution";
import type {
  ExecuteWithScriptsResult,
  ScopeMutations,
  VariableMutationsBundle,
} from "../engine/scriptRunner";
import { executeRequestWithScripts, hasScopeMutations } from "../engine/scriptRunner";
import type { AuthRuntime } from "../engine/auth";
import type { ChecksEvaluator } from "../engine/checks";
import type {
  Collection,
  ConsoleEntry,
  ConsoleNetworkEntry,
  EnvVariable,
  Environment,
  RequestDraft,
  ResponseHeader,
} from "../types/models";
import { cloneRequestDraft, createId, isWebSocketDraft } from "../types/models";
import type { DataRow } from "./dataFile";
import { parseDataFile, rowForIteration, utf8ByteLength } from "./dataFile";
import type { RedactionRules } from "./redact";
import { redactBodyText, redactHeaders, redactUrl, redactionRulesFor } from "./redact";
import type {
  CookieMode,
  DataFile,
  RequestStep,
  RunEvent,
  RunReport,
  RunSource,
  RunTotals,
  RunTrigger,
  ScenarioSettings,
  ScenarioStep,
  StepOutcome,
  StepResult,
  StepResultDetail,
  TestingRepository,
} from "./types";
import {
  ACTIVE_ENVIRONMENT,
  DEFAULT_MAX_RUN_DURATION_MS,
  MAX_DETAIL_BYTES,
  MAX_ITERATIONS,
  MAX_RUN_STEPS,
  createEmptyTotals,
} from "./types";

export interface RunSession {
  /** The run's transport (with its own cookie jar); `undefined`: NSH's fetch. */
  fetchImpl?: typeof fetch;
  dispose(): Promise<void>;
}

export interface RunnerDeps {
  collections(): Collection[];
  environments(): Environment[];
  activeEnvironmentId(): string | null;
  globals(): EnvVariable[];
  /** Opens the run's transport and cookie jar (default: NSH's fetch, no jar). */
  openSession?(cookieMode: CookieMode): Promise<RunSession>;
  authRuntime?(interactive: boolean): AuthRuntime | undefined;
  checks?: ChecksEvaluator | null;
  loadDataFile?(fileId: string): Promise<DataFile | null>;
  /** Writes the run's variable changes back (with `persistVariables`). */
  commitVariables?(
    bundle: VariableMutationsBundle,
    target: { collectionId: string | null; environmentId: string | null },
  ): void;
  repository?: Pick<TestingRepository, "saveRunReport" | "appendRunSteps">;
  now?(): number;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
  scriptTimeoutMs?: number;
  maxScriptSteps?: number;
  /** Step results per write (default 50) and the longest a result waits (default 1000 ms). */
  stepBatchSize?: number;
  stepFlushIntervalMs?: number;
}

export interface RunInput {
  runId?: string;
  source: RunSource;
  /** `collection`: a flat request list where `setNextRequest` jumps; `scenario`: a step tree. */
  mode: "collection" | "scenario";
  steps: ScenarioStep[];
  /** Collection runs: the folder names above each step (same index as `steps`). */
  folderPaths?: string[][];
  settings: ScenarioSettings;
  trigger: RunTrigger;
  scheduleId?: string | null;
  signal?: AbortSignal;
  onEvent?(event: RunEvent): void;
  /** The run's console (scripts' logs, network entries). */
  onConsoleEntry?(entry: ConsoleEntry): void;
  onConsoleClear?(): void;
}

const REQUEST_BODY_DETAIL_BYTES = 8 * 1024;
const RESPONSE_BODY_DETAIL_BYTES = 40 * 1024;
const HEADER_VALUE_DETAIL_CHARS = 2048;
const MAX_DETAIL_HEADERS = 100;
const MAX_STEP_CONSOLE_LINES = 50;
const MAX_CONSOLE_LINE_CHARS = 300;
const MAX_RETRIES = 10;

function emptyScopeMutations(): ScopeMutations {
  return { set: {}, unset: [], cleared: false };
}

/** The changes of `a` then `b` as one set of changes (cleared, then unset, then set). */
export function mergeScopeMutations(a: ScopeMutations, b: ScopeMutations): ScopeMutations {
  if (b.cleared) {
    return { set: { ...b.set }, unset: [...b.unset], cleared: true };
  }
  const set: Record<string, string> = {};
  const unsetByB = new Set(b.unset);
  for (const [k, v] of Object.entries(a.set)) {
    if (!unsetByB.has(k)) set[k] = v;
  }
  Object.assign(set, b.set);
  const unset = Array.from(new Set([...a.unset, ...b.unset]));
  return { set, unset, cleared: a.cleared };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, n));
}

export function normalizeSettings(settings: ScenarioSettings): ScenarioSettings {
  return {
    ...settings,
    iterations: clampInt(settings.iterations, 1, MAX_ITERATIONS, 1),
    delayMs: clampInt(settings.delayMs, 0, 600_000, 0),
    maxDurationMs: clampInt(
      settings.maxDurationMs,
      1000,
      24 * 60 * 60 * 1000,
      DEFAULT_MAX_RUN_DURATION_MS,
    ),
  };
}

/** Collects step results and writes them in batches (every `batchSize` results or `intervalMs`). */
export function createStepWriter(
  repository: Pick<TestingRepository, "appendRunSteps"> | undefined,
  runId: string,
  options?: { batchSize?: number; intervalMs?: number },
) {
  const batchSize = Math.max(1, options?.batchSize ?? 50);
  const intervalMs = Math.max(0, options?.intervalMs ?? 1000);
  let buffer: StepResult[] = [];
  let timer: number | undefined;
  let chain: Promise<void> = Promise.resolve();
  let lastError: unknown = null;

  function flushNow(): Promise<void> {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!repository || buffer.length === 0) return chain;
    const batch = buffer;
    buffer = [];
    chain = chain
      .then(() => repository.appendRunSteps(runId, batch))
      .catch((err: unknown) => {
        lastError = err;
      });
    return chain;
  }

  return {
    push(result: StepResult): void {
      if (!repository) return;
      buffer.push(result);
      if (buffer.length >= batchSize) {
        void flushNow();
      } else if (timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          void flushNow();
        }, intervalMs);
      }
    },
    flush(): Promise<void> {
      return flushNow();
    },
    lastError(): unknown {
      return lastError;
    },
  };
}

function addResultToTotals(totals: RunTotals, result: StepResult): void {
  totals.steps += 1;
  if (result.outcome === "passed") totals.passed += 1;
  else if (result.outcome === "failed") totals.failed += 1;
  else if (result.outcome === "error") totals.errors += 1;
  else totals.skipped += 1;
  for (const t of result.tests) {
    totals.tests += 1;
    if (t.skipped) totals.testsSkipped += 1;
    else if (t.passed) totals.testsPassed += 1;
    else totals.testsFailed += 1;
  }
  if (result.status !== null) {
    totals.responses += 1;
    totals.responseTimeTotalMs += result.elapsedMs;
    totals.bytesReceived += result.sizeBytes;
  }
}

function classifyOutcome(
  exec: ExecuteWithScriptsResult,
): { outcome: StepOutcome; errorMessage?: string } {
  const failedTests = exec.testResults.some((t) => !t.passed && !t.skipped);
  const failed = failedTests || exec.scriptErrors.length > 0;
  if (!exec.httpResult.ok) {
    const err = exec.httpResult.error;
    if (err.kind === "aborted") return { outcome: "skipped", errorMessage: "Cancelled." };
    if (err.kind === "skipped") return { outcome: failed ? "failed" : "skipped" };
    return { outcome: "error", errorMessage: err.message };
  }
  return { outcome: failed ? "failed" : "passed" };
}

function truncateToBytes(text: string, maxBytes: number): { text: string; omitted: number } {
  if (text.length * 3 <= maxBytes || utf8ByteLength(text) <= maxBytes) {
    return { text, omitted: 0 };
  }
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const code = text.charCodeAt(end);
    const width = code < 0x80 ? 1 : code < 0x800 ? 2 : code >= 0xd800 && code <= 0xdbff ? 4 : 3;
    if (bytes + width > maxBytes) break;
    bytes += width;
    end += width === 4 ? 2 : 1;
  }
  return { text: text.slice(0, end), omitted: text.length - end };
}

function detailHeaders(headers: readonly ResponseHeader[], rules: RedactionRules): ResponseHeader[] {
  return redactHeaders(headers.slice(0, MAX_DETAIL_HEADERS), rules).map((h) => ({
    name: h.name,
    value:
      h.value.length > HEADER_VALUE_DETAIL_CHARS
        ? `${h.value.slice(0, HEADER_VALUE_DETAIL_CHARS)}…`
        : h.value,
  }));
}

function buildStepDetail(
  network: ConsoleNetworkEntry | null,
  exec: ExecuteWithScriptsResult,
  consoleLines: string[],
  rules: RedactionRules,
): StepResultDetail {
  const request = network
    ? {
        method: network.method,
        url: redactUrl(network.url, rules),
        headers: detailHeaders(network.requestHeaders, rules),
        body: truncateToBytes(redactBodyText(network.requestBody), REQUEST_BODY_DETAIL_BYTES).text,
      }
    : null;
  let response: StepResultDetail["response"] = null;
  if (exec.httpResult.ok) {
    const res = exec.httpResult.response;
    const body = truncateToBytes(redactBodyText(res.bodyText), RESPONSE_BODY_DETAIL_BYTES);
    response = {
      status: res.status,
      statusText: res.statusText,
      headers: detailHeaders(res.headers, rules),
      body: body.text,
      ...(body.omitted > 0 ? { bodyOmitted: body.omitted } : {}),
    };
  }
  const detail: StepResultDetail = { request, response, console: consoleLines };
  // Keep within the cap: drop the console, then cut the response body.
  if (utf8ByteLength(JSON.stringify(detail)) > MAX_DETAIL_BYTES) {
    detail.console = [];
    if (detail.response) {
      const over = utf8ByteLength(JSON.stringify(detail)) - MAX_DETAIL_BYTES;
      if (over > 0) {
        const kept = truncateToBytes(
          detail.response.body,
          Math.max(0, utf8ByteLength(detail.response.body) - over - 64),
        );
        detail.response = {
          ...detail.response,
          body: kept.text,
          bodyOmitted: (detail.response.bodyOmitted ?? 0) + kept.omitted,
        };
      }
    }
  }
  return detail;
}

function consoleLineFor(entry: ConsoleEntry): string | null {
  let line: string | null = null;
  if (entry.kind === "log") {
    line = `[${entry.level}] ${entry.summary}`;
  } else if (entry.kind === "scriptError") {
    line = `[error] ${entry.message}`;
  } else if (entry.kind === "network" && entry.origin === "sendRequest") {
    line = `[sendRequest] ${entry.method} ${redactUrl(entry.url)} → ${entry.status ?? entry.statusText}`;
  }
  if (line === null) return null;
  const masked = redactBodyText(line);
  return masked.length > MAX_CONSOLE_LINE_CHARS ? `${masked.slice(0, MAX_CONSOLE_LINE_CHARS)}…` : masked;
}

function failedExecution(draft: RequestDraft, message: string, aborted: boolean): ExecuteWithScriptsResult {
  return {
    httpResult: {
      ok: false,
      resolvedUrl: draft.url,
      error: {
        kind: aborted ? "aborted" : "unknown",
        message: aborted ? "Request cancelled." : message,
        elapsedMs: 0,
        timestamp: Date.now(),
      },
    },
    workingDraft: draft,
    testResults: [],
    scriptErrors: [
      {
        id: createId("serr"),
        message,
        source: { scope: "request", name: draft.name || "Untitled Request", phase: "prerequest" },
      },
    ],
    mutations: {
      globals: emptyScopeMutations(),
      collection: emptyScopeMutations(),
      environment: emptyScopeMutations(),
    },
    finalVariables: {},
    localVariables: {},
    control: { skipRequest: false },
  };
}

interface ResolvedStep {
  draft: RequestDraft;
  link: RequestExecutionLink;
  name: string;
}

function resolveStep(step: RequestStep, collections: Collection[]): ResolvedStep | null {
  const collection = step.ref ? collections.find((c) => c.id === step.ref!.collectionId) : undefined;
  const loc = collection && step.ref ? findRequestLocationInCollection(collection, step.ref.requestId) : null;
  if (step.mode === "copy") {
    if (!step.draft) return null;
    return {
      draft: cloneRequestDraft(step.draft),
      link: collection
        ? {
            collectionId: collection.id,
            folderId: loc?.folderId ?? null,
            requestId: loc ? loc.item.id : null,
          }
        : { collectionId: null, folderId: null, requestId: null },
      name: step.name || step.draft.name || "Untitled Request",
    };
  }
  if (!collection || !loc) return null;
  return {
    draft: cloneRequestDraft(loc.item.draft),
    link: { collectionId: collection.id, folderId: loc.folderId, requestId: loc.item.id },
    name: step.name || loc.item.name,
  };
}

/** The display name of a step in a collection run, for `setNextRequest` matching. */
function requestNameOf(step: RequestStep, collections: Collection[]): { name: string; id: string | null } {
  const resolved = resolveStep(step, collections);
  return { name: resolved?.name ?? step.name ?? "", id: resolved?.link.requestId ?? null };
}

type StopSignal = { scope: "iteration" | "run"; reason: string; status?: "error" } | null;

export async function runTests(input: RunInput, deps: RunnerDeps): Promise<RunReport> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const signal = input.signal;
  const settings = normalizeSettings(input.settings);
  const runId = input.runId ?? createId("run");
  const startedAt = now();
  const deadline = startedAt + settings.maxDurationMs;
  const writer = createStepWriter(deps.repository, runId, {
    batchSize: deps.stepBatchSize,
    intervalMs: deps.stepFlushIntervalMs,
  });

  let setupError: string | null = null;
  const environmentId =
    settings.environmentId === ACTIVE_ENVIRONMENT
      ? deps.activeEnvironmentId()
      : settings.environmentId;
  const environment = environmentId
    ? (deps.environments().find((e) => e.id === environmentId) ?? null)
    : null;
  if (environmentId && !environment) {
    setupError = "The run's environment was deleted.";
  }

  let rows: DataRow[] = [];
  let dataFileName: string | null = null;
  if (!setupError && settings.dataFileId) {
    try {
      const file = deps.loadDataFile ? await deps.loadDataFile(settings.dataFileId) : null;
      if (!file) {
        setupError = "The run's data file was deleted.";
      } else {
        dataFileName = file.name;
        rows = parseDataFile(file.format, file.content).rows;
      }
    } catch (err) {
      setupError = `The data file could not be read: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const report: RunReport = {
    id: runId,
    sourceKind: input.source.kind,
    sourceId: input.source.id,
    sourceName: input.source.name,
    ...(input.source.collectionId ? { collectionId: input.source.collectionId } : {}),
    trigger: input.trigger,
    scheduleId: input.scheduleId ?? null,
    environmentName: environment?.name ?? null,
    dataFileName,
    status: "running",
    startedAt,
    finishedAt: null,
    iterationCount: settings.iterations,
    totals: createEmptyTotals(),
    settings,
  };

  const snapshot = (): RunReport => ({ ...report, totals: { ...report.totals } });
  const saveReport = async () => {
    try {
      await deps.repository?.saveRunReport(snapshot());
    } catch {
      // The run goes on; its report is saved again when it ends.
    }
  };

  await saveReport();
  input.onEvent?.({ type: "runStarted", report: snapshot() });

  let ctx: RequestExecutionContext = createExecutionContext({
    globals: deps.globals(),
    environment: environment?.variables ?? null,
  });
  const pending = {
    globals: emptyScopeMutations(),
    environment: emptyScopeMutations(),
    collections: new Map<string, ScopeMutations>(),
  };
  let seq = 0;
  let stop: StopSignal = null;
  let warnedJump = false;
  let session: RunSession | null = null;
  let crashed: string | null = null;

  const checkLimits = (): StopSignal => {
    if (signal?.aborted) return { scope: "run", reason: "Cancelled." };
    if (seq >= MAX_RUN_STEPS) {
      return {
        scope: "run",
        reason: `Stopped at the limit of ${MAX_RUN_STEPS.toLocaleString("en-US")} steps.`,
        status: "error",
      };
    }
    if (now() > deadline) {
      return {
        scope: "run",
        reason: `Stopped at the maximum run time (${Math.round(settings.maxDurationMs / 60000)} min).`,
        status: "error",
      };
    }
    return null;
  };

  const record = (result: StepResult) => {
    addResultToTotals(report.totals, result);
    writer.push(result);
    input.onEvent?.({ type: "stepFinished", runId, result, totals: { ...report.totals } });
  };

  const applyFailurePolicy = (result: StepResult) => {
    if (result.outcome !== "failed" && result.outcome !== "error") return;
    if (settings.onFailure === "stopRun") {
      stop = { scope: "run", reason: `Stopped after "${result.name}" ${result.outcome === "error" ? "had an error" : "failed"}.` };
    } else if (settings.onFailure === "stopIteration") {
      stop = { scope: "iteration", reason: "" };
    }
  };

  /** Runs one request step; returns its result and the request its scripts asked for next. */
  const runRequestStep = async (
    step: RequestStep,
    folderPath: string[],
    iteration: number,
  ): Promise<{ result: StepResult; nextRequest?: string | null }> => {
    const stepStartedAt = now();
    const collections = deps.collections();
    const resolved = resolveStep(step, collections);
    const baseName = resolved?.name ?? step.name ?? "Missing request";
    const path = [...folderPath, baseName];
    seq += 1;
    const stepSeq = seq;
    input.onEvent?.({ type: "stepStarted", runId, iteration, stepId: step.id, path });

    const bare = (outcome: StepOutcome, message: string, warnings?: string[]): StepResult => ({
      seq: stepSeq,
      iteration,
      stepId: step.id,
      path,
      name: baseName,
      method: resolved?.draft.method ?? "",
      url: resolved ? redactUrl(resolved.draft.url) : "",
      status: null,
      elapsedMs: 0,
      sizeBytes: 0,
      outcome,
      attempts: 0,
      tests: [],
      scriptErrors: [],
      errorMessage: message,
      ...(warnings ? { warnings } : {}),
      startedAt: stepStartedAt,
    });

    if (!resolved) {
      return {
        result: bare(
          "error",
          step.mode === "copy" ? "The step has no request." : "The referenced request was deleted.",
        ),
      };
    }
    if (isWebSocketDraft(resolved.draft)) {
      return { result: bare("skipped", "WebSocket requests do not run in tests.") };
    }

    // Case variables: the narrowest layer, for this step only.
    const caseVars: Record<string, string> = {};
    const enabledCaseVars = (step.caseVariables ?? []).filter((r) => r.enabled && r.key.trim());
    if (enabledCaseVars.length > 0) {
      const collection = resolved.link.collectionId
        ? collections.find((c) => c.id === resolved.link.collectionId)
        : undefined;
      const dataLayer: Record<string, string> = {};
      for (const [k, v] of Object.entries(ctx.iterationData ?? {})) {
        dataLayer[k] = typeof v === "string" ? v : v === null || v === undefined ? "" : JSON.stringify(v);
      }
      const scope = buildLayeredVariableMap({
        globals: ctx.globals,
        collection: collection
          ? (ctx.collectionVariables[collection.id] ?? collection.variables)
          : [],
        environment: ctx.environment,
        local: { ...dataLayer, ...ctx.local },
      });
      for (const row of enabledCaseVars) {
        caseVars[row.key.trim()] = interpolateString(row.value, scope);
      }
    }
    const stepCtx: RequestExecutionContext = { ...ctx, local: { ...ctx.local, ...caseVars } };

    const prepared = prepareRequestExecution({
      collections,
      link: resolved.link,
      draft: resolved.draft,
      requestScopeId: resolved.link.requestId ?? step.id,
      context: stepCtx,
    });
    const rules = redactionRulesFor(prepared.options.draft.auth);
    const maxAttempts = 1 + clampInt(step.retry?.count, 0, MAX_RETRIES, 0);
    const retryDelay = clampInt(step.retry?.delayMs, 0, 600_000, 0);

    let attempts = 0;
    let exec: ExecuteWithScriptsResult;
    let classified: { outcome: StepOutcome; errorMessage?: string };
    let network: ConsoleNetworkEntry | null = null;
    let consoleLines: string[] = [];
    const authRuntime = deps.authRuntime?.(input.trigger === "manual");
    for (;;) {
      attempts += 1;
      network = null;
      consoleLines = [];
      try {
        exec = await executeRequestWithScripts({
          ...prepared.options,
          ...(step.assertions?.length ? { additionalAssertions: step.assertions } : {}),
          ...(step.extractors?.length ? { additionalExtractors: step.extractors } : {}),
          ...(deps.checks !== undefined ? { checks: deps.checks } : {}),
          fetchImpl: session?.fetchImpl,
          ...(authRuntime ? { authRuntime } : {}),
          ...(deps.scriptTimeoutMs !== undefined ? { scriptTimeoutMs: deps.scriptTimeoutMs } : {}),
          ...(deps.maxScriptSteps !== undefined ? { maxScriptSteps: deps.maxScriptSteps } : {}),
          signal,
          onConsoleEntry: (entry) => {
            if (entry.kind === "network" && entry.origin === "request") network = entry;
            const line = consoleLineFor(entry);
            if (line !== null) {
              consoleLines.push(line);
              if (consoleLines.length > MAX_STEP_CONSOLE_LINES) consoleLines.shift();
            }
            input.onConsoleEntry?.(entry);
          },
          onConsoleClear: () => input.onConsoleClear?.(),
        });
      } catch (err) {
        exec = failedExecution(
          prepared.options.draft,
          err instanceof Error ? err.message : String(err),
          Boolean(signal?.aborted),
        );
      }
      classified = classifyOutcome(exec);
      const retryable = classified.outcome === "failed" || classified.outcome === "error";
      if (!retryable || attempts >= maxAttempts || signal?.aborted || now() > deadline) break;
      await sleep(retryDelay, signal);
      if (signal?.aborted) break;
    }

    // Carry the step's variable writes to the next step; case variables stay with the step.
    const nextCtx = applyMutationsToContext(stepCtx, prepared, exec);
    for (const [key, value] of Object.entries(caseVars)) {
      if (nextCtx.local[key] !== value) continue;
      if (Object.prototype.hasOwnProperty.call(ctx.local, key)) nextCtx.local[key] = ctx.local[key];
      else delete nextCtx.local[key];
    }
    ctx = nextCtx;
    pending.globals = mergeScopeMutations(pending.globals, exec.mutations.globals);
    if (ctx.environment) {
      pending.environment = mergeScopeMutations(pending.environment, exec.mutations.environment);
    }
    if (prepared.collectionId && hasScopeMutations(exec.mutations.collection)) {
      pending.collections.set(
        prepared.collectionId,
        mergeScopeMutations(
          pending.collections.get(prepared.collectionId) ?? emptyScopeMutations(),
          exec.mutations.collection,
        ),
      );
    }

    const warnings: string[] = [];
    if (input.mode === "scenario" && exec.control.nextRequest !== undefined && !warnedJump) {
      warnedJump = true;
      warnings.push(
        "pm.execution.setNextRequest() only works in collection runs; scenarios run their steps in order.",
      );
    }

    const http = exec.httpResult;
    const result: StepResult = {
      seq: stepSeq,
      iteration,
      stepId: step.id,
      path,
      name: baseName,
      method: exec.workingDraft.method,
      url: redactUrl(http.resolvedUrl, rules),
      status: http.ok ? http.response.status : null,
      ...(http.ok ? { statusText: http.response.statusText } : {}),
      elapsedMs: http.ok ? http.response.elapsedMs : http.error.elapsedMs,
      ...(http.ok && http.response.timings ? { timings: http.response.timings } : {}),
      sizeBytes: http.ok ? http.response.sizeBytes : 0,
      outcome: classified.outcome,
      attempts,
      tests: exec.testResults,
      scriptErrors: exec.scriptErrors,
      ...(classified.errorMessage ? { errorMessage: classified.errorMessage } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      startedAt: stepStartedAt,
    };
    const keepDetail =
      settings.saveDetails === "all" ||
      (settings.saveDetails === "failed" && (result.outcome === "failed" || result.outcome === "error"));
    if (keepDetail) {
      result.detail = buildStepDetail(network, exec, consoleLines, rules);
    }
    return {
      result,
      ...(input.mode === "collection" && exec.control.nextRequest !== undefined
        ? { nextRequest: exec.control.nextRequest }
        : {}),
    };
  };

  const delayBetweenSteps = async () => {
    if (settings.delayMs > 0 && seq > 0) await sleep(settings.delayMs, signal);
  };

  /** Scenario mode: steps in tree order; groups add their name to the path. */
  const runStepList = async (steps: ScenarioStep[], path: string[], iteration: number) => {
    for (const step of steps) {
      if (stop) return;
      if (!step.enabled) continue;
      if (step.kind === "group") {
        await runStepList(step.children, [...path, step.name || "Group"], iteration);
        continue;
      }
      await delayBetweenSteps();
      stop = checkLimits();
      if (stop) return;
      const { result } = await runRequestStep(step, path, iteration);
      record(result);
      applyFailurePolicy(result);
    }
  };

  /** Collection mode: a flat list where `setNextRequest` moves to another request or ends the iteration. */
  const runCollectionList = async (iteration: number) => {
    const steps = input.steps.filter((s): s is RequestStep => s.kind === "request");
    const folderPathOf = new Map<ScenarioStep, string[]>(
      input.steps.map((s, i) => [s, input.folderPaths?.[i] ?? []]),
    );
    let index = 0;
    while (index < steps.length) {
      if (stop) return;
      const step = steps[index];
      if (!step.enabled) {
        index += 1;
        continue;
      }
      await delayBetweenSteps();
      stop = checkLimits();
      if (stop) return;
      const { result, nextRequest } = await runRequestStep(
        step,
        folderPathOf.get(step) ?? [],
        iteration,
      );
      if (nextRequest === undefined) {
        index += 1;
      } else if (nextRequest === null) {
        index = steps.length;
      } else {
        const collections = deps.collections();
        const target = steps.findIndex((s) => {
          const info = requestNameOf(s, collections);
          return s.enabled && (info.name === nextRequest || info.id === nextRequest);
        });
        if (target < 0) {
          result.warnings = [
            ...(result.warnings ?? []),
            `setNextRequest("${nextRequest}"): no request in this run has that name or id, so the iteration ended.`,
          ];
          index = steps.length;
        } else {
          index = target;
        }
      }
      record(result);
      applyFailurePolicy(result);
    }
  };

  try {
    if (!setupError) {
      session = deps.openSession
        ? await deps.openSession(settings.cookieMode)
        : { dispose: async () => undefined };
      for (let iteration = 0; iteration < settings.iterations; iteration += 1) {
        stop = checkLimits();
        if (stop) break;
        ctx = {
          ...ctx,
          iteration: { index: iteration, count: settings.iterations },
        };
        const row = rowForIteration(rows, iteration);
        if (row) ctx.iterationData = { ...row };
        else delete ctx.iterationData;
        report.totals.iterations += 1;
        input.onEvent?.({ type: "iterationStarted", runId, iteration });
        if (input.mode === "collection") await runCollectionList(iteration);
        else await runStepList(input.steps, [], iteration);
        // `stop` is set inside the step callbacks, which TypeScript cannot see.
        const current = stop as StopSignal;
        if (current?.scope === "iteration") stop = null;
        else if (current) break;
      }
    }
  } catch (err) {
    crashed = err instanceof Error ? err.message : String(err);
  } finally {
    await writer.flush();
    if (session) {
      try {
        await session.dispose();
      } catch {
        // A jar that fails to drop is freed with the app.
      }
    }
  }

  if (!setupError && settings.persistVariables && deps.commitVariables) {
    const target = { collectionId: null, environmentId: environment ? environment.id : null };
    deps.commitVariables(
      {
        globals: pending.globals,
        collection: emptyScopeMutations(),
        environment: environment ? pending.environment : emptyScopeMutations(),
      },
      target,
    );
    for (const [collectionId, mutations] of pending.collections) {
      deps.commitVariables(
        {
          globals: emptyScopeMutations(),
          collection: mutations,
          environment: emptyScopeMutations(),
        },
        { collectionId, environmentId: null },
      );
    }
  }

  const finalStop = stop as StopSignal;
  report.finishedAt = now();
  if (setupError || crashed) {
    report.status = "error";
    report.stopReason = setupError ?? `The run stopped unexpectedly: ${crashed}`;
  } else if (signal?.aborted) {
    report.status = "cancelled";
    report.stopReason = "Cancelled.";
  } else if (finalStop?.status === "error") {
    report.status = "error";
    report.stopReason = finalStop.reason;
  } else {
    report.status = report.totals.failed + report.totals.errors > 0 ? "failed" : "passed";
    if (finalStop?.reason) report.stopReason = finalStop.reason;
  }
  if (writer.lastError()) {
    const err = writer.lastError();
    report.stopReason = [
      report.stopReason,
      `Some step results were not saved: ${err instanceof Error ? err.message : String(err)}`,
    ]
      .filter(Boolean)
      .join(" ");
  }
  await saveReport();
  const finished = snapshot();
  input.onEvent?.({ type: "runFinished", report: finished });
  return finished;
}

/** Pass rate of a report's steps (0–100), or `null` when no step ran. */
export function passRate(totals: RunTotals): number | null {
  const counted = totals.passed + totals.failed + totals.errors;
  if (counted === 0) return null;
  return Math.round((totals.passed / counted) * 1000) / 10;
}

export function averageResponseMs(totals: RunTotals): number | null {
  return totals.responses > 0 ? Math.round(totals.responseTimeTotalMs / totals.responses) : null;
}
