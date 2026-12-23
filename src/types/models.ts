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

export type RequestProtocol = "http" | "websocket";
export type RequestBadgeMethod = HttpMethod | "WS";
export type WsMessageFormat = "text" | "json" | "hex" | "base64";
export type WsConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "closing";
export type WsMessageDirection = "sent" | "received" | "system";
export type WsFramePayloadType = "text" | "binary";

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

/** `inherit`: use the nearest folder's or the collection's auth. */
export type AuthType =
  | "none"
  | "inherit"
  | "bearer"
  | "basic"
  | "apikey"
  | "digest"
  | "oauth1"
  | "oauth2"
  | "awsv4"
  | "hawk"
  | "jwt";
export type ApiKeyLocation = "header" | "query";

export interface DigestAuthConfig {
  username: string;
  password: string;
}

export interface AwsV4AuthConfig {
  accessKey: string;
  secretKey: string;
  sessionToken: string;
  region: string;
  service: string;
  /** Sign `UNSIGNED-PAYLOAD` instead of the body's SHA-256. */
  unsignedPayload: boolean;
}

export interface HawkAuthConfig {
  id: string;
  key: string;
  algorithm: "sha256" | "sha1";
  ext: string;
  app: string;
  dlg: string;
  includePayloadHash: boolean;
}

export type OAuth1SignatureMethod =
  | "HMAC-SHA1"
  | "HMAC-SHA256"
  | "HMAC-SHA512"
  | "RSA-SHA1"
  | "RSA-SHA256"
  | "RSA-SHA512"
  | "PLAINTEXT";

export interface OAuth1AuthConfig {
  consumerKey: string;
  consumerSecret: string;
  token: string;
  tokenSecret: string;
  signatureMethod: OAuth1SignatureMethod;
  /** PEM, for the RSA methods. */
  privateKey: string;
  realm: string;
  callback: string;
  verifier: string;
  version: string;
  addParamsTo: "header" | "query" | "body";
  includeBodyHash: boolean;
}

export type JwtAlgorithm =
  | "HS256"
  | "HS384"
  | "HS512"
  | "RS256"
  | "RS384"
  | "RS512"
  | "PS256"
  | "PS384"
  | "PS512"
  | "ES256"
  | "ES384"
  | "ES512";

export interface JwtAuthConfig {
  algorithm: JwtAlgorithm;
  secret: string;
  secretBase64: boolean;
  /** PEM, for RS, PS and ES. */
  privateKey: string;
  /** Extra header members, as JSON. */
  header: string;
  /** Claims, as JSON. */
  payload: string;
  addTo: "header" | "query";
  headerPrefix: string;
  queryParamName: string;
  autoIat: boolean;
  /** `exp` this many seconds ahead when the payload has none (0: none). */
  expiresIn: number;
  autoJti: boolean;
}

export type OAuth2GrantType = "authorization_code" | "client_credentials" | "password";

export interface OAuth2AuthConfig {
  grantType: OAuth2GrantType;
  authUrl: string;
  accessTokenUrl: string;
  /** Loopback URLs (`http://127.0.0.1:8765/callback`) are received in Rustman; others are pasted back. */
  callbackUrl: string;
  clientId: string;
  clientSecret: string;
  scope: string;
  audience: string;
  resource: string;
  state: string;
  username: string;
  password: string;
  usePkce: boolean;
  pkceMethod: "S256" | "plain";
  /** How the client authenticates at the token endpoint. */
  clientAuth: "basic" | "body";
  /** Extra `key=value` lines for the authorization request. */
  extraAuthParams: string;
  /** Extra `key=value` lines for token requests. */
  extraTokenParams: string;
  headerPrefix: string;
  addTokenTo: "header" | "query";
  queryParamName: string;
  tokenName: string;
  autoRefresh: boolean;
  /** A token to send as is, instead of the token store's. */
  accessToken: string;
}

