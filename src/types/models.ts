/**
 * Shared domain models and factory helpers for Rustman.
 * Frozen Phase-1 contract: all modules import canonical types from here.
 */

export type HttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "OPTIONS";

export const HTTP_METHODS: readonly HttpMethod[] = [
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
] as const;

export interface KeyValueRow {
  id: string;
  key: string;
  value: string;
  enabled: boolean;
  description?: string;
}

export type FormDataFieldType = "text" | "file";

export interface FormDataRow {
  id: string;
  key: string;
  value: string;
  type: FormDataFieldType;
  enabled: boolean;
  fileName?: string;
  /** In-memory File handle picked via Picker.pickFiles (not persisted to JSON). */
  file?: File | null;
}

export type AuthType = "none" | "bearer" | "basic" | "apikey";
export type ApiKeyLocation = "header" | "query";

export interface AuthConfig {
  type: AuthType;
  bearerToken: string;
  basicUsername: string;
  basicPassword: string;
  apiKeyName: string;
  apiKeyValue: string;
  apiKeyIn: ApiKeyLocation;
}

export type BodyMode = "none" | "raw" | "urlencoded" | "formdata";
export type RawBodyLanguage = "json" | "text" | "xml" | "html";

export interface BodyConfig {
  mode: BodyMode;
  rawLanguage: RawBodyLanguage;
  raw: string;
  urlencoded: KeyValueRow[];
  formdata: FormDataRow[];
}

export interface RequestSettings {
  /** Request timeout in milliseconds; 0 disables timeout. */
  timeoutMs: number;
  /** Whether to automatically follow 3xx redirects. */
  followRedirects: boolean;
}

export type ScriptPhase = "prerequest" | "test";
export type ScriptScopeKind = "collection" | "folder" | "request";

export interface ScriptConfig {
  preRequest: string;
  postResponse: string;
}

export interface ScriptSourceInfo {
  scope: ScriptScopeKind;
  name: string;
  phase: ScriptPhase;
  scopeId?: string;
}

export interface TestAssertionResult {
  id: string;
  name: string;
  passed: boolean;
  error?: string;
  durationMs: number;
  source: ScriptSourceInfo;
}

export interface ScriptErrorEntry {
  id: string;
  message: string;
  stack?: string;
  source: ScriptSourceInfo;
}

export type ConsoleLogLevel = "log" | "info" | "warn" | "error" | "debug";

export interface ConsoleLogEntry {
  kind: "log";
  id: string;
  timestamp: number;
  level: ConsoleLogLevel;
  summary: string;
  details: string[];
  source?: ScriptSourceInfo;
}

export interface ConsoleNetworkEntry {
  kind: "network";
  id: string;
  timestamp: number;
  origin: "request" | "sendRequest";
  method: HttpMethod;
  url: string;
  finalUrl?: string;
  status: number | null;
  statusText: string;
  elapsedMs: number;
  sizeBytes: number;
  errorMessage?: string;
  requestHeaders: ResponseHeader[];
  requestBody: string;
  responseHeaders: ResponseHeader[];
  responseBody: string;
  redirected?: boolean;
  source?: ScriptSourceInfo;
}

export interface ConsoleScriptErrorEntry {
  kind: "scriptError";
  id: string;
  timestamp: number;
  message: string;
  stack?: string;
  source: ScriptSourceInfo;
}

export type ConsoleEntry =
  | ConsoleLogEntry
  | ConsoleNetworkEntry
  | ConsoleScriptErrorEntry;

export type ScopeInspectorTarget =
  | { kind: "collection"; collectionId: string }
  | { kind: "folder"; collectionId: string; folderId: string };

export interface RequestDraft {
  name: string;
  method: HttpMethod;
  url: string;
  params: KeyValueRow[];
  headers: KeyValueRow[];
  cookies: KeyValueRow[];
  auth: AuthConfig;
  body: BodyConfig;
  settings: RequestSettings;
  scripts: ScriptConfig;
}

export interface ResponseHeader {
  name: string;
  value: string;
}

export interface ParsedCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: string;
  maxAge?: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: string;
  raw: string;
}

export interface HttpResponseData {
  status: number;
  statusText: string;
  ok: boolean;
  finalUrl: string;
  redirected: boolean;
  elapsedMs: number;
  sizeBytes: number;
  contentType: string;
  headers: ResponseHeader[];
  cookies: ParsedCookie[];
  bodyText: string;
  timestamp: number;
}

export type RequestErrorKind =
  | "network"
  | "timeout"
  | "aborted"
  | "invalid_url"
  | "unknown";

export interface RequestExecutionError {
  kind: RequestErrorKind;
  message: string;
  elapsedMs: number;
  timestamp: number;
}

export type RequestSubTab =
  | "params"
  | "auth"
  | "headers"
  | "cookies"
  | "body"
  | "scripts"
  | "settings";
