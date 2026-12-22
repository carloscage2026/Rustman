/**
 * Postman-compatible script sandbox and 3-tier execution pipeline for Rustman.
 *
 * Execution order (matches Postman specification):
 *   Pre-request:   Collection -> Outer Folder -> ... -> Inner Folder -> Request
 *   HTTP request:  executeHttpRequest(workingDraft, layeredVars)
 *   Post-response: Collection -> Outer Folder -> ... -> Inner Folder -> Request
 *
 * Security / QuickJS notes:
 * - Scripts run in the AST interpreter of `jsInterpreter.ts` (NSH disables
 *   `eval` and the `Function` constructors), with host APIs (`process`,
 *   `Storage`, `Clipboard`, `Picker`, `fetch`, `globalThis`) shadowed to
 *   `undefined`.
 * - Async operations (`pm.sendRequest`, `setTimeout`, async `pm.test`) are
 *   bounded by `scriptTimeoutMs` (default 15s) and cancelled cleanly when the
 *   user aborts the parent HTTP request via `AbortSignal`.
 */

import type {
  AssertionRule,
  ConsoleEntry,
  ConsoleLogLevel,
  ExtractorRule,
  ConsoleNetworkEntry,
  EnvVariable,
  HttpMethod,
  HttpResponseData,
  RawBodyLanguage,
  RequestDraft,
  ScriptErrorEntry,
  ScriptPhase,
  ScriptScopeKind,
  ScriptSourceInfo,
  TestAssertionResult,
} from "../types/models";
import {
  HTTP_METHODS,
  cloneRequestDraft,
  createBlankRequestDraft,
  createEnvVariable,
  createId,
  createKeyValueRow,
} from "../types/models";
import type { AuthRuntime } from "./auth";
import type { ChecksEvaluator } from "./checks";
import { describeAssertion, detectNativeChecks, evaluateChecks } from "./checks";
import { CryptoJS } from "./cryptoShim";
import { createExpect, createResponseToAssertion } from "./expect";
import type { ExecuteHttpResult } from "./http";
import { executeHttpRequest } from "./http";
import { protectSharedSandboxValue, runSandboxedScript } from "./jsInterpreter";
import { applyQueryParamsToUrl, parseQueryParamsFromUrl } from "./url";
import { buildEnvVariableMap, interpolateString } from "./variables";

const DEFAULT_SCRIPT_TIMEOUT_MS = 15000;

// Every script gets the same CryptoJS object; one script must not be able to
// replace its functions for the scripts after it.
protectSharedSandboxValue(CryptoJS);
const VALID_METHODS = new Set<string>(HTTP_METHODS);

export interface ScriptChainEntry {
  source: ScriptSourceInfo;
  code: string;
}

export interface ScopeMutations {
  set: Record<string, string>;
  unset: string[];
  cleared: boolean;
}

export interface VariableMutationsBundle {
  globals: ScopeMutations;
  collection: ScopeMutations;
  environment: ScopeMutations;
}

export interface ScriptExecutionInfo {
  /** `pm.info.requestId`: the saved request's id, or the tab id of an unsaved request. */
  requestId?: string;
  /** `pm.info.iteration`: 0-based iteration of a run (default 0). */
  iteration?: number;
  /** `pm.info.iterationCount` (default 1). */
  iterationCount?: number;
  /** Names from the collection down to the request, for `pm.execution.location`. */
  location?: string[];
}

export interface ExecutionControl {
  /**
   * Set by `pm.execution.setNextRequest` / `postman.setNextRequest`: the name
   * or id of the request a collection run sends next, or `null` to stop the
   * run. Absent when no script called it.
   */
  nextRequest?: string | null;
  /**
   * A pre-request script called `pm.execution.skipRequest()`: the remaining
   * pre-request scripts, the HTTP request and the post-response scripts did
   * not run.
   */
  skipRequest: boolean;
}

export interface ExecuteWithScriptsOptions {
  draft: RequestDraft;
  preRequestChain: ScriptChainEntry[];
  postResponseChain: ScriptChainEntry[];
  globals?: EnvVariable[] | Record<string, string>;
  collectionVariables?: EnvVariable[] | Record<string, string>;
  environmentVariables?: EnvVariable[] | Record<string, string>;
  /** `pm.variables` values carried over from earlier requests of a run. */
  localVariables?: Record<string, string>;
  /** The data row of the current iteration (`pm.iterationData`), a layer between environment and local. */
  iterationData?: Record<string, unknown>;
  info?: ScriptExecutionInfo;
  /** Interpreter step budget per script (default 250,000). */
  maxScriptSteps?: number;
  /** Assertions and extractors run after the request's own (a scenario step's). */
  additionalAssertions?: AssertionRule[];
  additionalExtractors?: ExtractorRule[];
  /** Evaluates declarative rules (default: the native `Checks` module). */
  checks?: ChecksEvaluator | null;
  /** OAuth 2.0 tokens and signing for the request's auth. */
  authRuntime?: AuthRuntime;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  scriptTimeoutMs?: number;
  onConsoleEntry?: (entry: ConsoleEntry) => void;
  onConsoleClear?: () => void;
}

export interface ExecuteWithScriptsResult {
  httpResult: ExecuteHttpResult;
  workingDraft: RequestDraft;
  testResults: TestAssertionResult[];
  scriptErrors: ScriptErrorEntry[];
  mutations: VariableMutationsBundle;
  finalVariables: Record<string, string>;
  /** `pm.variables` values after the scripts ran, to carry into the next request of a run. */
  localVariables: Record<string, string>;
  control: ExecutionControl;
}

// ---------------------------------------------------------------------------
// Variable Scope Helpers
// ---------------------------------------------------------------------------

function coerceToMap(
  input: EnvVariable[] | Record<string, string> | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!input) return map;
  const rec = Array.isArray(input) ? buildEnvVariableMap(input) : input;
  for (const [k, v] of Object.entries(rec)) {
    map.set(k, v);
  }
  return map;
}

function mapToRecord(map: Map<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of map.entries()) {
    out[k] = v;
  }
  return out;
}

function stringifyScriptValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

class TrackedScope {
  private readonly data: Map<string, string>;
  private readonly setKeys = new Map<string, string>();
  private readonly unsetKeys = new Set<string>();
  private wasCleared = false;

  constructor(initial: Map<string, string>) {
    this.data = new Map(initial);
  }

  get(key: string): string | undefined {
    return this.data.get(String(key));
  }

  has(key: string): boolean {
    return this.data.has(String(key));
  }

  set(key: string, value: unknown): void {
    const k = String(key);
    const v = stringifyScriptValue(value);
    this.data.set(k, v);
    this.setKeys.set(k, v);
    this.unsetKeys.delete(k);
  }

  unset(key: string): void {
    const k = String(key);
    this.data.delete(k);
    this.setKeys.delete(k);
    this.unsetKeys.add(k);
  }

  clear(): void {
    this.data.clear();
    this.setKeys.clear();
    this.unsetKeys.clear();
    this.wasCleared = true;
  }

  toObject(): Record<string, string> {
    return mapToRecord(this.data);
  }

  toApi(replaceIn: (input: string) => string) {
    return {
      get: (key: string) => this.get(key),
      has: (key: string) => this.has(key),
      set: (key: string, value: unknown) => this.set(key, value),
      unset: (key: string) => this.unset(key),
      clear: () => this.clear(),
      toObject: () => this.toObject(),
      replaceIn: (template: string) => replaceIn(String(template ?? "")),
    };
  }