export interface AuthConfig {
  type: AuthType;
  bearerToken: string;
  basicUsername: string;
  basicPassword: string;
  apiKeyName: string;
  apiKeyValue: string;
  apiKeyIn: ApiKeyLocation;
  digest?: DigestAuthConfig;
  oauth1?: OAuth1AuthConfig;
  oauth2?: OAuth2AuthConfig;
  awsv4?: AwsV4AuthConfig;
  hawk?: HawkAuthConfig;
  jwt?: JwtAuthConfig;
}

/** An OAuth 2.0 access token in the token store. */
export interface OAuth2Token {
  id: string;
  /** The configuration it belongs to (grant, token URL, client, scope, audience, resource). */
  key: string;
  name: string;
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  scope?: string;
  /** Unix ms; `null`: no expiry given. */
  expiresAt: number | null;
  obtainedAt: number;
  /** The token endpoint's JSON response. */
  raw?: string;
}

export type BodyMode = "none" | "raw" | "urlencoded" | "formdata";
export type RawBodyLanguage = "json" | "text" | "xml" | "html";

export interface BodyConfig {
  mode: BodyMode;
  rawLanguage: RawBodyLanguage;
  raw: string;
  urlencoded: KeyValueRow[];
  formdata: FormDataRow[];
  /**
   * Set on saved requests loaded without their raw body (over
   * `LARGE_REQUEST_BODY_CHARS`): `raw` is empty, and the stored request
   * `requestId` holds the body. Writes put that body back (storage does), and
   * whatever sends, runs or exports the request reads it first
   * (`WorkspaceStore.loadRequestDraft`); sending refuses a draft that still
   * has this.
   */
  rawOmitted?: { length: number; requestId: string };
}

/** Raw bodies of saved requests longer than this are read when needed, not kept in memory. */
export const LARGE_REQUEST_BODY_CHARS = 64 * 1024;

/** The draft's raw body was left out of memory (`BodyConfig.rawOmitted`). */
export function isBodyOmitted(draft: Pick<RequestDraft, "body">): boolean {
  return draft.body.rawOmitted !== undefined;
}

/** `draft` without a raw body over the limit, which stays stored with request `requestId`. */
export function omitLargeBody(draft: RequestDraft, requestId: string): RequestDraft {
  if (draft.body.rawOmitted || draft.body.raw.length <= LARGE_REQUEST_BODY_CHARS) return draft;
  return {
    ...draft,
    body: { ...draft.body, raw: "", rawOmitted: { length: draft.body.raw.length, requestId } },
  };
}

/** `draft` with the raw body it was loaded without. */
export function withRawBody(draft: RequestDraft, raw: string): RequestDraft {
  const { rawOmitted: _omitted, ...body } = draft.body;
  return { ...draft, body: { ...body, raw } };
}

export interface RequestSettings {
  /** Request timeout in milliseconds; 0 disables timeout. */
  timeoutMs: number;
  /** Whether to automatically follow 3xx redirects. */
  followRedirects: boolean;
}

export interface WebSocketConfig {
  /** Message composer draft text (or hex / base64 string for binary). */
  messageDraft: string;
  /** Outbound message format. */
  messageFormat: WsMessageFormat;
  /** Close code sent on manual disconnect (1000 or 3000-4999). */
  closeCode: number;
  /** Optional close reason sent on manual disconnect (max 123 UTF-8 bytes). */
  closeReason: string;
}

export interface WsMessageEntry {
  id: string;
  timestamp: number;
  direction: WsMessageDirection;
  payloadType: WsFramePayloadType;
  /** UTF-8 string for text/system frames, or decoded preview for binary frames. */
  text: string;
  /** Space-separated hex bytes for binary frames. */
  hex?: string;
  /** Base64 encoding for binary frames. */
  base64?: string;
  sizeBytes: number;
  systemKind?: "connected" | "disconnected" | "error";
  closeCode?: number | null;
  closeReason?: string | null;
}

export interface WsTabRuntime {
  status: WsConnectionStatus;
  resolvedUrl: string | null;
  connectedAt: number | null;
  disconnectedAt: number | null;
  handshakeElapsedMs: number | null;
  sentCount: number;
  receivedCount: number;
  sentBytes: number;
  receivedBytes: number;
  closeCode: number | null;
  closeReason: string | null;
  error: RequestExecutionError | null;
  messages: WsMessageEntry[];
}

