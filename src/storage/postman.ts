import {
  applyQueryParamsToUrl,
  mergeCookieHeaderValue,
  parseCookieHeaderString,
  parseQueryParamsFromUrl,
  syncPathVariables,
  upsertCookieRows,
} from "../engine";
import type {
  AuthConfig,
  BodyConfig,
  Collection,
  CollectionFolder,
  CollectionRequestItem,
  EnvVariable,
  FormDataRow,
  HttpMethod,
  KeyValueRow,
  RawBodyLanguage,
  ScriptConfig,
} from "../types/models";
import { checksToPostmanScript } from "./postmanChecks";
import {
  HTTP_METHODS,
  createBlankRequestDraft,
  createDefaultAuth,
  createDefaultBody,
  createDefaultScripts,
  createEnvVariable,
  createFormDataRow,
  createId,
  createKeyValueRow,
  ensureWebSocketConfig,
  isWebSocketDraft,
} from "../types/models";

const POSTMAN_V21_SCHEMA =
  "https://schema.getpostman.com/json/collection/v2.1.0/collection.json";

const VALID_HTTP_METHODS = new Set<string>(HTTP_METHODS);
const VALID_RAW_LANGUAGES = new Set<string>(["json", "text", "xml", "html"]);

interface PostmanDescriptionObject {
  content?: unknown;
  type?: unknown;
}

interface PostmanKvEntry {
  key?: unknown;
  value?: unknown;
  type?: unknown;
  src?: unknown;
  disabled?: unknown;
  description?: unknown;
}

interface PostmanUrlObject {
  raw?: unknown;
  protocol?: unknown;
  host?: unknown;
  port?: unknown;
  path?: unknown;
  query?: unknown;
  hash?: unknown;
  /** Path variables (`:id`). */
  variable?: unknown;
}

interface PostmanAuthObject {
  type?: unknown;
  bearer?: unknown;
  basic?: unknown;
  apikey?: unknown;
}

interface PostmanBodyObject {
  mode?: unknown;
  raw?: unknown;
  urlencoded?: unknown;
  formdata?: unknown;
  graphql?: {
    query?: unknown;
    variables?: unknown;
  };
  disabled?: unknown;
  options?: {
    raw?: {
      language?: unknown;
    };
  };
}

interface PostmanRequestObject {
  method?: unknown;
  header?: unknown;
  body?: unknown;
  url?: unknown;
  auth?: unknown;
  description?: unknown;
}

interface PostmanItem {
  name?: unknown;
  description?: unknown;
  item?: unknown;
  request?: unknown;
  auth?: unknown;
  event?: unknown;
}

interface PostmanDocument {
  info?: {
    _postman_id?: unknown;
    name?: unknown;
    description?: unknown;
    schema?: unknown;
  };
  item?: unknown;
  auth?: unknown;
  event?: unknown;
  variable?: unknown;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function toStringOrEmpty(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

export function extractDescription(desc: unknown): string {
  if (typeof desc === "string") return desc;
  if (isPlainObject(desc)) {
    const obj = desc as PostmanDescriptionObject;
    if (typeof obj.content === "string") return obj.content;
  }
  return "";
}

export function normalizeHttpMethod(raw: unknown): HttpMethod {
  if (typeof raw === "string") {
    const upper = raw.trim().toUpperCase();
    if (VALID_HTTP_METHODS.has(upper)) {
      return upper as HttpMethod;
    }
  }
  return "GET";
}

/**
 * Reads Postman auth parameter lists (v2.1 array of `{ key, value }`) as well
 * as v2.0 plain object maps (`{ token: "..." }`).
 */
export function readAuthParams(raw: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isPlainObject(entry)) continue;
      const key = toStringOrEmpty(entry.key).trim();
      if (!key) continue;
      result[key] = toStringOrEmpty(entry.value);
    }
    return result;
  }
  if (isPlainObject(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (v !== undefined && v !== null) {
        result[k] = toStringOrEmpty(v);
      }
    }
  }
  return result;
}