  hasMutations(): boolean {
    return this.wasCleared || this.setKeys.size > 0 || this.unsetKeys.size > 0;
  }

  mutations(): ScopeMutations {
    return {
      set: mapToRecord(this.setKeys),
      unset: Array.from(this.unsetKeys),
      cleared: this.wasCleared,
    };
  }
}

export function hasScopeMutations(m: ScopeMutations): boolean {
  return m.cleared || Object.keys(m.set).length > 0 || m.unset.length > 0;
}

/**
 * Applies script variable mutations onto a persisted `EnvVariable[]` list while
 * preserving existing IDs, `secret` flags, and disabled entries that were not
 * explicitly modified.
 */
export function applyScopeMutations(
  existing: EnvVariable[] | undefined,
  mutations: ScopeMutations,
): EnvVariable[] {
  if (!hasScopeMutations(mutations)) {
    return existing ? existing.map((v) => ({ ...v })) : [];
  }

  let next: EnvVariable[] = mutations.cleared
    ? []
    : (existing ?? []).map((v) => ({ ...v }));

  if (mutations.unset.length > 0) {
    const removeSet = new Set(mutations.unset);
    next = next.filter((v) => !removeSet.has(v.key.trim()));
  }

  for (const [key, value] of Object.entries(mutations.set)) {
    const trimmed = key.trim();
    if (!trimmed) continue;
    const idx = next.findIndex((v) => v.key.trim() === trimmed);
    if (idx >= 0) {
      next[idx] = { ...next[idx], key: trimmed, value, enabled: true };
    } else {
      next.push(createEnvVariable(trimmed, value, true, false));
    }
  }

  return next;
}

class ScriptVariableContext {
  public readonly globals: TrackedScope;
  public readonly collection: TrackedScope;
  public readonly environment: TrackedScope;
  public readonly local: Map<string, string>;
  /** Iteration data as given (JSON rows keep their types), for `pm.iterationData`. */
  public readonly rawData: Map<string, unknown>;
  /** Iteration data stringified, for `{{var}}` resolution and `pm.variables`. */
  public readonly data: Map<string, string>;

  constructor(
    globals?: EnvVariable[] | Record<string, string>,
    collection?: EnvVariable[] | Record<string, string>,
    environment?: EnvVariable[] | Record<string, string>,
    local?: Record<string, string>,
    iterationData?: Record<string, unknown>,
  ) {
    this.globals = new TrackedScope(coerceToMap(globals));
    this.collection = new TrackedScope(coerceToMap(collection));
    this.environment = new TrackedScope(coerceToMap(environment));
    this.local = new Map(Object.entries(local ?? {}));
    this.rawData = new Map(Object.entries(iterationData ?? {}));
    this.data = new Map();
    for (const [k, v] of this.rawData) {
      this.data.set(k, stringifyScriptValue(v));
    }
  }

  /** All layers merged; narrower scopes win: globals < collection < environment < data < local. */
  mergedRecord(): Record<string, string> {
    return {
      ...this.globals.toObject(),
      ...this.collection.toObject(),
      ...this.environment.toObject(),
      ...mapToRecord(this.data),
      ...mapToRecord(this.local),
    };
  }

  iterationDataApi() {
    const toObject = (): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const [k, v] of this.rawData) out[k] = v;
      return out;
    };
    return {
      get: (key: string): unknown => this.rawData.get(String(key)),
      has: (key: string): boolean => this.rawData.has(String(key)),
      unset: (key: string): void => {
        const k = String(key);
        this.rawData.delete(k);
        this.data.delete(k);
      },
      toObject,
      toJSON: toObject,
      replaceIn: (template: string) => this.replaceIn(String(template ?? "")),
    };
  }

  replaceIn(input: string): string {
    return interpolateString(String(input ?? ""), this.mergedRecord());
  }

  variablesApi() {
    const replaceIn = (s: string) => this.replaceIn(s);
    return {
      get: (key: string): string | undefined => {
        const k = String(key);
        if (this.local.has(k)) return this.local.get(k);
        if (this.data.has(k)) return this.data.get(k);
        if (this.environment.has(k)) return this.environment.get(k);
        if (this.collection.has(k)) return this.collection.get(k);
        if (this.globals.has(k)) return this.globals.get(k);
        return undefined;
      },
      has: (key: string): boolean => {
        const k = String(key);
        return (
          this.local.has(k) ||
          this.data.has(k) ||
          this.environment.has(k) ||
          this.collection.has(k) ||
          this.globals.has(k)
        );
      },
      set: (key: string, value: unknown): void => {
        this.local.set(String(key), stringifyScriptValue(value));
      },
      unset: (key: string): void => {
        this.local.delete(String(key));
      },
      clear: (): void => {
        this.local.clear();
      },
      toObject: (): Record<string, string> => this.mergedRecord(),
      replaceIn,
    };
  }

  mutationsBundle(): VariableMutationsBundle {
    return {
      globals: this.globals.mutations(),
      collection: this.collection.mutations(),
      environment: this.environment.mutations(),
    };
  }
}

// ---------------------------------------------------------------------------
// Console Value Formatting
// ---------------------------------------------------------------------------

function safeSerializeValue(value: unknown, pretty: boolean): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "undefined";
  if (value === null) return "null";
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (typeof value === "bigint") return `${value.toString()}n`;
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "function") {
    return `[Function: ${value.name || "anonymous"}]`;
  }
  if (value instanceof Error) {
    return value.stack ? `${value.name}: ${value.message}\n${value.stack}` : `${value.name}: ${value.message}`;
  }
  if (value instanceof RegExp) return value.toString();
  if (value instanceof Date) return value.toISOString();

  try {
    const seen = new WeakSet<object>();
    return JSON.stringify(
      value,
      (_key, v: unknown) => {
        if (typeof v === "bigint") return `${v.toString()}n`;
        if (typeof v === "function") {
          return `[Function: ${v.name || "anonymous"}]`;
        }
        if (v instanceof Error) {
          return { name: v.name, message: v.message };
        }
        if (v instanceof RegExp) return v.toString();
        if (v instanceof Map) {
          return Object.fromEntries(v.entries());
        }
        if (v instanceof Set) {
          return Array.from(v.values());
        }
        if (typeof v === "object" && v !== null) {
          if (seen.has(v)) return "[Circular]";
          seen.add(v);
        }
        return v;
      },
      pretty ? 2 : undefined,
    );
  } catch {
    return String(value);
  }
}

function formatConsoleArgs(args: unknown[]): { summary: string; details: string[] } {
  if (args.length === 0) {
    return { summary: "", details: [] };
  }
  const summaryParts = args.map((a) => safeSerializeValue(a, false));
  const fullSummary = summaryParts.join(" ");
  const hasComplex = args.some(
    (a) =>
      (typeof a === "object" && a !== null) ||
      (typeof a === "string" && a.includes("\n")),
  );
  const details = hasComplex
    ? args.map((a) => safeSerializeValue(a, true))
    : [];
  const summary =
    fullSummary.length > 260 ? `${fullSummary.slice(0, 257)}...` : fullSummary;
  return { summary, details };
}