/** Where a test result or script error came from; `assertion`: a declarative assertion or extractor. */
export type ScriptPhase = "prerequest" | "test" | "assertion";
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
  /** True for passed and for skipped tests; a skipped test neither passes nor fails a run. */
  passed: boolean;
  /** Declared with `pm.test.skip`. */
  skipped?: boolean;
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
  /** The body previews were dropped to stay within the console's memory budget. */
  bodiesDropped?: boolean;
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

export interface ConsoleWebSocketEntry {
  kind: "websocket";
  id: string;
  timestamp: number;
  event: "connecting" | "connected" | "sent" | "received" | "disconnected" | "error";
  url: string;
  summary: string;
  details?: string;
  sizeBytes?: number;
  elapsedMs?: number;
  closeCode?: number | null;
  closeReason?: string | null;
  errorMessage?: string;
}

export type ConsoleEntry =
  | ConsoleLogEntry
  | ConsoleNetworkEntry
  | ConsoleScriptErrorEntry
  | ConsoleWebSocketEntry;

export type ScopeInspectorTarget =
  | { kind: "collection"; collectionId: string }
  | { kind: "folder"; collectionId: string; folderId: string };

/** What the main area shows instead of (or as) the active request. */
export type MainView =
  | { kind: "request" }
  | { kind: "scope"; target: ScopeInspectorTarget }
  | { kind: "cookies" }
  | { kind: "tokens" }
  | { kind: "settings" }
  /** The collection runner's setup for a collection or one of its folders. */
  | { kind: "runner"; collectionId: string; folderId: string | null }
  | { kind: "scenario"; scenarioId: string }
  /** A run, live while it runs. */
  | { kind: "report"; runId: string }
  | { kind: "schedule"; scheduleId: string }
  | { kind: "loadtest"; testId: string }
  /** A load test run: live while it runs, then its saved result. */
  | { kind: "loadrun"; runId: string };

export const REQUEST_VIEW: MainView = { kind: "request" };

/** What a declarative assertion or condition reads from a response. */
export type AssertionSource =
  | "status"
  | "responseTime"
  | "size"
  | "header"
  | "cookie"
  | "jsonpath"
  | "body"
  | "regex"
  | "value";

export type AssertionOperator =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "contains"
  | "notContains"
  | "startsWith"
  | "endsWith"
  | "matches"
  | "exists"
  | "notExists"
  | "isEmpty"
  | "notEmpty"
  | "typeIs"
  | "lengthEq"
  | "lengthGt"
  | "lengthLt"
  | "in"
  | "matchesSchema";

export interface AssertionRule {
  id: string;
  enabled: boolean;
  /** Shown in test results; a description of the rule when empty. */
  name?: string;
  source: AssertionSource;
  /** Header or cookie name, JSONPath, regex, or the value for `value`. */
  target?: string;
  op: AssertionOperator;
  /** Supports `{{variables}}`, including ones extracted from the same response. */
  expected?: string;
}

export type ExtractorSource = "jsonpath" | "header" | "cookie" | "regex" | "status" | "responseTime";

/** Variable scope a script, extractor or workflow step writes to. */
export type VariableWriteScope = "local" | "environment" | "collection" | "global";

export interface ExtractorRule {
  id: string;
  enabled: boolean;
  source: ExtractorSource;
  /** JSONPath, header or cookie name, or regex. */
  expression?: string;
  /** Regex capture group (default: the first group, or the whole match). */
  group?: number;
  varName: string;
  scope: VariableWriteScope;
  /** Used when nothing matches. */
  defaultValue?: string;
}