export type ResponseSubTab =
  | "pretty"
  | "raw"
  | "headers"
  | "cookies"
  | "tests";

export interface RequestTab {
  id: string;
  collectionId: string | null;
  folderId: string | null;
  savedRequestId: string | null;
  dirty: boolean;
  draft: RequestDraft;
  activeRequestTab: RequestSubTab;
  activeResponseTab: ResponseSubTab;
  loading: boolean;
  loadingStartedAt: number | null;
  response: HttpResponseData | null;
  error: RequestExecutionError | null;
  testResults: TestAssertionResult[];
  scriptErrors: ScriptErrorEntry[];
}

export interface CollectionRequestItem {
  id: string;
  name: string;
  draft: RequestDraft;
  updatedAt: number;
}

export interface CollectionFolder {
  id: string;
  name: string;
  folders: CollectionFolder[];
  requests: CollectionRequestItem[];
  scripts?: ScriptConfig;
}

export interface Collection {
  id: string;
  name: string;
  description?: string;
  folders: CollectionFolder[];
  requests: CollectionRequestItem[];
  scripts?: ScriptConfig;
  variables?: EnvVariable[];
  createdAt: number;
  updatedAt: number;
}

export interface HistoryEntry {
  id: string;
  timestamp: number;
  method: HttpMethod;
  url: string;
  resolvedUrl: string;
  status: number | null;
  statusText: string;
  elapsedMs: number;
  sizeBytes: number;
  errorMessage: string | null;
  draft: RequestDraft;
}

export interface EnvVariable {
  id: string;
  key: string;
  value: string;
  enabled: boolean;
  secret: boolean;
}

export interface Environment {
  id: string;
  name: string;
  variables: EnvVariable[];
  updatedAt: number;
}

export type SidebarSection = "collections" | "history" | "environments";
export type ImportModalMode = "curl" | "postman";

export interface ExportModalData {
  title: string;
  format: "curl" | "postman";
  content: string;
  suggestedFilename: string;
}

export interface PromptModalData {
  title: string;
  label: string;
  initialValue: string;
  placeholder?: string;
  submitLabel: string;
  onSubmit: (value: string) => void;
}

export interface ToastMessage {
  id: string;
  text: string;
  kind: "info" | "success" | "error";
}

export type JsonTokenType =
  | "key"
  | "string"
  | "number"
  | "boolean"
  | "null"
  | "punctuation"
  | "whitespace";

export interface JsonToken {
  type: JsonTokenType;
  text: string;
}

export interface PersistedWorkspaceSnapshot {
  version: number;
  collections: Collection[];
  history: HistoryEntry[];
  environments: Environment[];
  activeEnvId: string | null;
  globals?: EnvVariable[];
}

export const DEFAULT_HISTORY_LIMIT = 2000;
export const HISTORY_LIMIT_OPTIONS = [200, 500, 1000, 2000, 5000] as const;

export type DatabaseBackendKind = "sqlite" | "fs" | "storage";

export interface PersistedSessionTab {
  id: string;
  collectionId: string | null;
  folderId: string | null;
  savedRequestId: string | null;
  dirty: boolean;
  activeRequestTab: RequestSubTab;
  activeResponseTab: ResponseSubTab;
  draft: RequestDraft;
}

export interface PersistedWorkspaceState {
  initialized: boolean;
  collections: Collection[];
  history: HistoryEntry[];
  environments: Environment[];
  activeEnvId: string | null;
  globals: EnvVariable[];
  tabs: PersistedSessionTab[];
  activeTabId: string | null;
  sidebarSection: SidebarSection;
  sidebarExpandedIds?: string[];
  responseWordWrap: boolean;
  historyLimit: number;
}

export interface DatabaseCounts {
  collections: number;
  folders: number;
  requests: number;
  environments: number;
  variables: number;
  history: number;
  sessionTabs: number;
}

export interface DatabaseStatus {
  dbPath: string | null;
  backend: DatabaseBackendKind;
  schemaVersion: number;
  journalMode: string;
  dbSizeBytes: number;
  walSizeBytes: number;
  pageCount: number;
  pageSize: number;
  freelistCount: number;
  historyLimit: number;
  counts: DatabaseCounts;
}

export interface DatabaseIntegrityReport {
  ok: boolean;
  messages: string[];
  foreignKeyViolations: number;
  checkedAt: number;
}

export interface DatabaseBackupResult {
  path: string | null;
  sizeBytes: number;
  createdAt: number;
}

export interface DatabaseVacuumResult {
  beforeBytes: number;
  afterBytes: number;
  reclaimedBytes: number;
  completedAt: number;
}

// ---------------------------------------------------------------------------
// Factory & Clone Helpers
// ---------------------------------------------------------------------------

let fallbackCounter = 0;