function createScriptConsole(
  source: ScriptSourceInfo,
  onEntry?: (entry: ConsoleEntry) => void,
  onClear?: () => void,
) {
  function emit(level: ConsoleLogLevel, args: unknown[]) {
    if (!onEntry) return;
    const { summary, details } = formatConsoleArgs(args);
    onEntry({
      kind: "log",
      id: createId("clog"),
      timestamp: Date.now(),
      level,
      summary,
      details,
      source,
    });
  }

  return {
    log: (...args: unknown[]) => emit("log", args),
    info: (...args: unknown[]) => emit("info", args),
    warn: (...args: unknown[]) => emit("warn", args),
    error: (...args: unknown[]) => emit("error", args),
    debug: (...args: unknown[]) => emit("debug", args),
    dir: (value: unknown) => emit("log", [value]),
    clear: () => onClear?.(),
  };
}

// ---------------------------------------------------------------------------
// Postman `pm.request` Wrapper
// ---------------------------------------------------------------------------

function normalizeHeaderInput(
  input: unknown,
  valueArg?: unknown,
): { key: string; value: string; disabled?: boolean } | null {
  if (typeof input === "string") {
    if (valueArg !== undefined) {
      return { key: input.trim(), value: String(valueArg) };
    }
    const idx = input.indexOf(":");
    if (idx > 0) {
      return {
        key: input.slice(0, idx).trim(),
        value: input.slice(idx + 1).trim(),
      };
    }
    return null;
  }
  if (input && typeof input === "object") {
    const obj = input as { key?: unknown; name?: unknown; value?: unknown; disabled?: unknown };
    const k = String(obj.key ?? obj.name ?? "").trim();
    if (!k) return null;
    return {
      key: k,
      value: obj.value === undefined || obj.value === null ? "" : String(obj.value),
      disabled: obj.disabled === true,
    };
  }
  return null;
}

function createHeaderListWrapper(
  getRows: () => { key: string; value: string; enabled: boolean }[],
  setRows: (next: { key: string; value: string; enabled: boolean }[]) => void,
) {
  return {
    get(key: string): string | undefined {
      const lower = String(key).toLowerCase();
      const found = getRows().find(
        (h) => h.enabled && h.key.trim().toLowerCase() === lower,
      );
      return found?.value;
    },
    has(key: string): boolean {
      const lower = String(key).toLowerCase();
      return getRows().some(
        (h) => h.enabled && h.key.trim().toLowerCase() === lower,
      );
    },
    add(header: unknown, value?: unknown): void {
      const parsed = normalizeHeaderInput(header, value);
      if (!parsed) return;
      const rows = getRows();
      setRows([
        ...rows,
        { key: parsed.key, value: parsed.value, enabled: !parsed.disabled },
      ]);
    },
    upsert(header: unknown, value?: unknown): void {
      const parsed = normalizeHeaderInput(header, value);
      if (!parsed) return;
      const lower = parsed.key.toLowerCase();
      const rows = getRows();
      const idx = rows.findIndex((h) => h.key.trim().toLowerCase() === lower);
      if (idx >= 0) {
        const next = rows.slice();
        next[idx] = {
          key: parsed.key,
          value: parsed.value,
          enabled: !parsed.disabled,
        };
        setRows(next);
      } else {
        setRows([
          ...rows,
          { key: parsed.key, value: parsed.value, enabled: !parsed.disabled },
        ]);
      }
    },
    remove(key: string): void {
      const lower = String(key).toLowerCase();
      setRows(getRows().filter((h) => h.key.trim().toLowerCase() !== lower));
    },
    all(): { key: string; value: string; disabled?: boolean }[] {
      return getRows().map((h) => ({
        key: h.key,
        value: h.value,
        ...(h.enabled ? {} : { disabled: true }),
      }));
    },
    each(cb: (h: { key: string; value: string; disabled?: boolean }, idx: number) => void): void {
      const list = getRows();
      list.forEach((h, i) => {
        cb({ key: h.key, value: h.value, ...(h.enabled ? {} : { disabled: true }) }, i);
      });
    },
    toObject(): Record<string, string> {
      const out: Record<string, string> = {};
      for (const h of getRows()) {
        if (h.enabled && h.key.trim()) {
          out[h.key.trim()] = h.value;
        }
      }
      return out;
    },
    count(): number {
      return getRows().length;
    },
  };
}

function createPmUrl(draft: RequestDraft) {
  function splitUrl(raw: string) {
    const hashIdx = raw.indexOf("#");
    const hash = hashIdx >= 0 ? raw.slice(hashIdx + 1) : "";
    const noHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
    const qIdx = noHash.indexOf("?");
    const queryStr = qIdx >= 0 ? noHash.slice(qIdx + 1) : "";
    const beforeQuery = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
    const protoMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(beforeQuery);
    const protocol = protoMatch ? protoMatch[1] : "";
    const afterProto = protoMatch
      ? beforeQuery.slice(protoMatch[0].length)
      : beforeQuery;
    const slashIdx = afterProto.indexOf("/");
    const hostPort = slashIdx >= 0 ? afterProto.slice(0, slashIdx) : afterProto;
    const path = slashIdx >= 0 ? afterProto.slice(slashIdx) : "/";
    return { protocol, hostPort, path, queryStr, hash };
  }

  const query = {
    get(key: string): string | undefined {
      const found = draft.params.find((p) => p.enabled && p.key === key);
      return found?.value;
    },
    has(key: string): boolean {
      return draft.params.some((p) => p.enabled && p.key === key);
    },
    add(param: { key: string; value?: string; disabled?: boolean } | string): void {
      if (typeof param === "string") {
        const idx = param.indexOf("=");
        const k = idx >= 0 ? param.slice(0, idx) : param;
        const v = idx >= 0 ? param.slice(idx + 1) : "";
        draft.params.push(createKeyValueRow(k, v, true));
      } else if (param && typeof param === "object" && param.key !== undefined) {
        draft.params.push(
          createKeyValueRow(
            String(param.key),
            param.value === undefined ? "" : String(param.value),
            param.disabled !== true,
          ),
        );
      }
      draft.url = applyQueryParamsToUrl(draft.url, draft.params);
    },
    upsert(param: { key: string; value?: string; disabled?: boolean }): void {
      if (!param || typeof param !== "object" || param.key === undefined) return;
      const k = String(param.key);
      const v = param.value === undefined ? "" : String(param.value);
      const idx = draft.params.findIndex((p) => p.key === k);
      if (idx >= 0) {
        draft.params[idx] = {
          ...draft.params[idx],
          key: k,
          value: v,
          enabled: param.disabled !== true,
        };
      } else {
        draft.params.push(createKeyValueRow(k, v, param.disabled !== true));
      }
      draft.url = applyQueryParamsToUrl(draft.url, draft.params);
    },
    remove(key: string): void {
      draft.params = draft.params.filter((p) => p.key !== key);
      draft.url = applyQueryParamsToUrl(draft.url, draft.params);
    },
    all(): { key: string; value: string; disabled?: boolean }[] {
      return draft.params.map((p) => ({
        key: p.key,
        value: p.value,
        ...(p.enabled ? {} : { disabled: true }),
      }));
    },
    toObject(): Record<string, string> {
      const out: Record<string, string> = {};
      for (const p of draft.params) {
        if (p.enabled && p.key) out[p.key] = p.value;
      }
      return out;
    },
  };

  return {
    query,
    get protocol() {
      return splitUrl(draft.url).protocol;
    },
    get host() {
      return splitUrl(draft.url).hostPort.split(":")[0]?.split(".") ?? [];
    },
    getHost: () => splitUrl(draft.url).hostPort,
    getPath: () => splitUrl(draft.url).path,
    getQueryString: () => splitUrl(draft.url).queryStr,
    getPathWithQuery: () => {
      const parts = splitUrl(draft.url);
      return parts.queryStr ? `${parts.path}?${parts.queryStr}` : parts.path;
    },
    toString: () => draft.url,
    update(newUrl: string) {
      draft.url = String(newUrl);
      draft.params = parseQueryParamsFromUrl(draft.url, draft.params);
    },
  };
}