export interface RequestDraft {
  name: string;
  protocol?: RequestProtocol;
  method: HttpMethod;
  url: string;
  params: KeyValueRow[];
  /** Values of the URL's `:name` path segments, in URL order. */
  pathVariables?: KeyValueRow[];
  assertions?: AssertionRule[];
  extractors?: ExtractorRule[];
  headers: KeyValueRow[];
  cookies: KeyValueRow[];
  auth: AuthConfig;
  body: BodyConfig;
  settings: RequestSettings;
  scripts: ScriptConfig;
  ws?: WebSocketConfig;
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

/** Phases of an exchange, as Rustman's HTTP engine measured them (in ms). */
export interface HttpTimingBreakdown {
  /** Name resolution of a new connection; `null`: none (pooled connection or IP address). */
  dnsMs: number | null;
  /** TCP, TLS and proxy setup of a new connection, after DNS; `null`: pooled connection. */
  connectMs: number | null;
  /** Sending the request and waiting for the response headers. */
  ttfbMs: number;
  /** Reading the body. */
  downloadMs: number;
  /** The whole exchange, redirects included. */
  totalMs: number;
  reusedConnection: boolean;
  /** `HTTP/1.1`, `HTTP/2`, ... */
  httpVersion: string;
  /** Body bytes as received, before `Content-Encoding` decoding. */
  wireBytes: number;
  /** Redirects followed: each status and the URL that answered with it. */
  redirects: { status: number; url: string }[];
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
  /** Present when the request went through Rustman's HTTP engine. */
  timings?: HttpTimingBreakdown;
}

export type RequestErrorKind =
  | "network"
  | "timeout"
  | "aborted"
  | "invalid_url"
  | "skipped"
  | "unknown";

export interface RequestExecutionError {
  kind: RequestErrorKind;
  message: string;
  /** Machine-readable reason, e.g. `oauth2_interaction_required`. */
  code?: string;
  elapsedMs: number;
  timestamp: number;
}

export type RequestSubTab =
  | "message"
  | "params"
  | "auth"
  | "headers"
  | "cookies"
  | "body"
  | "scripts"
  | "assertions"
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
  wsRuntime: WsTabRuntime;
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
  /** Auth for requests (and subfolders) that inherit theirs. */
  auth?: AuthConfig;
}

export interface Collection {
  id: string;
  name: string;
  description?: string;
  folders: CollectionFolder[];
  requests: CollectionRequestItem[];
  scripts?: ScriptConfig;
  variables?: EnvVariable[];
  /** Auth for requests and folders that inherit theirs. */
  auth?: AuthConfig;
  createdAt: number;
  updatedAt: number;
}

/** What a history entry says of an exchange, without the request itself. */
interface HistoryEntryFields {
  id: string;
  timestamp: number;
  protocol?: RequestProtocol;
  method: RequestBadgeMethod;
  url: string;
  resolvedUrl: string;
  status: number | null;
  statusText: string;
  elapsedMs: number;
  sizeBytes: number;
  errorMessage: string | null;
}

/** A history entry with the request as it was sent. */
export interface HistoryEntry extends HistoryEntryFields {
  /** The request's name; `draft.name` when absent. */
  name?: string;
  draft: RequestDraft;
}

/**
 * A history entry as the history list keeps it: its request is read from
 * storage when the entry is opened (`WorkspaceRepository.getHistoryEntry`).
 */
export interface HistorySummary extends HistoryEntryFields {
  /** The request's name (`draft.name`), for filtering. */
  name: string;
}

/** A history entry as storage reads and writes it: with or without its request. */
export type StoredHistoryEntry = HistoryEntryFields & {
  name?: string;
  draft?: RequestDraft;
};