export function parsePostmanAuth(
  raw: unknown,
  inherited?: AuthConfig,
  onWarning?: (message: string) => void,
): AuthConfig {
  if (!isPlainObject(raw)) {
    return inherited ? { ...inherited } : createDefaultAuth();
  }
  const obj = raw as PostmanAuthObject;
  const authType = toStringOrEmpty(obj.type).trim().toLowerCase();

  if (!authType) {
    return inherited ? { ...inherited } : createDefaultAuth();
  }

  if (authType === "noauth" || authType === "none") {
    return createDefaultAuth();
  }

  if (authType === "bearer") {
    const map = readAuthParams(obj.bearer);
    return {
      ...createDefaultAuth(),
      type: "bearer",
      bearerToken: map.token ?? "",
    };
  }

  if (authType === "basic") {
    const map = readAuthParams(obj.basic);
    return {
      ...createDefaultAuth(),
      type: "basic",
      basicUsername: map.username ?? "",
      basicPassword: map.password ?? "",
    };
  }

  if (authType === "apikey") {
    const map = readAuthParams(obj.apikey);
    const keyIn = map.in?.trim().toLowerCase() === "query" ? "query" : "header";
    return {
      ...createDefaultAuth(),
      type: "apikey",
      apiKeyName: map.key || "X-API-Key",
      apiKeyValue: map.value ?? "",
      apiKeyIn: keyIn,
    };
  }

  // Unsupported Postman auth types (oauth2, awsv4, digest, etc.) fall back cleanly
  if (onWarning) {
    onWarning(`Unsupported auth type "${authType}" defaulted to none`);
  }
  return createDefaultAuth();
}

export function parsePostmanHeaders(raw: unknown): KeyValueRow[] {
  if (Array.isArray(raw)) {
    const rows: KeyValueRow[] = [];
    for (const entry of raw) {
      if (!isPlainObject(entry)) continue;
      const kv = entry as PostmanKvEntry;
      const key = toStringOrEmpty(kv.key);
      const value = toStringOrEmpty(kv.value);
      if (!key && !value) continue;
      rows.push(
        createKeyValueRow(
          key,
          value,
          kv.disabled !== true,
          extractDescription(kv.description),
        ),
      );
    }
    return rows;
  }

  if (typeof raw === "string" && raw.trim().length > 0) {
    const rows: KeyValueRow[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim();
      if (key) {
        rows.push(createKeyValueRow(key, value, true));
      }
    }
    return rows;
  }

  return [];
}

function buildUrlFromPostmanObject(obj: PostmanUrlObject): string {
  const protocol = toStringOrEmpty(obj.protocol).trim();
  const host = Array.isArray(obj.host)
    ? obj.host.map((h) => toStringOrEmpty(h)).filter(Boolean).join(".")
    : toStringOrEmpty(obj.host).trim();
  const port = toStringOrEmpty(obj.port).trim();
  const pathStr = Array.isArray(obj.path)
    ? obj.path.map((p) => toStringOrEmpty(p)).join("/")
    : toStringOrEmpty(obj.path);
  const hash = toStringOrEmpty(obj.hash).trim();

  let out = "";
  if (protocol && host) {
    out += `${protocol}://${host}`;
  } else if (host) {
    out += host;
  }

  if (port && host) {
    out += `:${port}`;
  }

  if (pathStr) {
    if (out && !out.endsWith("/") && !pathStr.startsWith("/")) {
      out += `/${pathStr}`;
    } else if (out.endsWith("/") && pathStr.startsWith("/")) {
      out += pathStr.slice(1);
    } else {
      out += pathStr;
    }
  }

  if (hash) {
    out += hash.startsWith("#") ? hash : `#${hash}`;
  }

  return out;
}

function parsePostmanPathVariables(url: string, raw: unknown): KeyValueRow[] | undefined {
  const rows: KeyValueRow[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isPlainObject(entry)) continue;
      const kv = entry as PostmanKvEntry;
      const key = toStringOrEmpty(kv.key).trim();
      if (!key) continue;
      rows.push(
        createKeyValueRow(key, toStringOrEmpty(kv.value), kv.disabled !== true, extractDescription(kv.description)),
      );
    }
  }
  return syncPathVariables(url, rows.length > 0 ? rows : undefined);
}