export function createId(prefix = "id"): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
    }
  } catch {
    // Fallback below
  }
  fallbackCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${fallbackCounter.toString(36)}`;
}

export function createKeyValueRow(
  key = "",
  value = "",
  enabled = true,
  description = "",
): KeyValueRow {
  return {
    id: createId("kv"),
    key,
    value,
    enabled,
    description,
  };
}

export function createFormDataRow(
  key = "",
  value = "",
  type: FormDataFieldType = "text",
  enabled = true,
): FormDataRow {
  return {
    id: createId("fd"),
    key,
    value,
    type,
    enabled,
    fileName: undefined,
    file: null,
  };
}

export function createEnvVariable(
  key = "",
  value = "",
  enabled = true,
  secret = false,
): EnvVariable {
  return {
    id: createId("var"),
    key,
    value,
    enabled,
    secret,
  };
}

export function createDefaultAuth(): AuthConfig {
  return {
    type: "none",
    bearerToken: "",
    basicUsername: "",
    basicPassword: "",
    apiKeyName: "X-API-Key",
    apiKeyValue: "",
    apiKeyIn: "header",
  };
}

export function createDefaultBody(): BodyConfig {
  return {
    mode: "none",
    rawLanguage: "json",
    raw: "",
    urlencoded: [],
    formdata: [],
  };
}

export function createDefaultSettings(): RequestSettings {
  return {
    timeoutMs: 30000,
    followRedirects: true,
  };
}

export function createDefaultScripts(): ScriptConfig {
  return {
    preRequest: "",
    postResponse: "",
  };
}

export function ensureScripts(raw?: Partial<ScriptConfig> | null): ScriptConfig {
  return {
    preRequest: typeof raw?.preRequest === "string" ? raw.preRequest : "",
    postResponse: typeof raw?.postResponse === "string" ? raw.postResponse : "",
  };
}

export function hasAnyScript(scripts?: Partial<ScriptConfig> | null): boolean {
  if (!scripts) return false;
  return Boolean(
    (typeof scripts.preRequest === "string" &&
      scripts.preRequest.trim().length > 0) ||
      (typeof scripts.postResponse === "string" &&
        scripts.postResponse.trim().length > 0),
  );
}

export function createBlankRequestDraft(
  overrides?: Partial<RequestDraft>,
): RequestDraft {
  return {
    name: overrides?.name ?? "Untitled Request",
    method: overrides?.method ?? "GET",
    url: overrides?.url ?? "",
    params: overrides?.params ? overrides.params.map((r) => ({ ...r })) : [],
    headers: overrides?.headers ? overrides.headers.map((r) => ({ ...r })) : [],
    cookies: overrides?.cookies ? overrides.cookies.map((r) => ({ ...r })) : [],
    auth: { ...createDefaultAuth(), ...(overrides?.auth ?? {}) },
    body: {
      ...createDefaultBody(),
      ...(overrides?.body ?? {}),
      urlencoded: overrides?.body?.urlencoded
        ? overrides.body.urlencoded.map((r) => ({ ...r }))
        : [],
      formdata: overrides?.body?.formdata
        ? overrides.body.formdata.map((r) => ({ ...r }))
        : [],
    },
    settings: { ...createDefaultSettings(), ...(overrides?.settings ?? {}) },
    scripts: ensureScripts(overrides?.scripts),
  };
}

/** Deep-clones a RequestDraft while dropping non-serializable File handles when requested. */
export function cloneRequestDraft(
  draft: RequestDraft,
  stripFiles = false,
): RequestDraft {
  return {
    name: draft.name,
    method: draft.method,
    url: draft.url,
    params: draft.params.map((r) => ({ ...r })),
    headers: draft.headers.map((r) => ({ ...r })),
    cookies: (draft.cookies ?? []).map((r) => ({ ...r })),
    auth: { ...draft.auth },
    body: {
      mode: draft.body.mode,
      rawLanguage: draft.body.rawLanguage,
      raw: draft.body.raw,
      urlencoded: draft.body.urlencoded.map((r) => ({ ...r })),
      formdata: draft.body.formdata.map((r) => ({
        ...r,
        file: stripFiles ? null : (r.file ?? null),
      })),
    },
    settings: { ...draft.settings },
    scripts: ensureScripts(draft.scripts),
  };
}

export function createRequestTab(
  draft?: Partial<RequestDraft>,
  link?: {
    collectionId: string | null;
    folderId: string | null;
    savedRequestId: string | null;
  },
): RequestTab {
  return {
    id: createId("tab"),
    collectionId: link?.collectionId ?? null,
    folderId: link?.folderId ?? null,
    savedRequestId: link?.savedRequestId ?? null,
    dirty: false,
    draft: createBlankRequestDraft(draft),
    activeRequestTab: "params",
    activeResponseTab: "pretty",
    loading: false,
    loadingStartedAt: null,
    response: null,
    error: null,
    testResults: [],
    scriptErrors: [],
  };
}