/** The history list's summary of `entry`. */
export function toHistorySummary(entry: StoredHistoryEntry): HistorySummary {
  const { draft, name, ...fields } = entry;
  return { ...fields, name: name ?? draft?.name ?? "" };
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

export type SidebarSection = "collections" | "history" | "environments" | "testing";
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

/** A tab as a session save sends it: without its draft when that did not change since the last save. */
export type SessionTabUpdate = Omit<PersistedSessionTab, "draft"> & { draft?: RequestDraft };

export interface PersistedWorkspaceState {
  initialized: boolean;
  collections: Collection[];
  /** Summaries as SQLite loads them; written back with or without drafts (stored ones are kept). */
  history: StoredHistoryEntry[];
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
  /** Tests (SQLite only; the StoreAdapter backend keeps them under their own keys). */
  scenarios?: number;
  dataFiles?: number;
  runReports?: number;
  runSteps?: number;
  schedules?: number;
  loadTests?: number;
  loadRuns?: number;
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

export function createAssertionRule(overrides?: Partial<AssertionRule>): AssertionRule {
  return {
    id: createId("asr"),
    enabled: true,
    source: "status",
    op: "eq",
    expected: "200",
    ...overrides,
  };
}

export function createExtractorRule(overrides?: Partial<ExtractorRule>): ExtractorRule {
  return {
    id: createId("ext"),
    enabled: true,
    source: "jsonpath",
    expression: "",
    varName: "",
    scope: "environment",
    ...overrides,
  };
}

function cloneOptionalRows<T extends object>(rows: T[] | undefined): T[] | undefined {
  return rows ? rows.map((r) => ({ ...r })) : undefined;
}

export function createDefaultAuth(type: AuthType = "none"): AuthConfig {
  return {
    type,
    bearerToken: "",
    basicUsername: "",
    basicPassword: "",
    apiKeyName: "X-API-Key",
    apiKeyValue: "",
    apiKeyIn: "header",
  };
}

export function createDefaultDigestAuth(): DigestAuthConfig {
  return { username: "", password: "" };
}

export function createDefaultAwsV4Auth(): AwsV4AuthConfig {
  return { accessKey: "", secretKey: "", sessionToken: "", region: "us-east-1", service: "execute-api", unsignedPayload: false };
}

export function createDefaultHawkAuth(): HawkAuthConfig {
  return { id: "", key: "", algorithm: "sha256", ext: "", app: "", dlg: "", includePayloadHash: false };
}

export function createDefaultOAuth1Auth(): OAuth1AuthConfig {
  return {
    consumerKey: "",
    consumerSecret: "",
    token: "",
    tokenSecret: "",
    signatureMethod: "HMAC-SHA1",
    privateKey: "",
    realm: "",
    callback: "",
    verifier: "",
    version: "1.0",
    addParamsTo: "header",
    includeBodyHash: false,
  };
}

export function createDefaultJwtAuth(): JwtAuthConfig {
  return {
    algorithm: "HS256",
    secret: "",
    secretBase64: false,
    privateKey: "",
    header: "{}",
    payload: "{}",
    addTo: "header",
    headerPrefix: "Bearer",
    queryParamName: "token",
    autoIat: true,
    expiresIn: 0,
    autoJti: false,
  };
}

export const DEFAULT_OAUTH2_CALLBACK_URL = "http://127.0.0.1:8765/callback";

export function createDefaultOAuth2Auth(): OAuth2AuthConfig {
  return {
    grantType: "authorization_code",
    authUrl: "",
    accessTokenUrl: "",
    callbackUrl: DEFAULT_OAUTH2_CALLBACK_URL,
    clientId: "",
    clientSecret: "",
    scope: "",
    audience: "",
    resource: "",
    state: "",
    username: "",
    password: "",
    usePkce: true,
    pkceMethod: "S256",
    clientAuth: "basic",
    extraAuthParams: "",
    extraTokenParams: "",
    headerPrefix: "Bearer",
    addTokenTo: "header",
    queryParamName: "access_token",
    tokenName: "",
    autoRefresh: true,
    accessToken: "",
  };
}

const AUTH_TYPES: ReadonlySet<string> = new Set([
  "none",
  "inherit",
  "bearer",
  "basic",
  "apikey",
  "digest",
  "oauth1",
  "oauth2",
  "awsv4",
  "hawk",
  "jwt",
]);

function withDefaults<T extends object>(defaults: T, raw: unknown): T {
  if (!raw || typeof raw !== "object") return { ...defaults };
  const out = { ...defaults } as Record<string, unknown>;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key in out && typeof value === typeof out[key]) out[key] = value;
  }
  return out as T;
}