export function parsePostmanUrl(raw: unknown): {
  url: string;
  params: KeyValueRow[];
  pathVariables?: KeyValueRow[];
} {
  if (typeof raw === "string") {
    const url = raw.trim();
    const pathVariables = syncPathVariables(url, undefined);
    return {
      url,
      params: parseQueryParamsFromUrl(url),
      ...(pathVariables ? { pathVariables } : {}),
    };
  }

  if (!isPlainObject(raw)) {
    return { url: "", params: [] };
  }

  const obj = raw as PostmanUrlObject;
  let url =
    typeof obj.raw === "string" && obj.raw.trim().length > 0
      ? obj.raw.trim()
      : buildUrlFromPostmanObject(obj);

  if (Array.isArray(obj.query) && obj.query.length > 0) {
    const params: KeyValueRow[] = [];
    for (const entry of obj.query) {
      if (!isPlainObject(entry)) continue;
      const kv = entry as PostmanKvEntry;
      params.push(
        createKeyValueRow(
          toStringOrEmpty(kv.key),
          toStringOrEmpty(kv.value),
          kv.disabled !== true,
          extractDescription(kv.description),
        ),
      );
    }

    // If URL had no query portion yet but enabled query params exist, sync them into URL
    const hashIdx = url.indexOf("#");
    const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
    const hasQueryInUrl = beforeHash.includes("?");
    const hasEnabledParams = params.some(
      (p) => p.enabled && (p.key.length > 0 || p.value.length > 0),
    );
    if (!hasQueryInUrl && hasEnabledParams) {
      url = applyQueryParamsToUrl(url, params);
    }

    const pathVariables = parsePostmanPathVariables(url, obj.variable);
    return { url, params, ...(pathVariables ? { pathVariables } : {}) };
  }

  const pathVariables = parsePostmanPathVariables(url, obj.variable);
  return {
    url,
    params: parseQueryParamsFromUrl(url),
    ...(pathVariables ? { pathVariables } : {}),
  };
}

export function inferRawBodyLanguage(
  explicitLang: unknown,
  rawText: string,
  headers: KeyValueRow[],
): RawBodyLanguage {
  if (typeof explicitLang === "string") {
    const lower = explicitLang.trim().toLowerCase();
    if (VALID_RAW_LANGUAGES.has(lower)) {
      return lower as RawBodyLanguage;
    }
    if (lower === "javascript") {
      return "text";
    }
  }

  const ctHeader = headers.find(
    (h) => h.enabled && h.key.trim().toLowerCase() === "content-type",
  );
  if (ctHeader) {
    const ct = ctHeader.value.toLowerCase();
    if (ct.includes("json")) return "json";
    if (ct.includes("xml")) return "xml";
    if (ct.includes("html")) return "html";
    if (ct.includes("text/plain")) return "text";
  }

  const trimmed = rawText.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return "json";
  }
  if (trimmed.startsWith("<!DOCTYPE html") || trimmed.startsWith("<html")) {
    return "html";
  }
  if (trimmed.startsWith("<?xml") || trimmed.startsWith("<")) {
    return "xml";
  }
  return "text";
}

function extractBasename(pathStr: string): string {
  const leaf = pathStr.replace(/^.*[\\/]/, "").trim();
  return leaf || pathStr;
}