function createPmRequest(draft: RequestDraft) {
  const pmUrl = createPmUrl(draft);
  const headersApi = createHeaderListWrapper(
    () => draft.headers,
    (next) => {
      draft.headers = next.map((h, i) => ({
        id: draft.headers[i]?.id ?? createId("kv"),
        key: h.key,
        value: h.value,
        enabled: h.enabled,
      }));
    },
  );

  const bodyApi = {
    get mode() {
      return draft.body.mode;
    },
    get raw() {
      return draft.body.raw;
    },
    set raw(val: string) {
      draft.body.mode = "raw";
      draft.body.raw = String(val ?? "");
    },
    get urlencoded() {
      return draft.body.urlencoded.map((r) => ({
        key: r.key,
        value: r.value,
        ...(r.enabled ? {} : { disabled: true }),
      }));
    },
    get formdata() {
      return draft.body.formdata.map((r) => ({
        key: r.key,
        value: r.value,
        type: r.type,
        ...(r.enabled ? {} : { disabled: true }),
      }));
    },
    toString(): string {
      if (draft.body.mode === "raw") return draft.body.raw;
      if (draft.body.mode === "urlencoded") {
        const sp = new URLSearchParams();
        for (const r of draft.body.urlencoded) {
          if (r.enabled) sp.append(r.key, r.value);
        }
        return sp.toString();
      }
      if (draft.body.mode === "formdata") {
        return JSON.stringify(
          draft.body.formdata.filter((r) => r.enabled).map((r) => ({
            key: r.key,
            value: r.value,
            type: r.type,
          })),
        );
      }
      return "";
    },
    update(next: unknown): void {
      if (typeof next === "string") {
        draft.body.mode = "raw";
        draft.body.raw = next;
        return;
      }
      if (!next || typeof next !== "object") return;
      const obj = next as {
        mode?: string;
        raw?: string;
        options?: { raw?: { language?: string } };
        urlencoded?: { key: string; value?: string; disabled?: boolean }[];
      };
      if (obj.mode === "none") {
        draft.body.mode = "none";
      } else if (obj.mode === "raw" || (obj.mode === undefined && typeof obj.raw === "string")) {
        draft.body.mode = "raw";
        if (typeof obj.raw === "string") draft.body.raw = obj.raw;
        const lang = obj.options?.raw?.language?.toLowerCase();
        if (lang === "json" || lang === "text" || lang === "xml" || lang === "html") {
          draft.body.rawLanguage = lang as RawBodyLanguage;
        }
      } else if (obj.mode === "urlencoded" && Array.isArray(obj.urlencoded)) {
        draft.body.mode = "urlencoded";
        draft.body.urlencoded = obj.urlencoded.map((r) =>
          createKeyValueRow(
            String(r.key ?? ""),
            String(r.value ?? ""),
            r.disabled !== true,
          ),
        );
      }
    },
  };

  return {
    get name() {
      return draft.name;
    },
    get method(): HttpMethod {
      return draft.method;
    },
    set method(value: string) {
      const upper = String(value).trim().toUpperCase();
      if (VALID_METHODS.has(upper)) {
        draft.method = upper as HttpMethod;
      }
    },
    get url() {
      return pmUrl;
    },
    set url(value: unknown) {
      if (typeof value === "string") {
        pmUrl.update(value);
      }
    },
    headers: headersApi,
    body: bodyApi,
    get auth() {
      return { ...draft.auth };
    },
    addHeader(header: unknown, value?: unknown) {
      headersApi.add(header, value);
    },
    removeHeader(key: string) {
      headersApi.remove(key);
    },
    toJSON() {
      return {
        name: draft.name,
        method: draft.method,
        url: draft.url,
        headers: headersApi.all(),
        body: bodyApi.toString(),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Postman `pm.response` Wrapper
// ---------------------------------------------------------------------------

function createPmResponse(response: HttpResponseData) {
  const headersApi = {
    get(name: string): string | undefined {
      const lower = String(name).toLowerCase();
      return response.headers.find((h) => h.name.toLowerCase() === lower)?.value;
    },
    has(name: string): boolean {
      const lower = String(name).toLowerCase();
      return response.headers.some((h) => h.name.toLowerCase() === lower);
    },
    all(): { key: string; value: string }[] {
      return response.headers.map((h) => ({ key: h.name, value: h.value }));
    },
    each(cb: (h: { key: string; value: string }, i: number) => void) {
      response.headers.forEach((h, i) => cb({ key: h.name, value: h.value }, i));
    },
    toObject(): Record<string, string> {
      const out: Record<string, string> = {};
      for (const h of response.headers) {
        out[h.name] = h.value;
      }
      return out;
    },
    count: () => response.headers.length,
  };

  const cookiesApi = {
    get(name: string): string | undefined {
      return response.cookies.find((c) => c.name === name)?.value;
    },
    has(name: string): boolean {
      return response.cookies.some((c) => c.name === name);
    },
    one(name: string) {
      return response.cookies.find((c) => c.name === name);
    },
    all() {
      return response.cookies.map((c) => ({ ...c }));
    },
    toObject(): Record<string, string> {
      const out: Record<string, string> = {};
      for (const c of response.cookies) {
        out[c.name] = c.value;
      }
      return out;
    },
  };

  let cachedJson: unknown;
  let hasCachedJson = false;
  let jsonParseErr: unknown = null;

  function json(): unknown {
    if (!hasCachedJson) {
      try {
        cachedJson = JSON.parse(response.bodyText);
        jsonParseErr = null;
      } catch (err) {
        jsonParseErr = err;
        cachedJson = undefined;
      }
      hasCachedJson = true;
    }
    if (jsonParseErr) throw jsonParseErr;
    return cachedJson;
  }

  const headerSize = response.headers.reduce(
    (sum, h) => sum + h.name.length + h.value.length + 4,
    0,
  );

  return {
    code: response.status,
    statusCode: response.status,
    status: response.statusText,
    reason: () => response.statusText,
    headers: headersApi,
    cookies: cookiesApi,
    responseTime: response.elapsedMs,
    responseSize: response.sizeBytes,
    size: () => ({
      body: response.sizeBytes,
      header: headerSize,
      total: response.sizeBytes + headerSize,
    }),
    text: () => response.bodyText,
    json,
    dataURI: () => {
      const ct = response.contentType || "text/plain";
      return `data:${ct};charset=utf-8,${encodeURIComponent(response.bodyText)}`;
    },
    to: createResponseToAssertion(response),
  };
}

// ---------------------------------------------------------------------------
// `pm.sendRequest` Builder
// ---------------------------------------------------------------------------

function buildDraftFromSendRequestArg(arg: unknown): RequestDraft {
  const base = cloneRequestDraft({
    name: "pm.sendRequest",
    method: "GET",
    url: "",
    params: [],
    headers: [],
    cookies: [],
    auth: {
      type: "none",
      bearerToken: "",
      basicUsername: "",
      basicPassword: "",
      apiKeyName: "X-API-Key",
      apiKeyValue: "",
      apiKeyIn: "header",
    },
    body: {
      mode: "none",
      rawLanguage: "json",
      raw: "",
      urlencoded: [],
      formdata: [],
    },
    settings: { timeoutMs: 15000, followRedirects: true },
    scripts: { preRequest: "", postResponse: "" },
  });

  if (typeof arg === "string") {
    base.url = arg;
    base.params = parseQueryParamsFromUrl(arg);
    return base;
  }

  if (!arg || typeof arg !== "object") {
    throw new Error("pm.sendRequest expects a URL string or request object.");
  }

  const obj = arg as {
    url?: unknown;
    method?: unknown;
    header?: unknown;
    headers?: unknown;
    body?: unknown;
  };

  if (typeof obj.url === "string") {
    base.url = obj.url;
  } else if (obj.url && typeof obj.url === "object") {
    const rawUrl = (obj.url as { raw?: unknown }).raw;
    if (typeof rawUrl === "string") base.url = rawUrl;
  }
  base.params = parseQueryParamsFromUrl(base.url);

  if (typeof obj.method === "string") {
    const upper = obj.method.trim().toUpperCase();
    if (VALID_METHODS.has(upper)) {
      base.method = upper as HttpMethod;
    }
  }

  const rawHeaders = obj.header ?? obj.headers;
  if (Array.isArray(rawHeaders)) {
    for (const h of rawHeaders) {
      const parsed = normalizeHeaderInput(h);
      if (parsed) {
        base.headers.push(createKeyValueRow(parsed.key, parsed.value, !parsed.disabled));
      }
    }
  } else if (rawHeaders && typeof rawHeaders === "object") {
    for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
      base.headers.push(createKeyValueRow(k, String(v ?? ""), true));
    }
  }

  if (typeof obj.body === "string") {
    base.body.mode = "raw";
    base.body.rawLanguage = "text";
    base.body.raw = obj.body;
  } else if (obj.body && typeof obj.body === "object") {
    const b = obj.body as {
      mode?: unknown;
      raw?: unknown;
      urlencoded?: unknown;
      options?: { raw?: { language?: unknown } };
    };
    if (b.mode === "raw" || (b.mode === undefined && typeof b.raw === "string")) {
      base.body.mode = "raw";
      base.body.raw = typeof b.raw === "string" ? b.raw : "";
      const lang =
        typeof b.options?.raw?.language === "string"
          ? b.options.raw.language.toLowerCase()
          : "";
      if (lang === "json" || lang === "text" || lang === "xml" || lang === "html") {
        base.body.rawLanguage = lang as RawBodyLanguage;
      } else if (base.body.raw.trim().startsWith("{") || base.body.raw.trim().startsWith("[")) {
        base.body.rawLanguage = "json";
      } else {
        base.body.rawLanguage = "text";
      }
    } else if (b.mode === "urlencoded" && Array.isArray(b.urlencoded)) {
      base.body.mode = "urlencoded";
      base.body.urlencoded = b.urlencoded
        .filter((e): e is { key?: unknown; value?: unknown; disabled?: unknown } =>
          Boolean(e && typeof e === "object"),
        )
        .map((e) =>
          createKeyValueRow(
            String(e.key ?? ""),
            String(e.value ?? ""),
            e.disabled !== true,
          ),
        );
    }
  }

  return base;
}

// ---------------------------------------------------------------------------
// Single-Script Sandbox Execution
// ---------------------------------------------------------------------------

function makeScriptErrorEntry(
  err: unknown,
  source: ScriptSourceInfo,
): ScriptErrorEntry {
  const message =
    err instanceof Error && err.message
      ? err.message
      : String(err) || "Script execution failed.";
  const stack = err instanceof Error && err.stack ? err.stack : undefined;
  return {
    id: createId("serr"),
    message,
    ...(stack ? { stack } : {}),
    source,
  };
}

interface RunSingleScriptParams {
  entry: ScriptChainEntry;
  vars: ScriptVariableContext;
  workingDraft: RequestDraft;
  response?: HttpResponseData;
  testResults: TestAssertionResult[];
  scriptErrors: ScriptErrorEntry[];
  info: ScriptExecutionInfo;
  control: ExecutionControl;
  maxSteps?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  timeoutMs: number;
  onConsoleEntry?: (entry: ConsoleEntry) => void;
  onConsoleClear?: () => void;
}

// The console keeps up to 500 entries and renders bodies as plain text, so it
// only holds a preview of each response body.
const MAX_CONSOLE_BODY_CHARS = 65536;

function truncateConsoleBody(text: string): string {
  if (text.length <= MAX_CONSOLE_BODY_CHARS) return text;
  return `${text.slice(0, MAX_CONSOLE_BODY_CHARS)}\n… [truncated ${text.length - MAX_CONSOLE_BODY_CHARS} chars]`;
}

function emitNetworkEntry(
  onConsoleEntry: ((entry: ConsoleEntry) => void) | undefined,
  origin: "request" | "sendRequest",
  result: ExecuteHttpResult,
  fallbackMethod: HttpMethod,
  source?: ScriptSourceInfo,
): void {
  if (!onConsoleEntry) return;
  const entry: ConsoleNetworkEntry = result.ok
    ? {
        kind: "network",
        id: createId("cnet"),
        timestamp: result.response.timestamp || Date.now(),
        origin,
        method: result.sentRequest.method,
        url: result.resolvedUrl,
        finalUrl: result.response.finalUrl,
        redirected: result.response.redirected,
        status: result.response.status,
        statusText: result.response.statusText,
        elapsedMs: result.response.elapsedMs,
        sizeBytes: result.response.sizeBytes,
        requestHeaders: result.sentRequest.headers,
        requestBody: result.sentRequest.bodyPreview,
        responseHeaders: result.response.headers,
        responseBody: truncateConsoleBody(result.response.bodyText),
        ...(source ? { source } : {}),
      }
    : {
        kind: "network",
        id: createId("cnet"),
        timestamp: result.error.timestamp || Date.now(),
        origin,
        method: result.sentRequest?.method ?? fallbackMethod,
        url: result.resolvedUrl,
        status: null,
        statusText: result.error.kind,
        elapsedMs: result.error.elapsedMs,
        sizeBytes: 0,
        errorMessage: result.error.message,
        requestHeaders: result.sentRequest?.headers ?? [],
        requestBody: result.sentRequest?.bodyPreview ?? "",
        responseHeaders: [],
        responseBody: "",
        ...(source ? { source } : {}),
      };
  onConsoleEntry(entry);
}

async function runSingleScript(params: RunSingleScriptParams): Promise<void> {
  const {
    entry,
    vars,
    workingDraft,
    response,
    testResults,
    scriptErrors,
    info,
    control,
    maxSteps,
    signal,
    fetchImpl,
    timeoutMs,
    onConsoleEntry,
    onConsoleClear,
  } = params;

  const trimmed = entry.code.trim();
  if (!trimmed) return;
  if (signal?.aborted) return;

  const source = entry.source;
  const pendingAsyncTasks: Promise<unknown>[] = [];
  const activeTimers = new Set<number>();
  const timerResolvers = new Map<number, () => void>();

  const scriptAbortCtrl = new AbortController();
  const onParentAbort = () => scriptAbortCtrl.abort();
  signal?.addEventListener("abort", onParentAbort);

  const timeoutTimer = setTimeout(() => {
    scriptAbortCtrl.abort();
  }, timeoutMs);

  const expectFn = createExpect();
  const pmRequest = createPmRequest(workingDraft);
  const pmResponse = response ? createPmResponse(response) : undefined;
  const scriptConsole = createScriptConsole(source, onConsoleEntry, onConsoleClear);

  const recordScriptError = (err: unknown) => {
    const errEntry = makeScriptErrorEntry(err, source);
    scriptErrors.push(errEntry);
    onConsoleEntry?.({
      kind: "scriptError",
      id: createId("cserr"),
      timestamp: Date.now(),
      message: errEntry.message,
      ...(errEntry.stack ? { stack: errEntry.stack } : {}),
      source,
    });
  };

  function trackTask<T>(promise: Promise<T>): Promise<T> {
    pendingAsyncTasks.push(
      promise.catch(() => undefined),
    );
    return promise;
  }

  function pmTest(name: string, fn: () => unknown): void {
    const testName = String(name ?? "Unnamed test");
    const t0 = performance.now();
    try {
      const ret = fn();
      if (ret && typeof (ret as PromiseLike<unknown>).then === "function") {
        const asyncCheck = Promise.resolve(ret).then(
          () => {
            testResults.push({
              id: createId("tst"),
              name: testName,
              passed: true,
              durationMs: Math.max(0, Math.round(performance.now() - t0)),
              source,
            });
          },
          (err: unknown) => {
            testResults.push({
              id: createId("tst"),
              name: testName,
              passed: false,
              error: err instanceof Error ? err.message : String(err),
              durationMs: Math.max(0, Math.round(performance.now() - t0)),
              source,
            });
          },
        );
        trackTask(asyncCheck);
      } else {
        testResults.push({
          id: createId("tst"),
          name: testName,
          passed: true,
          durationMs: Math.max(0, Math.round(performance.now() - t0)),
          source,
        });
      }
    } catch (err) {
      testResults.push({
        id: createId("tst"),
        name: testName,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
        durationMs: Math.max(0, Math.round(performance.now() - t0)),
        source,
      });
    }
  }

  pmTest.skip = (name: string, _fn?: () => unknown): void => {
    testResults.push({
      id: createId("tst"),
      name: String(name ?? "Unnamed test"),
      passed: true,
      skipped: true,
      durationMs: 0,
      source,
    });
  };

  const pmSendRequest = (
    reqArg: unknown,
    callback?: (err: Error | null, res?: ReturnType<typeof createPmResponse>) => void,
  ): Promise<ReturnType<typeof createPmResponse>> => {
    const task = (async () => {
      const subDraft = buildDraftFromSendRequestArg(reqArg);
      const result = await executeHttpRequest(subDraft, {
        variables: vars.mergedRecord(),
        signal: scriptAbortCtrl.signal,
        fetchImpl,
      });
      emitNetworkEntry(onConsoleEntry, "sendRequest", result, subDraft.method, source);

      if (!result.ok) {
        const err = new Error(result.error.message);
        if (typeof callback === "function") {
          try {
            callback(err, undefined);
          } catch (cbErr) {
            recordScriptError(cbErr);
          }
        }
        throw err;
      }

      const wrapped = createPmResponse(result.response);
      if (typeof callback === "function") {
        try {
          callback(null, wrapped);
        } catch (cbErr) {
          recordScriptError(cbErr);
        }
      }
      return wrapped;
    })();

    // When caller uses callback style, prevent unhandled rejection noise
    if (typeof callback === "function") {
      trackTask(task);
      return task.catch(() => undefined as unknown as ReturnType<typeof createPmResponse>);
    }
    return trackTask(task);
  };

  const setNextRequest = (target?: unknown): void => {
    control.nextRequest =
      target === null || target === undefined ? null : String(target);
  };
  const location = Object.assign([...(info.location ?? [])], {
    current: source.name,
  });
  const pmExecution = {
    setNextRequest,
    skipRequest: (): void => {
      if (source.phase !== "prerequest") {
        throw new Error("pm.execution.skipRequest() can only be called from a pre-request script.");
      }
      control.skipRequest = true;
    },
    location,
  };

  const legacyTests: Record<string, unknown> = {};
  const legacyPostman = {
    getEnvironmentVariable: (k: string) => vars.environment.get(k),
    setEnvironmentVariable: (k: string, v: unknown) => vars.environment.set(k, v),
    clearEnvironmentVariable: (k: string) => vars.environment.unset(k),
    getGlobalVariable: (k: string) => vars.globals.get(k),
    setGlobalVariable: (k: string, v: unknown) => vars.globals.set(k, v),
    clearGlobalVariable: (k: string) => vars.globals.unset(k),
    setNextRequest,
  };

  const replaceIn = (s: string) => vars.replaceIn(s);
  const pm = {
    globals: vars.globals.toApi(replaceIn),
    collectionVariables: vars.collection.toApi(replaceIn),
    environment: vars.environment.toApi(replaceIn),
    variables: vars.variablesApi(),
    request: pmRequest,
    response: pmResponse,
    cookies: pmResponse?.cookies,
    info: {
      eventName: source.phase,
      requestName: workingDraft.name,
      requestId: info.requestId ?? source.scopeId ?? "",
      iteration: info.iteration ?? 0,
      iterationCount: info.iterationCount ?? 1,
    },
    iterationData: vars.iterationDataApi(),
    execution: pmExecution,
    expect: expectFn,
    test: pmTest,
    sendRequest: pmSendRequest,
  };

  const sandboxRequire = (mod: string) => {
    const normalized = String(mod).trim().toLowerCase();
    if (normalized === "crypto-js" || normalized === "cryptojs") {
      return CryptoJS;
    }
    if (normalized === "chai") {
      return { expect: expectFn };
    }
    throw new Error(`Module "${mod}" is not available in Rustman script sandbox.`);
  };

  const safeSetTimeout = (fn: () => unknown, ms = 0): number => {
    const clamped = Math.max(0, Math.min(timeoutMs, Number(ms) || 0));
    let timerId = 0;
    const p = new Promise<void>((resolve) => {
      timerId = setTimeout(() => {
        activeTimers.delete(timerId);
        timerResolvers.delete(timerId);
        if (!scriptAbortCtrl.signal.aborted) {
          try {
            const ret = fn();
            if (ret && typeof (ret as PromiseLike<unknown>).then === "function") {
              Promise.resolve(ret).then(
                () => resolve(),
                (err) => {
                  recordScriptError(err);
                  resolve();
                },
              );
              return;
            }
          } catch (err) {
            recordScriptError(err);
          }
        }
        resolve();
      }, clamped);
      activeTimers.add(timerId);
      timerResolvers.set(timerId, resolve);
    });
    trackTask(p);
    return timerId;
  };

  const safeClearTimeout = (id: number) => {
    if (activeTimers.has(id)) {
      clearTimeout(id);
      activeTimers.delete(id);
      // Settle the timer's tracked promise, or the script would wait for its timeout.
      timerResolvers.get(id)?.();
      timerResolvers.delete(id);
    }
  };

  const safeAtob = (s: string) => atob(String(s));
  const safeBtoa = (s: string) => btoa(String(s));

  const legacyResponseHeaders = response ? pmResponse!.headers.toObject() : {};
  const legacyResponseCode = response
    ? { code: response.status, name: response.statusText }
    : undefined;

  const sandboxGlobals: Record<string, unknown> = {
    pm,
    console: scriptConsole,
    CryptoJS,
    require: sandboxRequire,
    atob: safeAtob,
    btoa: safeBtoa,
    setTimeout: safeSetTimeout,
    clearTimeout: safeClearTimeout,
    tests: legacyTests,
    postman: legacyPostman,
    data: vars.iterationDataApi().toObject(),
    iteration: info.iteration ?? 0,
    request: {
      name: workingDraft.name,
      method: workingDraft.method,
      url: workingDraft.url,
      headers: pmRequest.headers.toObject(),
      data: pmRequest.body.toString(),
    },
    responseBody: response?.bodyText ?? "",
    responseCode: legacyResponseCode,
    responseHeaders: legacyResponseHeaders,
    responseTime: response?.elapsedMs ?? 0,
    // Explicitly shadow host globals inside sandbox
    process: undefined,
    Storage: undefined,
    Clipboard: undefined,
    Picker: undefined,
    fetch: undefined,
    globalThis: undefined,
    window: undefined,
    self: undefined,
  };

  try {
    const execPromise = runSandboxedScript({
      code: trimmed,
      globals: sandboxGlobals,
      signal: scriptAbortCtrl.signal,
      ...(maxSteps !== undefined ? { maxSteps } : {}),
    });

    const timeoutPromise = new Promise<never>((_, reject) => {
      const onAbort = () => {
        reject(
          new Error(
            signal?.aborted
              ? "Script cancelled."
              : `Script timed out after ${timeoutMs} ms.`,
          ),
        );
      };
      if (scriptAbortCtrl.signal.aborted) {
        onAbort();
      } else {
        scriptAbortCtrl.signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    await Promise.race([
      (async () => {
        await execPromise;
        // Wait for any un-awaited pm.sendRequest / async pm.test / setTimeout callbacks
        let cursor = 0;
        while (cursor < pendingAsyncTasks.length) {
          const batch = pendingAsyncTasks.slice(cursor);
          cursor = pendingAsyncTasks.length;
          await Promise.all(batch);
        }
      })(),
      timeoutPromise,
    ]);

    // Convert legacy Postman `tests["name"] = condition` results
    for (const [name, passed] of Object.entries(legacyTests)) {
      const ok = Boolean(passed);
      testResults.push({
        id: createId("tst"),
        name,
        passed: ok,
        ...(ok ? {} : { error: `Expected legacy test "${name}" to be truthy` }),
        durationMs: 0,
        source,
      });
    }
  } catch (err) {
    recordScriptError(err);
  } finally {
    clearTimeout(timeoutTimer);
    signal?.removeEventListener("abort", onParentAbort);
    for (const id of activeTimers) {
      clearTimeout(id);
    }
    activeTimers.clear();
  }
}

// ---------------------------------------------------------------------------
// Declarative Assertions & Extractors
// ---------------------------------------------------------------------------

function writeScope(vars: ScriptVariableContext, scope: ExtractorRule["scope"], key: string, value: string): void {
  switch (scope) {
    case "local":
      vars.local.set(key, value);
      return;
    case "collection":
      vars.collection.set(key, value);
      return;
    case "global":
      vars.globals.set(key, value);
      return;
    default:
      vars.environment.set(key, value);
  }
}

function interpolateRule(rule: AssertionRule, vars: ScriptVariableContext): AssertionRule {
  return {
    ...rule,
    ...(rule.target !== undefined ? { target: vars.replaceIn(rule.target) } : {}),
    ...(rule.expected !== undefined ? { expected: vars.replaceIn(rule.expected) } : {}),
  };
}

async function runDeclarativeChecks(params: {
  draft: RequestDraft;
  assertions: AssertionRule[];
  extractors: ExtractorRule[];
  response: HttpResponseData;
  vars: ScriptVariableContext;
  testResults: TestAssertionResult[];
  info: ScriptExecutionInfo;
  evaluator: ChecksEvaluator | null;
  onConsoleEntry?: (entry: ConsoleEntry) => void;
}): Promise<void> {
  const assertions = params.assertions.filter((a) => a.enabled);
  const extractors = params.extractors.filter((e) => e.enabled && e.varName.trim().length > 0);
  if (assertions.length === 0 && extractors.length === 0) return;

  const source: ScriptSourceInfo = {
    scope: "request",
    name: params.draft.name || "Untitled Request",
    phase: "assertion",
    ...(params.info.requestId ? { scopeId: params.info.requestId } : {}),
  };
  const log = (level: ConsoleLogLevel, summary: string) =>
    params.onConsoleEntry?.({
      kind: "log",
      id: createId("clog"),
      timestamp: Date.now(),
      level,
      summary,
      details: [],
      source,
    });
  const started = performance.now();

  const applyExtractions = (outcomes: Awaited<ReturnType<typeof evaluateChecks>>["extractions"]) => {
    for (const rule of extractors) {
      const outcome = outcomes.find((o) => o.id === rule.id);
      const name = rule.varName.trim();
      if (outcome?.ok && outcome.value !== undefined) {
        writeScope(params.vars, rule.scope, name, outcome.value);
        log(outcome.message ? "warn" : "info", `Extracted ${name} = ${outcome.value}${outcome.message ? ` (${outcome.message})` : ""}`);
      } else {
        params.testResults.push({
          id: createId("tst"),
          name: `Extract ${name}`,
          passed: false,
          error: outcome?.message ?? "Nothing was extracted",
          durationMs: 0,
          source,
        });
      }
    }
  };

  try {
    // Assertions that name variables resolve them after extraction.
    const needsSecondPass =
      extractors.length > 0 &&
      assertions.some((a) => (a.target ?? "").includes("{{") || (a.expected ?? "").includes("{{"));
    let assertionOutcomes: Awaited<ReturnType<typeof evaluateChecks>>["assertions"];
    if (needsSecondPass) {
      const first = await evaluateChecks(params.evaluator, params.response, [], extractors);
      applyExtractions(first.extractions);
      const second = await evaluateChecks(
        params.evaluator,
        params.response,
        assertions.map((a) => interpolateRule(a, params.vars)),
        [],
      );
      assertionOutcomes = second.assertions;
    } else {
      const both = await evaluateChecks(
        params.evaluator,
        params.response,
        assertions.map((a) => interpolateRule(a, params.vars)),
        extractors,
      );
      applyExtractions(both.extractions);
      assertionOutcomes = both.assertions;
    }

    const durationMs = Math.max(0, Math.round(performance.now() - started));
    for (const rule of assertions) {
      const outcome = assertionOutcomes.find((o) => o.id === rule.id);
      params.testResults.push({
        id: createId("tst"),
        name: rule.name?.trim() || describeAssertion(rule),
        passed: Boolean(outcome?.passed),
        ...(outcome?.passed ? {} : { error: outcome?.message ?? "The assertion did not run" }),
        durationMs: assertions.length > 0 ? Math.round(durationMs / assertions.length) : 0,
        source,
      });
    }
  } catch (err) {
    params.testResults.push({
      id: createId("tst"),
      name: "Assertions",
      passed: false,
      error: err instanceof Error ? err.message : String(err),
      durationMs: 0,
      source,
    });
  }
}

// ---------------------------------------------------------------------------
// Workflow scripts and conditions (scenario blocks without a request)
// ---------------------------------------------------------------------------

const CONDITION_KEY = "__rustmanCondition";

export interface WorkflowScriptOptions {
  /** A script, or with `expression`, a JS expression whose truthiness is the result. */
  code: string;
  expression?: boolean;
  /** Shown as the script's source in test results and the console. */
  name: string;
  globals?: EnvVariable[] | Record<string, string>;
  collectionVariables?: EnvVariable[] | Record<string, string>;
  environmentVariables?: EnvVariable[] | Record<string, string>;
  localVariables?: Record<string, string>;
  iterationData?: Record<string, unknown>;
  /** `pm.response`: the last response of the run, read only. */
  response?: HttpResponseData | null;
  info?: ScriptExecutionInfo;
  maxScriptSteps?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  scriptTimeoutMs?: number;
  onConsoleEntry?: (entry: ConsoleEntry) => void;
  onConsoleClear?: () => void;
}

export interface WorkflowScriptResult {
  /** The expression's truthiness (expression mode, when it ran). */
  value?: boolean;
  testResults: TestAssertionResult[];
  scriptErrors: ScriptErrorEntry[];
  mutations: VariableMutationsBundle;
  localVariables: Record<string, string>;
}

/**
 * Runs a scenario's script block, or evaluates a block's JS condition, in
 * the scripts' sandbox with the pm API over the run's variables. Variable
 * writes come back as mutations, as a request's scripts' do.
 */
export async function runWorkflowScript(options: WorkflowScriptOptions): Promise<WorkflowScriptResult> {
  const vars = new ScriptVariableContext(
    options.globals,
    options.collectionVariables,
    options.environmentVariables,
    options.localVariables,
    options.iterationData,
  );
  const testResults: TestAssertionResult[] = [];
  const scriptErrors: ScriptErrorEntry[] = [];
  const code = options.expression
    ? `pm.variables.set(${JSON.stringify(CONDITION_KEY)}, String(Boolean((\n${options.code}\n))));`
    : options.code;
  await runSingleScript({
    entry: { source: { scope: "request", name: options.name, phase: "test" }, code },
    vars,
    workingDraft: createBlankRequestDraft({ name: options.name }),
    ...(options.response ? { response: options.response } : {}),
    testResults,
    scriptErrors,
    info: options.info ?? {},
    control: { skipRequest: false },
    maxSteps: options.maxScriptSteps,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.scriptTimeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS,
    onConsoleEntry: options.onConsoleEntry,
    onConsoleClear: options.onConsoleClear,
  });
  const localVariables = mapToRecord(vars.local);
  let value: boolean | undefined;
  if (options.expression) {
    if (Object.prototype.hasOwnProperty.call(localVariables, CONDITION_KEY)) {
      value = localVariables[CONDITION_KEY] === "true";
    }
    delete localVariables[CONDITION_KEY];
  }
  return {
    ...(value !== undefined ? { value } : {}),
    testResults,
    scriptErrors,
    mutations: vars.mutationsBundle(),
    localVariables,
  };
}

// ---------------------------------------------------------------------------
// Orchestrator: Pre-request -> HTTP -> Extract & assert -> Post-response
// ---------------------------------------------------------------------------

export function formatScriptSourceLabel(source: ScriptSourceInfo): string {
  if (source.phase === "assertion") return `Assertion · ${source.name}`;
  const phaseLabel = source.phase === "prerequest" ? "Pre" : "Post";
  const scopeLabel: Record<ScriptScopeKind, string> = {
    collection: "Collection",
    folder: "Folder",
    request: "Request",
  };
  return `${phaseLabel} · ${scopeLabel[source.scope]} (${source.name})`;
}

export async function executeRequestWithScripts(
  options: ExecuteWithScriptsOptions,
): Promise<ExecuteWithScriptsResult> {
  const timeoutMs = options.scriptTimeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS;
  const workingDraft = cloneRequestDraft(options.draft);
  const vars = new ScriptVariableContext(
    options.globals,
    options.collectionVariables,
    options.environmentVariables,
    options.localVariables,
    options.iterationData,
  );
  const testResults: TestAssertionResult[] = [];
  const scriptErrors: ScriptErrorEntry[] = [];
  const info: ScriptExecutionInfo = options.info ?? {};
  const control: ExecutionControl = { skipRequest: false };

  // Phase 1: Pre-request script chain (Collection -> Folders -> Request)
  for (const entry of options.preRequestChain) {
    if (options.signal?.aborted || control.skipRequest) break;
    await runSingleScript({
      entry,
      vars,
      workingDraft,
      testResults,
      scriptErrors,
      info,
      control,
      maxSteps: options.maxScriptSteps,
      signal: options.signal,
      fetchImpl: options.fetchImpl,
      timeoutMs,
      onConsoleEntry: options.onConsoleEntry,
      onConsoleClear: options.onConsoleClear,
    });
  }

  if (control.skipRequest) {
    const skippedVariables = vars.mergedRecord();
    return {
      httpResult: {
        ok: false,
        resolvedUrl: interpolateString(workingDraft.url, skippedVariables),
        error: {
          kind: "skipped",
          message: "Request skipped by pm.execution.skipRequest().",
          elapsedMs: 0,
          timestamp: Date.now(),
        },
      },
      workingDraft,
      testResults,
      scriptErrors,
      mutations: vars.mutationsBundle(),
      finalVariables: skippedVariables,
      localVariables: mapToRecord(vars.local),
      control,
    };
  }

  // Phase 2: Execute HTTP request with mutated draft & updated layered variables
  const finalVariables = vars.mergedRecord();
  const httpResult = await executeHttpRequest(workingDraft, {
    variables: finalVariables,
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    ...(options.authRuntime ? { auth: options.authRuntime } : {}),
  });

  emitNetworkEntry(
    options.onConsoleEntry,
    "request",
    httpResult,
    workingDraft.method,
  );

  // Phase 3: Extractors, then assertions (they may use what was extracted)
  if (httpResult.ok && !options.signal?.aborted) {
    await runDeclarativeChecks({
      draft: workingDraft,
      assertions: [...(workingDraft.assertions ?? []), ...(options.additionalAssertions ?? [])],
      extractors: [...(workingDraft.extractors ?? []), ...(options.additionalExtractors ?? [])],
      response: httpResult.response,
      vars,
      testResults,
      info,
      evaluator: options.checks !== undefined ? options.checks : detectNativeChecks(),
      onConsoleEntry: options.onConsoleEntry,
    });
  }

  // Phase 4: Post-response script chain (only when a response was received)
  if (httpResult.ok && !options.signal?.aborted) {
    for (const entry of options.postResponseChain) {
      if (options.signal?.aborted) break;
      await runSingleScript({
        entry,
        vars,
        workingDraft,
        response: httpResult.response,
        testResults,
        scriptErrors,
        info,
        control,
        maxSteps: options.maxScriptSteps,
        signal: options.signal,
        fetchImpl: options.fetchImpl,
        timeoutMs,
        onConsoleEntry: options.onConsoleEntry,
        onConsoleClear: options.onConsoleClear,
      });
    }
  }

  return {
    httpResult,
    workingDraft,
    testResults,
    scriptErrors,
    mutations: vars.mutationsBundle(),
    finalVariables: vars.mergedRecord(),
    localVariables: mapToRecord(vars.local),
    control,
  };
}