/** A complete auth config from stored or imported data; unknown types become `none`. */
export function ensureAuth(raw?: Partial<AuthConfig> | null): AuthConfig {
  const base = createDefaultAuth();
  const type = typeof raw?.type === "string" && AUTH_TYPES.has(raw.type) ? raw.type : "none";
  const flat = withDefaults(base, raw);
  const out: AuthConfig = {
    type,
    bearerToken: flat.bearerToken,
    basicUsername: flat.basicUsername,
    basicPassword: flat.basicPassword,
    apiKeyName: flat.apiKeyName,
    apiKeyValue: flat.apiKeyValue,
    apiKeyIn: flat.apiKeyIn === "query" ? "query" : "header",
  };
  if (raw?.digest) out.digest = withDefaults(createDefaultDigestAuth(), raw.digest);
  if (raw?.oauth1) out.oauth1 = withDefaults(createDefaultOAuth1Auth(), raw.oauth1);
  if (raw?.oauth2) out.oauth2 = withDefaults(createDefaultOAuth2Auth(), raw.oauth2);
  if (raw?.awsv4) out.awsv4 = withDefaults(createDefaultAwsV4Auth(), raw.awsv4);
  if (raw?.hawk) out.hawk = withDefaults(createDefaultHawkAuth(), raw.hawk);
  if (raw?.jwt) out.jwt = withDefaults(createDefaultJwtAuth(), raw.jwt);
  return out;
}