export function parsePostmanBody(
  raw: unknown,
  headers: KeyValueRow[],
  onWarning?: (message: string) => void,
): BodyConfig {
  if (!isPlainObject(raw)) {
    return createDefaultBody();
  }

  const obj = raw as PostmanBodyObject;
  if (obj.disabled === true) {
    return createDefaultBody();
  }

  const mode = toStringOrEmpty(obj.mode).trim().toLowerCase();

  if (mode === "raw") {
    const rawText = typeof obj.raw === "string" ? obj.raw : "";
    const lang = inferRawBodyLanguage(obj.options?.raw?.language, rawText, headers);
    return {
      ...createDefaultBody(),
      mode: "raw",
      rawLanguage: lang,
      raw: rawText,
    };
  }

  if (mode === "urlencoded") {
    const rows: KeyValueRow[] = [];
    if (Array.isArray(obj.urlencoded)) {
      for (const entry of obj.urlencoded) {
        if (!isPlainObject(entry)) continue;
        const kv = entry as PostmanKvEntry;
        rows.push(
          createKeyValueRow(
            toStringOrEmpty(kv.key),
            toStringOrEmpty(kv.value),
            kv.disabled !== true,
            extractDescription(kv.description),
          ),
        );
      }
    }
    return {
      ...createDefaultBody(),
      mode: "urlencoded",
      urlencoded: rows,
    };
  }

  if (mode === "formdata") {
    const rows: FormDataRow[] = [];
    if (Array.isArray(obj.formdata)) {
      for (const entry of obj.formdata) {
        if (!isPlainObject(entry)) continue;
        const kv = entry as PostmanKvEntry;
        const isFile = toStringOrEmpty(kv.type).trim().toLowerCase() === "file";
        if (isFile) {
          const srcRaw = Array.isArray(kv.src)
            ? toStringOrEmpty(kv.src[0])
            : toStringOrEmpty(kv.src);
          const row = createFormDataRow(
            toStringOrEmpty(kv.key),
            srcRaw,
            "file",
            kv.disabled !== true,
          );
          if (srcRaw) {
            row.fileName = extractBasename(srcRaw);
          }
          rows.push(row);
        } else {
          rows.push(
            createFormDataRow(
              toStringOrEmpty(kv.key),
              toStringOrEmpty(kv.value),
              "text",
              kv.disabled !== true,
            ),
          );
        }
      }
    }
    return {
      ...createDefaultBody(),
      mode: "formdata",
      formdata: rows,
    };
  }

  if (mode === "graphql" && isPlainObject(obj.graphql)) {
    const query = toStringOrEmpty(obj.graphql.query);
    const rawVars = obj.graphql.variables;
    let variables: unknown = undefined;
    if (typeof rawVars === "string" && rawVars.trim().length > 0) {
      try {
        variables = JSON.parse(rawVars);
      } catch {
        variables = rawVars;
      }
    } else if (isPlainObject(rawVars)) {
      variables = rawVars;
    }
    const payload =
      variables !== undefined ? { query, variables } : { query };
    return {
      ...createDefaultBody(),
      mode: "raw",
      rawLanguage: "json",
      raw: JSON.stringify(payload, null, 2),
    };
  }

  if (mode && mode !== "none" && onWarning) {
    onWarning(`Unsupported body mode "${mode}" defaulted to none`);
  }

  return createDefaultBody();
}

export function parsePostmanEvents(raw: unknown): ScriptConfig {
  const scripts = createDefaultScripts();
  if (!Array.isArray(raw)) return scripts;

  const preParts: string[] = [];
  const postParts: string[] = [];

  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    if (entry.disabled === true) continue;
    const listen = toStringOrEmpty(entry.listen).trim().toLowerCase();
    const scriptObj = entry.script;
    if (!isPlainObject(scriptObj)) continue;

    let code = "";
    if (Array.isArray(scriptObj.exec)) {
      code = scriptObj.exec.map((line) => toStringOrEmpty(line)).join("\n");
    } else if (typeof scriptObj.exec === "string") {
      code = scriptObj.exec;
    }

    if (!code.trim()) continue;
    if (listen === "prerequest") {
      preParts.push(code);
    } else if (listen === "test") {
      postParts.push(code);
    }
  }

  scripts.preRequest = preParts.join("\n\n");
  scripts.postResponse = postParts.join("\n\n");
  return scripts;
}

export function parsePostmanVariables(raw: unknown): EnvVariable[] {
  if (!Array.isArray(raw)) return [];
  const out: EnvVariable[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const key = toStringOrEmpty(entry.key).trim();
    const value = toStringOrEmpty(entry.value);
    if (!key && !value) continue;
    const typeStr = toStringOrEmpty(entry.type).trim().toLowerCase();
    out.push(
      createEnvVariable(
        key,
        value,
        entry.disabled !== true,
        typeStr === "secret",
      ),
    );
  }
  return out;
}

function exportPostmanEvents(scripts?: ScriptConfig): Record<string, unknown>[] | undefined {
  if (!scripts) return undefined;
  const events: Record<string, unknown>[] = [];
  if (scripts.preRequest.trim().length > 0) {
    events.push({
      listen: "prerequest",
      script: {
        type: "text/javascript",
        exec: scripts.preRequest.split(/\r?\n/),
      },
    });
  }
  if (scripts.postResponse.trim().length > 0) {
    events.push({
      listen: "test",
      script: {
        type: "text/javascript",
        exec: scripts.postResponse.split(/\r?\n/),
      },
    });
  }
  return events.length > 0 ? events : undefined;
}