/** A deep copy (the per-type settings are objects too). */
export function cloneAuth(auth: AuthConfig): AuthConfig {
  return {
    ...auth,
    ...(auth.digest ? { digest: { ...auth.digest } } : {}),
    ...(auth.oauth1 ? { oauth1: { ...auth.oauth1 } } : {}),
    ...(auth.oauth2 ? { oauth2: { ...auth.oauth2 } } : {}),
    ...(auth.awsv4 ? { awsv4: { ...auth.awsv4 } } : {}),
    ...(auth.hawk ? { hawk: { ...auth.hawk } } : {}),
    ...(auth.jwt ? { jwt: { ...auth.jwt } } : {}),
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

export function createDefaultWebSocketConfig(): WebSocketConfig {
  return {
    messageDraft: "",
    messageFormat: "text",
    closeCode: 1000,
    closeReason: "",
  };
}

export function ensureWebSocketConfig(
  raw?: Partial<WebSocketConfig> | null,
): WebSocketConfig {
  const fmt = raw?.messageFormat;
  const validFormat: WsMessageFormat =
    fmt === "json" || fmt === "hex" || fmt === "base64" || fmt === "text"
      ? fmt
      : "text";
  const rawCode = raw?.closeCode;
  const closeCode =
    typeof rawCode === "number" &&
    Number.isInteger(rawCode) &&
    (rawCode === 1000 || (rawCode >= 3000 && rawCode <= 4999))
      ? rawCode
      : 1000;
  return {
    messageDraft: typeof raw?.messageDraft === "string" ? raw.messageDraft : "",
    messageFormat: validFormat,
    closeCode,
    closeReason: typeof raw?.closeReason === "string" ? raw.closeReason : "",
  };
}

export function createDefaultWsTabRuntime(): WsTabRuntime {
  return {
    status: "disconnected",
    resolvedUrl: null,
    connectedAt: null,
    disconnectedAt: null,
    handshakeElapsedMs: null,
    sentCount: 0,
    receivedCount: 0,
    sentBytes: 0,
    receivedBytes: 0,
    closeCode: null,
    closeReason: null,
    error: null,
    messages: [],
  };
}

export function getDraftProtocol(
  draft?: Pick<RequestDraft, "protocol"> | null,
): RequestProtocol {
  return draft?.protocol === "websocket" ? "websocket" : "http";
}

export function isWebSocketDraft(
  draft?: Pick<RequestDraft, "protocol"> | null,
): boolean {
  return getDraftProtocol(draft) === "websocket";
}

export function getRequestBadgeLabel(
  draft?: Pick<RequestDraft, "protocol" | "method"> | null,
): RequestBadgeMethod {
  if (isWebSocketDraft(draft)) return "WS";
  return draft?.method ?? "GET";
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
  const protocol = getDraftProtocol(overrides);
  const isWs = protocol === "websocket";
  return {
    name: overrides?.name ?? (isWs ? "Untitled WebSocket" : "Untitled Request"),
    ...(isWs ? { protocol: "websocket" as const } : {}),
    method: overrides?.method ?? "GET",
    url: overrides?.url ?? "",
    params: overrides?.params ? overrides.params.map((r) => ({ ...r })) : [],
    ...(overrides?.pathVariables ? { pathVariables: cloneOptionalRows(overrides.pathVariables) } : {}),
    ...(overrides?.assertions ? { assertions: cloneOptionalRows(overrides.assertions) } : {}),
    ...(overrides?.extractors ? { extractors: cloneOptionalRows(overrides.extractors) } : {}),
    headers: overrides?.headers ? overrides.headers.map((r) => ({ ...r })) : [],
    cookies: overrides?.cookies ? overrides.cookies.map((r) => ({ ...r })) : [],
    auth: ensureAuth({ ...createDefaultAuth(), ...(overrides?.auth ?? {}) }),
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
    ...(isWs || overrides?.ws ? { ws: ensureWebSocketConfig(overrides?.ws) } : {}),
  };
}

export function createBlankWebSocketDraft(
  overrides?: Partial<RequestDraft>,
): RequestDraft {
  return createBlankRequestDraft({
    name: "Untitled WebSocket",
    ...overrides,
    protocol: "websocket",
    method: "GET",
    ws: ensureWebSocketConfig(overrides?.ws),
  });
}

/** Deep-clones a RequestDraft while dropping non-serializable File handles when requested. */
export function cloneRequestDraft(
  draft: RequestDraft,
  stripFiles = false,
): RequestDraft {
  const isWs = isWebSocketDraft(draft);
  return {
    name: draft.name,
    ...(isWs ? { protocol: "websocket" as const } : {}),
    method: draft.method,
    url: draft.url,
    params: draft.params.map((r) => ({ ...r })),
    ...(draft.pathVariables ? { pathVariables: cloneOptionalRows(draft.pathVariables) } : {}),
    ...(draft.assertions ? { assertions: cloneOptionalRows(draft.assertions) } : {}),
    ...(draft.extractors ? { extractors: cloneOptionalRows(draft.extractors) } : {}),
    headers: draft.headers.map((r) => ({ ...r })),
    cookies: (draft.cookies ?? []).map((r) => ({ ...r })),
    auth: cloneAuth(draft.auth),
    body: {
      mode: draft.body.mode,
      rawLanguage: draft.body.rawLanguage,
      raw: draft.body.raw,
      urlencoded: draft.body.urlencoded.map((r) => ({ ...r })),
      formdata: draft.body.formdata.map((r) => ({
        ...r,
        file: stripFiles ? null : (r.file ?? null),
      })),
      ...(draft.body.rawOmitted ? { rawOmitted: { ...draft.body.rawOmitted } } : {}),
    },
    settings: { ...draft.settings },
    scripts: ensureScripts(draft.scripts),
    ...(isWs || draft.ws ? { ws: ensureWebSocketConfig(draft.ws) } : {}),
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
  const normalizedDraft = createBlankRequestDraft(draft);
  const isWs = isWebSocketDraft(normalizedDraft);
  return {
    id: createId("tab"),
    collectionId: link?.collectionId ?? null,
    folderId: link?.folderId ?? null,
    savedRequestId: link?.savedRequestId ?? null,
    dirty: false,
    draft: normalizedDraft,
    activeRequestTab: isWs ? "message" : "params",
    activeResponseTab: "pretty",
    loading: false,
    loadingStartedAt: null,
    response: null,
    error: null,
    testResults: [],
    scriptErrors: [],
    wsRuntime: createDefaultWsTabRuntime(),
  };
}