function exportPostmanVariables(variables?: EnvVariable[]): Record<string, unknown>[] | undefined {
  if (!variables || variables.length === 0) return undefined;
  return variables.map((v) => {
    const out: Record<string, unknown> = {
      key: v.key,
      value: v.value,
      type: v.secret ? "secret" : "string",
    };
    if (!v.enabled) out.disabled = true;
    return out;
  });
}

export function extractCookieHeaderRows(rawHeaders: KeyValueRow[]): {
  headers: KeyValueRow[];
  cookies: KeyValueRow[];
} {
  const headers: KeyValueRow[] = [];
  let cookies: KeyValueRow[] = [];
  for (const h of rawHeaders) {
    if (h.key.trim().toLowerCase() === "cookie") {
      cookies = upsertCookieRows(
        cookies,
        parseCookieHeaderString(h.value, h.enabled),
      );
    } else {
      headers.push(h);
    }
  }
  return { headers, cookies };
}

function parsePostmanRequestItem(
  entry: PostmanItem,
  inheritedAuth: AuthConfig | undefined,
  now: number,
  onWarning?: (message: string) => void,
): CollectionRequestItem {
  const rawReq = entry.request;
  const reqObj: PostmanRequestObject =
    typeof rawReq === "string"
      ? { method: "GET", url: rawReq }
      : isPlainObject(rawReq)
        ? (rawReq as PostmanRequestObject)
        : {};

  const itemName =
    toStringOrEmpty(entry.name).trim() ||
    (typeof reqObj.url === "string" ? reqObj.url.trim() : "") ||
    "Untitled Request";

  const scopedWarn = onWarning
    ? (msg: string) => onWarning(`Request "${itemName}": ${msg}`)
    : undefined;

  const method = normalizeHttpMethod(reqObj.method);
  const { url, params, pathVariables } = parsePostmanUrl(reqObj.url);
  const { headers, cookies } = extractCookieHeaderRows(
    parsePostmanHeaders(reqObj.header),
  );
  const auth = parsePostmanAuth(reqObj.auth ?? entry.auth, inheritedAuth, scopedWarn);
  const body = parsePostmanBody(reqObj.body, headers, scopedWarn);
  const scripts = parsePostmanEvents(entry.event);

  const finalName =
    toStringOrEmpty(entry.name).trim() ||
    url ||
    "Untitled Request";

  const profileBehavior = isPlainObject(
    (entry as Record<string, unknown>).protocolProfileBehavior,
  )
    ? ((entry as Record<string, unknown>).protocolProfileBehavior as Record<
        string,
        unknown
      >)
    : null;
  const isWs =
    profileBehavior?.rustmanProtocol === "websocket" ||
    /^wss?:\/\//i.test(url.trim());
  const wsConfig = isWs
    ? ensureWebSocketConfig(
        isPlainObject(profileBehavior?.rustmanWs)
          ? (profileBehavior!.rustmanWs as Record<string, unknown>)
          : undefined,
      )
    : undefined;

  return {
    id: createId("req"),
    name: finalName,
    updatedAt: now,
    draft: createBlankRequestDraft({
      name: finalName,
      ...(isWs ? { protocol: "websocket" as const, ws: wsConfig } : {}),
      method: isWs ? "GET" : method,
      url,
      params,
      ...(pathVariables ? { pathVariables } : {}),
      headers,
      cookies,
      auth,
      body,
      scripts,
    }),
  };
}

function parseItemList(
  items: unknown[],
  inheritedAuth: AuthConfig | undefined,
  now: number,
  onWarning?: (message: string) => void,
): {
  folders: CollectionFolder[];
  requests: CollectionRequestItem[];
  requestCount: number;
} {
  const folders: CollectionFolder[] = [];
  const requests: CollectionRequestItem[] = [];
  let requestCount = 0;

  for (const rawEntry of items) {
    if (!isPlainObject(rawEntry)) continue;
    const entry = rawEntry as PostmanItem;

    if (Array.isArray(entry.item)) {
      const folderName = toStringOrEmpty(entry.name).trim() || "Untitled Folder";
      const folderWarn = onWarning
        ? (msg: string) => onWarning(`Folder "${folderName}": ${msg}`)
        : undefined;
      const folderAuth = entry.auth
        ? parsePostmanAuth(entry.auth, inheritedAuth, folderWarn)
        : inheritedAuth;
      const child = parseItemList(entry.item, folderAuth, now, onWarning);
      const folderScripts = parsePostmanEvents(entry.event);
      folders.push({
        id: createId("fld"),
        name: folderName,
        folders: child.folders,
        requests: child.requests,
        scripts: folderScripts,
      });
      requestCount += child.requestCount;
    } else if (entry.request !== undefined && entry.request !== null) {
      requests.push(parsePostmanRequestItem(entry, inheritedAuth, now, onWarning));
      requestCount += 1;
    }
  }

  return { folders, requests, requestCount };
}

/**
 * Parses an already-decoded Postman Collection v2.0 / v2.1 object into a
 * Rustman `Collection`, optionally reporting non-fatal conversion warnings.
 */
export function parsePostmanCollectionV2Object(
  parsed: Record<string, unknown>,
  options?: { onWarning?: (message: string) => void },
): {
  collection: Collection;
  requestCount: number;
  format: "v2.1" | "v2.0";
} {
  const doc = parsed as PostmanDocument;
  if (!isPlainObject(doc.info) || typeof doc.info.name !== "string" || !doc.info.name.trim()) {
    throw new Error("Invalid Postman Collection v2.1 JSON: missing info.name");
  }

  let format: "v2.1" | "v2.0" = "v2.1";
  if (doc.info.schema !== undefined) {
    if (typeof doc.info.schema !== "string") {
      throw new Error(
        "Invalid Postman Collection v2.1 JSON: info.schema must be a string",
      );
    }
    const lowerSchema = doc.info.schema.toLowerCase();
    if (lowerSchema.includes("/v1.") || lowerSchema.includes("collection/v1")) {
      throw new Error(
        "Unsupported Postman Collection v1 format; please export as Collection v2.1",
      );
    }
    if (lowerSchema.includes("/v2.0") || lowerSchema.includes("v2.0.")) {
      format = "v2.0";
    }
  }

  if (doc.item !== undefined && !Array.isArray(doc.item)) {
    throw new Error(
      "Invalid Postman Collection v2.1 JSON: 'item' must be an array",
    );
  }

  const now = Date.now();
  const onWarning = options?.onWarning;
  const collectionAuth = doc.auth
    ? parsePostmanAuth(doc.auth, undefined, onWarning)
    : undefined;
  const { folders, requests, requestCount } = parseItemList(
    Array.isArray(doc.item) ? doc.item : [],
    collectionAuth,
    now,
    onWarning,
  );

  const description = extractDescription(doc.info.description);
  const collectionScripts = parsePostmanEvents(doc.event);
  const collectionVariables = parsePostmanVariables(doc.variable);

  return {
    collection: {
      id: createId("col"),
      name: doc.info.name.trim(),
      ...(description ? { description } : {}),
      folders,
      requests,
      scripts: collectionScripts,
      variables: collectionVariables,
      createdAt: now,
      updatedAt: now,
    },
    requestCount,
    format,
  };
}

/**
 * Imports a Postman Collection v2.1 (and compatible v2.0) JSON document into a
 * Rustman `Collection` with full recursive folder support.
 */
export function importPostmanCollectionV21(jsonText: string): {
  collection: Collection;
  requestCount: number;
} {
  if (typeof jsonText !== "string" || jsonText.trim().length === 0) {
    throw new Error("Invalid Postman Collection v2.1 JSON: input is empty");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid Postman Collection v2.1 JSON: ${msg}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error(
      "Invalid Postman Collection v2.1 JSON: root must be a JSON object",
    );
  }

  const { collection, requestCount } = parsePostmanCollectionV2Object(parsed);
  return { collection, requestCount };
}

// ---------------------------------------------------------------------------
// Export to Postman Collection v2.1 JSON
// ---------------------------------------------------------------------------

function exportPostmanUrl(
  rawUrl: string,
  params: KeyValueRow[],
  pathVariables?: KeyValueRow[],
): Record<string, unknown> {
  const result: Record<string, unknown> = { raw: rawUrl };
  const trimmed = rawUrl.trim();

  if (trimmed.length > 0) {
    let rest = trimmed;

    // Extract hash fragment
    const hashIdx = rest.indexOf("#");
    let hash = "";
    if (hashIdx >= 0) {
      hash = rest.slice(hashIdx + 1);
      rest = rest.slice(0, hashIdx);
    }

    // Strip query string for structural host/path parsing
    const qIdx = rest.indexOf("?");
    if (qIdx >= 0) {
      rest = rest.slice(0, qIdx);
    }

    // Extract protocol (e.g. https://)
    const protoMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(rest);
    if (protoMatch) {
      result.protocol = protoMatch[1];
      rest = rest.slice(protoMatch[0].length);
    }

    // Split authority (host[:port]) and path
    const slashIdx = rest.indexOf("/");
    const authority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    const pathPart = slashIdx >= 0 ? rest.slice(slashIdx + 1) : "";

    if (authority) {
      // Only treat trailing :digits as a port so `{{var}}` is never split
      const portMatch = /^(.*):(\d+)$/.exec(authority);
      const hostRaw = portMatch ? portMatch[1] : authority;
      if (portMatch) {
        result.port = portMatch[2];
      }
      if (hostRaw) {
        // Don't split inside {{template.var}} placeholders
        result.host =
          hostRaw.includes("{{") && !hostRaw.replace(/\{\{[^}]*\}\}/g, "").includes(".")
            ? [hostRaw]
            : hostRaw.split(".");
      }
    }

    if (pathPart.length > 0) {
      result.path = pathPart.split("/");
    }

    if (hash.length > 0) {
      result.hash = hash;
    }
  }

  if (params.length > 0) {
    result.query = params.map((p) => {
      const q: Record<string, unknown> = {
        key: p.key,
        value: p.value,
      };
      if (!p.enabled) q.disabled = true;
      if (p.description) q.description = p.description;
      return q;
    });
  }

  if (pathVariables && pathVariables.length > 0) {
    result.variable = pathVariables.map((p) => {
      const v: Record<string, unknown> = { key: p.key, value: p.value };
      if (!p.enabled) v.disabled = true;
      if (p.description) v.description = p.description;
      return v;
    });
  }

  return result;
}

function exportPostmanAuth(auth: AuthConfig): Record<string, unknown> | undefined {
  if (auth.type === "none") return undefined;

  if (auth.type === "bearer") {
    return {
      type: "bearer",
      bearer: [{ key: "token", value: auth.bearerToken, type: "string" }],
    };
  }

  if (auth.type === "basic") {
    return {
      type: "basic",
      basic: [
        { key: "username", value: auth.basicUsername, type: "string" },
        { key: "password", value: auth.basicPassword, type: "string" },
      ],
    };
  }

  if (auth.type === "apikey") {
    return {
      type: "apikey",
      apikey: [
        { key: "key", value: auth.apiKeyName, type: "string" },
        { key: "value", value: auth.apiKeyValue, type: "string" },
        { key: "in", value: auth.apiKeyIn, type: "string" },
      ],
    };
  }

  return undefined;
}

function exportPostmanBody(body: BodyConfig): Record<string, unknown> | undefined {
  if (body.mode === "none") return undefined;

  if (body.mode === "raw") {
    return {
      mode: "raw",
      raw: body.raw,
      options: {
        raw: {
          language: body.rawLanguage,
        },
      },
    };
  }

  if (body.mode === "urlencoded") {
    return {
      mode: "urlencoded",
      urlencoded: body.urlencoded.map((row) => {
        const entry: Record<string, unknown> = {
          key: row.key,
          value: row.value,
          type: "text",
        };
        if (!row.enabled) entry.disabled = true;
        if (row.description) entry.description = row.description;
        return entry;
      }),
    };
  }

  if (body.mode === "formdata") {
    return {
      mode: "formdata",
      formdata: body.formdata.map((row) => {
        if (row.type === "file") {
          const entry: Record<string, unknown> = {
            key: row.key,
            type: "file",
            src: row.value || row.fileName || "",
          };
          if (!row.enabled) entry.disabled = true;
          return entry;
        }
        const entry: Record<string, unknown> = {
          key: row.key,
          value: row.value,
          type: "text",
        };
        if (!row.enabled) entry.disabled = true;
        return entry;
      }),
    };
  }

  return undefined;
}

function exportRequestItem(item: CollectionRequestItem): Record<string, unknown> {
  const { draft } = item;
  const headers: Record<string, unknown>[] = [];
  const explicitEnabledCookies: string[] = [];

  for (const h of draft.headers) {
    if (h.key.trim().toLowerCase() === "cookie" && h.enabled) {
      if (h.value.trim().length > 0) {
        explicitEnabledCookies.push(h.value.trim());
      }
      continue;
    }
    const entry: Record<string, unknown> = {
      key: h.key,
      value: h.value,
      type: "text",
    };
    if (!h.enabled) entry.disabled = true;
    if (h.description) entry.description = h.description;
    headers.push(entry);
  }

  const mergedEnabledCookie = mergeCookieHeaderValue(
    explicitEnabledCookies.join("; "),
    draft.cookies,
  );
  if (mergedEnabledCookie.length > 0) {
    headers.push({
      key: "Cookie",
      value: mergedEnabledCookie,
      type: "text",
    });
  }

  const disabledCookieRows = (draft.cookies ?? []).filter(
    (c) => !c.enabled && c.key.trim().length > 0,
  );
  if (disabledCookieRows.length > 0) {
    headers.push({
      key: "Cookie",
      value: disabledCookieRows
        .map((c) => `${c.key.trim()}=${c.value}`)
        .join("; "),
      type: "text",
      disabled: true,
    });
  }

  const requestObj: Record<string, unknown> = {
    method: draft.method,
    header: headers,
    url: exportPostmanUrl(draft.url, draft.params, draft.pathVariables),
  };

  const auth = exportPostmanAuth(draft.auth);
  if (auth) {
    requestObj.auth = auth;
  }

  const body = exportPostmanBody(draft.body);
  if (body) {
    requestObj.body = body;
  }

  const out: Record<string, unknown> = {
    name: item.name || draft.name,
    request: requestObj,
    response: [],
  };
  if (isWebSocketDraft(draft)) {
    out.protocolProfileBehavior = {
      rustmanProtocol: "websocket",
      ...(draft.ws ? { rustmanWs: draft.ws } : {}),
    };
  }
  // Declarative checks have no Postman form; they become test-script code.
  const checksCode = checksToPostmanScript(draft.assertions, draft.extractors);
  const events = exportPostmanEvents(
    checksCode
      ? {
          ...draft.scripts,
          postResponse: draft.scripts.postResponse.trim()
            ? `${draft.scripts.postResponse}\n\n${checksCode}`
            : checksCode,
        }
      : draft.scripts,
  );
  if (events) {
    out.event = events;
  }
  return out;
}

function exportFolder(folder: CollectionFolder): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: folder.name,
    item: [
      ...folder.folders.map(exportFolder),
      ...folder.requests.map(exportRequestItem),
    ],
  };
  const events = exportPostmanEvents(folder.scripts);
  if (events) {
    out.event = events;
  }
  return out;
}

/**
 * Exports a Rustman `Collection` (including nested folders, headers, query
 * params, auth, all body modes, scripts, and collection variables) to
 * Postman Collection v2.1 JSON format.
 */
export function exportPostmanCollectionV21(collection: Collection): string {
  const info: Record<string, unknown> = {
    _postman_id: collection.id,
    name: collection.name,
    schema: POSTMAN_V21_SCHEMA,
  };
  if (collection.description) {
    info.description = collection.description;
  }

  const doc: Record<string, unknown> = {
    info,
    item: [
      ...collection.folders.map(exportFolder),
      ...collection.requests.map(exportRequestItem),
    ],
  };
  const events = exportPostmanEvents(collection.scripts);
  if (events) {
    doc.event = events;
  }
  const variables = exportPostmanVariables(collection.variables);
  if (variables) {
    doc.variable = variables;
  }

  return JSON.stringify(doc, null, 2);
}
