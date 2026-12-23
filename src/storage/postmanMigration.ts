/**
 * One-Click Postman Migration Engine & Data Layer.
 *
 * Supports:
 * - OS-aware local Postman desktop backup auto-detection (`macos` / `windows` / `linux`)
 * - Pure-TS `.zip` archive extraction (Stored method 0 & Deflate method 8 via LLRT `zlib.inflateRawSync`)
 * - Postman Data Dump (`backup-*.json`), standalone Collection v2.1 / v2.0 / v1,
 *   Environment JSON, Globals JSON, and History entries
 * - Pure, deterministic, selective migration with conflict resolution (`skip`, `overwrite`, `keep-both`)
 */

import * as fs from "fs/promises";
import * as os from "os";
import { parsePostmanAuthObject } from "./postmanAuth";
import { inflateRawSync } from "zlib";
import { applyQueryParamsToUrl, parseQueryParamsFromUrl } from "../engine";
import type {
  LocalPostmanBackupInfo,
  LocalPostmanDetectionResult,
  MigrationExecutionResult,
  MigrationItemOutcome,
  MigrationOptions,
  MigrationReport,
  MigrationSelection,
  MigrationSourceInput,
  MigrationWarning,
  PostmanMigrationScanResult,
  ScannedCollectionItem,
  ScannedEnvironmentItem,
} from "../types/migration";
import type {
  AuthConfig,
  BodyConfig,
  Collection,
  CollectionFolder,
  CollectionRequestItem,
  EnvVariable,
  Environment,
  FormDataRow,
  HistoryEntry,
  KeyValueRow,
  ScriptConfig,
  StoredHistoryEntry,
} from "../types/models";
import {
  cloneAuth,
  cloneRequestDraft,
  createBlankRequestDraft,
  createDefaultAuth,
  createDefaultBody,
  createDefaultScripts,
  createEnvVariable,
  createFormDataRow,
  createId,
  createKeyValueRow,
  ensureScripts,
  hasAnyScript,
} from "../types/models";
import {
  extractCookieHeaderRows,
  extractDescription,
  inferRawBodyLanguage,
  isPlainObject,
  normalizeHttpMethod,
  parsePostmanAuth,
  parsePostmanBody,
  parsePostmanCollectionV2Object,
  parsePostmanEvents,
  parsePostmanHeaders,
  parsePostmanUrl,
  parsePostmanVariables,
  toStringOrEmpty,
} from "./postman";

/** Matches workspace history cap without importing state layer. */
export const MAX_HISTORY_ENTRIES = 200;

const MAX_ZIP_ENTRIES = 2000;
const MAX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Local Postman Backup Detection & Reading
// ---------------------------------------------------------------------------

export interface LocalDetectDirentLike {
  readonly name: string;
  isDirectory(): boolean;
}

export interface LocalDetectStatsLike {
  readonly size: number;
  readonly mtimeMs: number;
  isFile(): boolean;
  isDirectory(): boolean;
}

export interface LocalDetectFsLike {
  readdir(
    path: string,
    options: { withFileTypes: true },
  ): Promise<LocalDetectDirentLike[]>;
  stat(path: string): Promise<LocalDetectStatsLike>;
  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: "utf8"): Promise<string>;
}

export interface LocalDetectDeps {
  platform?: () => string;
  homedir?: () => string;
  fsImpl?: LocalDetectFsLike;
}

function getErrorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "";
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function isNotFoundError(err: unknown): boolean {
  const code = getErrorCode(err);
  if (code === "ENOENT") return true;
  const msg = getErrorMessage(err);
  return msg.includes("ENOENT") || msg.toLowerCase().includes("no such file");
}

function isAccessDeniedError(err: unknown): boolean {
  const code = getErrorCode(err);
  if (
    code === "ERR_ACCESS_DENIED" ||
    code === "EACCES" ||
    code === "EPERM" ||
    code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM"
  ) {
    return true;
  }
  const msg = getErrorMessage(err).toLowerCase();
  return (
    msg.includes("err_access_denied") ||
    msg.includes("permission denied") ||
    msg.includes("access denied") ||
    msg.includes("capability")
  );
}

function extractFilename(filePath: string): string {
  const leaf = filePath.replace(/^.*[\\/]/, "").trim();
  return leaf || filePath;
}

function getCandidatePostmanDirs(platform: string, home: string): string[] {
  const cleanHome = home.replace(/[\\/]+$/, "");
  if (!cleanHome) return [];

  const normalized = platform.trim().toLowerCase();
  if (normalized === "macos" || normalized === "darwin") {
    return [`${cleanHome}/Library/Application Support/Postman`];
  }
  if (normalized === "windows" || normalized === "win32") {
    return [`${cleanHome}/AppData/Roaming/Postman`];
  }
  if (normalized === "linux") {
    return [`${cleanHome}/.config/Postman`];
  }
  return [];
}

function isCandidateBackupFilename(name: string): boolean {
  if (!name || name.startsWith(".")) return false;
  const lower = name.toLowerCase();
  return lower.endsWith(".json") || lower.endsWith(".zip");
}

function isPostmanAutoBackupName(name: string): boolean {
  return /^backup-.*\.json$/i.test(name);
}

/**
 * Scans the OS-specific local Postman desktop directory for `backup-*.json`
 * and `.json`/`.zip` files, sorted newest-first with size and modification time.
 */
export async function detectLocalPostmanBackups(
  deps?: LocalDetectDeps,
): Promise<LocalPostmanDetectionResult> {
  let platform = "unknown";
  let home = "";

  try {
    platform = deps?.platform ? deps.platform() : os.platform();
  } catch (err) {
    return {
      status: "unavailable",
      platform: "unknown",
      searchedDirs: [],
      backups: [],
      message: `Unable to determine platform: ${getErrorMessage(err)}`,
    };
  }

  try {
    home = deps?.homedir ? deps.homedir() : os.homedir();
  } catch (err) {
    return {
      status: "unavailable",
      platform,
      searchedDirs: [],
      backups: [],
      message: `Unable to resolve home directory: ${getErrorMessage(err)}`,
    };
  }

  const searchedDirs = getCandidatePostmanDirs(platform, home);
  if (searchedDirs.length === 0) {
    return {
      status: "unavailable",
      platform,
      searchedDirs: [],
      backups: [],
      message: `Local Postman auto-detect is not supported on platform "${platform}".`,
    };
  }

  const fsImpl: LocalDetectFsLike = deps?.fsImpl ?? fs;
  const backups: LocalPostmanBackupInfo[] = [];
  let sawAccessError = false;
  let lastAccessMessage = "";

  for (const dir of searchedDirs) {
    let entries: LocalDetectDirentLike[];
    try {
      entries = await fsImpl.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (isNotFoundError(err)) {
        continue;
      }
      if (isAccessDeniedError(err)) {
        sawAccessError = true;
        lastAccessMessage = getErrorMessage(err);
        continue;
      }
      sawAccessError = true;
      lastAccessMessage = getErrorMessage(err);
      continue;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      if (!isCandidateBackupFilename(entry.name)) continue;

      const fullPath = `${dir}/${entry.name}`;
      try {
        const st = await fsImpl.stat(fullPath);
        if (!st.isFile()) continue;
        backups.push({
          id: createId("lpb"),
          path: fullPath,
          filename: entry.name,
          sizeBytes: Number.isFinite(st.size) ? st.size : 0,
          mtimeMs: Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0,
          directory: dir,
        });
      } catch {
        // Ignore individual unreadable entries
      }
    }
  }

  backups.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    const aBackup = isPostmanAutoBackupName(a.filename) ? 1 : 0;
    const bBackup = isPostmanAutoBackupName(b.filename) ? 1 : 0;
    if (bBackup !== aBackup) return bBackup - aBackup;
    return a.filename.localeCompare(b.filename);
  });

  if (backups.length > 0) {
    return {
      status: "found",
      platform,
      searchedDirs,
      backups,
    };
  }

  if (sawAccessError) {
    return {
      status: "unavailable",
      platform,
      searchedDirs,
      backups: [],
      message:
        lastAccessMessage ||
        "Filesystem access to the local Postman directory is unavailable.",
    };
  }

  return {
    status: "not_found",
    platform,
    searchedDirs,
    backups: [],
    message: "No Postman backup or export files were found in local Postman directories.",
  };
}

/**
 * Reads a local Postman backup or export file as UTF-8 text (`.json`) or raw bytes (`.zip`).
 */
export async function readLocalPostmanBackup(
  filePath: string,
  deps?: LocalDetectDeps,
): Promise<MigrationSourceInput> {
  const fsImpl: LocalDetectFsLike = deps?.fsImpl ?? fs;
  const filename = extractFilename(filePath);
  if (filename.toLowerCase().endsWith(".zip")) {
    const content = await fsImpl.readFile(filePath);
    return { name: filename, content };
  }
  const content = await fsImpl.readFile(filePath, "utf8");
  return { name: filename, content };
}

// ---------------------------------------------------------------------------
// Pure-TS ZIP Extractor (Stored method 0 & Deflate method 8 via zlib.inflateRawSync)
// ---------------------------------------------------------------------------

const textDecoder = new TextDecoder("utf-8");

function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

function looksLikeZipBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  // PK\x03\x04 (local header) or PK\x05\x06 (empty archive EOCD)
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06))
  );
}

function findEocdOffset(bytes: Uint8Array, view: DataView): number {
  const minOffset = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen <= bytes.length) {
        return i;
      }
    }
  }
  return -1;
}

function shouldSkipZipEntry(entryName: string): boolean {
  if (!entryName || entryName.endsWith("/")) return true;
  if (entryName.startsWith("__MACOSX/") || entryName.includes("/__MACOSX/")) {
    return true;
  }
  const leaf = extractFilename(entryName);
  if (leaf.startsWith("._") || leaf === ".DS_Store") return true;
  return false;
}

/**
 * Unpacks JSON entries from a Postman Export Data `.zip` archive using
 * LLRT's `zlib.inflateRawSync` with zero external dependencies.
 */
export function extractPostmanZipEntries(
  bytes: Uint8Array,
  sourceName: string,
  warnings: MigrationWarning[],
): MigrationSourceInput[] {
  const extracted: MigrationSourceInput[] = [];
  if (bytes.length < 22) {
    warnings.push({
      sourceName,
      scope: "source",
      message: "Invalid or truncated ZIP archive.",
    });
    return extracted;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEocdOffset(bytes, view);
  if (eocdOffset < 0) {
    warnings.push({
      sourceName,
      scope: "source",
      message: "Could not locate ZIP End of Central Directory record.",
    });
    return extracted;
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (cdOffset + cdSize > bytes.length) {
    warnings.push({
      sourceName,
      scope: "source",
      message: "ZIP Central Directory extends past end of file.",
    });
    return extracted;
  }

  const limit = Math.min(totalEntries, MAX_ZIP_ENTRIES);
  if (totalEntries > MAX_ZIP_ENTRIES) {
    warnings.push({
      sourceName,
      scope: "source",
      message: `ZIP archive contains ${totalEntries} entries; scanning first ${MAX_ZIP_ENTRIES}.`,
    });
  }

  let pos = cdOffset;
  for (let i = 0; i < limit; i += 1) {
    if (pos + 46 > bytes.length) {
      warnings.push({
        sourceName,
        scope: "source",
        message: "Truncated ZIP Central Directory entry.",
      });
      break;
    }

    const sig = view.getUint32(pos, true);
    if (sig !== 0x02014b50) {
      warnings.push({
        sourceName,
        scope: "source",
        message: "Unexpected ZIP Central Directory signature.",
      });
      break;
    }

    const compressionMethod = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > bytes.length) {
      warnings.push({
        sourceName,
        scope: "source",
        message: "Truncated ZIP entry filename.",
      });
      break;
    }

    const entryName = decodeUtf8(bytes.subarray(nameStart, nameEnd));
    pos = nameEnd + extraLen + commentLen;

    if (shouldSkipZipEntry(entryName)) {
      continue;
    }

    if (!entryName.toLowerCase().endsWith(".json")) {
      continue;
    }

    const entryLabel = `${sourceName}/${entryName}`;

    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      warnings.push({
        sourceName: entryLabel,
        scope: "source",
        message: `Skipped oversized ZIP entry (${uncompressedSize} bytes).`,
      });
      continue;
    }

    if (localHeaderOffset + 30 > bytes.length) {
      warnings.push({
        sourceName: entryLabel,
        scope: "source",
        message: "ZIP local file header offset out of bounds.",
      });
      continue;
    }

    const localSig = view.getUint32(localHeaderOffset, true);
    if (localSig !== 0x04034b50) {
      warnings.push({
        sourceName: entryLabel,
        scope: "source",
        message: "Invalid ZIP local file header signature.",
      });
      continue;
    }

    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;

    if (dataEnd > bytes.length) {
      warnings.push({
        sourceName: entryLabel,
        scope: "source",
        message: "ZIP entry payload extends past end of archive.",
      });
      continue;
    }

    const compressedSlice = bytes.subarray(dataStart, dataEnd);
    let rawBytes: Uint8Array;

    if (compressionMethod === 0) {
      rawBytes = compressedSlice;
    } else if (compressionMethod === 8) {
      try {
        const inflated = inflateRawSync(compressedSlice);
        rawBytes = new Uint8Array(
          inflated.buffer,
          inflated.byteOffset,
          inflated.byteLength,
        );
      } catch (err) {
        warnings.push({
          sourceName: entryLabel,
          scope: "source",
          message: `Failed to inflate ZIP entry: ${getErrorMessage(err)}`,
        });
        continue;
      }
    } else {
      warnings.push({
        sourceName: entryLabel,
        scope: "source",
        message: `Unsupported ZIP compression method (${compressionMethod}); only Stored (0) and Deflate (8) are supported.`,
      });
      continue;
    }

    extracted.push({
      name: entryLabel,
      content: decodeUtf8(rawBytes),
    });
  }

  return extracted;
}

// ---------------------------------------------------------------------------
// Variable / Environment / Globals Parsing
// ---------------------------------------------------------------------------

function extractPostmanVarValue(entry: Record<string, unknown>): string {
  const val = entry.value;
  const current = entry.currentValue;
  const initial = entry.initialValue;
  if (typeof val === "string" && val.length > 0) return val;
  if (typeof current === "string" && current.length > 0) return current;
  if (typeof initial === "string" && initial.length > 0) return initial;
  if (val !== undefined && val !== null) return toStringOrEmpty(val);
  if (current !== undefined && current !== null) return toStringOrEmpty(current);
  if (initial !== undefined && initial !== null) return toStringOrEmpty(initial);
  return "";
}

function parseEnvironmentVariablesList(raw: unknown): EnvVariable[] {
  if (!Array.isArray(raw)) return [];
  const out: EnvVariable[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const key = toStringOrEmpty(entry.key).trim();
    const value = extractPostmanVarValue(entry);
    if (!key && !value) continue;
    const enabled = entry.enabled !== false && entry.disabled !== true;
    const typeStr = toStringOrEmpty(entry.type).trim().toLowerCase();
    out.push(createEnvVariable(key, value, enabled, typeStr === "secret"));
  }
  return out;
}

function parsePostmanEnvironmentObject(
  doc: Record<string, unknown>,
  sourceName: string,
  now: number,
): ScannedEnvironmentItem {
  const name =
    toStringOrEmpty(doc.name).trim() ||
    extractFilename(sourceName).replace(/\.json$/i, "") ||
    "Imported Environment";
  const variables = parseEnvironmentVariablesList(doc.values);
  const env: Environment = {
    id: createId("env"),
    name,
    variables,
    updatedAt: now,
  };
  return {
    scanId: createId("scan_env"),
    sourceName,
    environment: env,
    variableCount: variables.length,
  };
}

// ---------------------------------------------------------------------------
// Collection Metrics Helpers
// ---------------------------------------------------------------------------

function countFolderMetrics(folders: CollectionFolder[]): {
  folderCount: number;
  requestCount: number;
  hasScripts: boolean;
} {
  let folderCount = 0;
  let requestCount = 0;
  let hasScripts = false;

  for (const folder of folders) {
    folderCount += 1;
    if (hasAnyScript(folder.scripts)) hasScripts = true;
    for (const req of folder.requests) {
      requestCount += 1;
      if (hasAnyScript(req.draft.scripts)) hasScripts = true;
    }
    const child = countFolderMetrics(folder.folders);
    folderCount += child.folderCount;
    requestCount += child.requestCount;
    if (child.hasScripts) hasScripts = true;
  }

  return { folderCount, requestCount, hasScripts };
}

function computeCollectionMetrics(collection: Collection): {
  folderCount: number;
  requestCount: number;
  variableCount: number;
  hasScripts: boolean;
} {
  let hasScripts = hasAnyScript(collection.scripts);
  let requestCount = collection.requests.length;
  for (const req of collection.requests) {
    if (hasAnyScript(req.draft.scripts)) hasScripts = true;
  }
  const child = countFolderMetrics(collection.folders);
  return {
    folderCount: child.folderCount,
    requestCount: requestCount + child.requestCount,
    variableCount: collection.variables?.length ?? 0,
    hasScripts: hasScripts || child.hasScripts,
  };
}

// ---------------------------------------------------------------------------
// Postman Collection v1 Parser
// ---------------------------------------------------------------------------

function parseV1Auth(
  rawAuth: unknown,
  currentHelper: unknown,
  helperAttributes: unknown,
  inherited: AuthConfig | undefined,
  onWarning?: (msg: string) => void,
): AuthConfig {
  void inherited;
  if (isPlainObject(rawAuth)) {
    return parsePostmanAuthObject(rawAuth, "inherit", onWarning);
  }

  // No helper: the folder's or collection's auth applies.
  const helper = toStringOrEmpty(currentHelper).trim().toLowerCase();
  if (!helper || helper === "normal") {
    return createDefaultAuth("inherit");
  }
  if (helper === "none" || helper === "noauth") {
    return createDefaultAuth("none");
  }

  const attrs = isPlainObject(helperAttributes) ? helperAttributes : {};
  if (helper === "bearerauth" || helper === "bearer") {
    return {
      ...createDefaultAuth(),
      type: "bearer",
      bearerToken: toStringOrEmpty(attrs.token),
    };
  }
  if (helper === "basicauth" || helper === "basic") {
    return {
      ...createDefaultAuth(),
      type: "basic",
      basicUsername: toStringOrEmpty(attrs.username),
      basicPassword: toStringOrEmpty(attrs.password),
    };
  }
  if (helper === "apikeyauth" || helper === "apikey") {
    const keyIn =
      toStringOrEmpty(attrs.in ?? attrs.addTo).trim().toLowerCase() === "query"
        ? "query"
        : "header";
    return {
      ...createDefaultAuth(),
      type: "apikey",
      apiKeyName: toStringOrEmpty(attrs.key) || "X-API-Key",
      apiKeyValue: toStringOrEmpty(attrs.value),
      apiKeyIn: keyIn,
    };
  }

  if (onWarning) {
    onWarning(`Unsupported v1 auth helper "${helper}" defaulted to none`);
  }
  return createDefaultAuth();
}

function parseV1Headers(req: Record<string, unknown>): KeyValueRow[] {
  if (Array.isArray(req.headerData) && req.headerData.length > 0) {
    const rows: KeyValueRow[] = [];
    for (const entry of req.headerData) {
      if (!isPlainObject(entry)) continue;
      const key = toStringOrEmpty(entry.key);
      const value = toStringOrEmpty(entry.value);
      if (!key && !value) continue;
      rows.push(
        createKeyValueRow(
          key,
          value,
          entry.enabled !== false && entry.disabled !== true,
          extractDescription(entry.description),
        ),
      );
    }
    return rows;
  }
  return parsePostmanHeaders(req.headers);
}

function parseV1UrlAndParams(req: Record<string, unknown>): {
  url: string;
  params: KeyValueRow[];
} {
  let url = toStringOrEmpty(req.url).trim();
  if (Array.isArray(req.queryParams) && req.queryParams.length > 0) {
    const params: KeyValueRow[] = [];
    for (const entry of req.queryParams) {
      if (!isPlainObject(entry)) continue;
      params.push(
        createKeyValueRow(
          toStringOrEmpty(entry.key),
          toStringOrEmpty(entry.value),
          entry.enabled !== false && entry.disabled !== true,
          extractDescription(entry.description),
        ),
      );
    }
    const hashIdx = url.indexOf("#");
    const beforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
    if (!beforeHash.includes("?") && params.some((p) => p.enabled && (p.key || p.value))) {
      url = applyQueryParamsToUrl(url, params);
    }
    return { url, params };
  }
  return {
    url,
    params: parseQueryParamsFromUrl(url),
  };
}

function parseV1Body(
  req: Record<string, unknown>,
  headers: KeyValueRow[],
  onWarning?: (msg: string) => void,
): BodyConfig {
  const mode = toStringOrEmpty(req.dataMode).trim().toLowerCase();
  if (!mode || mode === "none") {
    return createDefaultBody();
  }

  if (mode === "raw") {
    const rawText =
      typeof req.rawModeData === "string"
        ? req.rawModeData
        : typeof req.data === "string"
          ? req.data
          : "";
    const lang = inferRawBodyLanguage(undefined, rawText, headers);
    return {
      ...createDefaultBody(),
      mode: "raw",
      rawLanguage: lang,
      raw: rawText,
    };
  }

  if (mode === "urlencoded") {
    const rows: KeyValueRow[] = [];
    if (Array.isArray(req.data)) {
      for (const entry of req.data) {
        if (!isPlainObject(entry)) continue;
        rows.push(
          createKeyValueRow(
            toStringOrEmpty(entry.key),
            toStringOrEmpty(entry.value),
            entry.enabled !== false && entry.disabled !== true,
            extractDescription(entry.description),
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

  if (mode === "params" || mode === "formdata") {
    const rows: FormDataRow[] = [];
    if (Array.isArray(req.data)) {
      for (const entry of req.data) {
        if (!isPlainObject(entry)) continue;
        const isFile = toStringOrEmpty(entry.type).trim().toLowerCase() === "file";
        if (isFile) {
          const srcRaw = Array.isArray(entry.src)
            ? toStringOrEmpty(entry.src[0])
            : toStringOrEmpty(entry.src ?? entry.value);
          const row = createFormDataRow(
            toStringOrEmpty(entry.key),
            srcRaw,
            "file",
            entry.enabled !== false && entry.disabled !== true,
          );
          if (srcRaw) {
            row.fileName = extractFilename(srcRaw);
          }
          rows.push(row);
        } else {
          rows.push(
            createFormDataRow(
              toStringOrEmpty(entry.key),
              toStringOrEmpty(entry.value),
              "text",
              entry.enabled !== false && entry.disabled !== true,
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

  if (mode === "graphql" && isPlainObject(req.graphqlModeData)) {
    const query = toStringOrEmpty(req.graphqlModeData.query);
    const rawVars = req.graphqlModeData.variables;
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
    const payload = variables !== undefined ? { query, variables } : { query };
    return {
      ...createDefaultBody(),
      mode: "raw",
      rawLanguage: "json",
      raw: JSON.stringify(payload, null, 2),
    };
  }

  if (onWarning) {
    onWarning(`Unsupported v1 body mode "${mode}" defaulted to none`);
  }
  return createDefaultBody();
}

function parseV1Scripts(obj: Record<string, unknown>): ScriptConfig {
  const fromEvents = parsePostmanEvents(obj.events ?? obj.event);
  const preParts: string[] = [];
  const postParts: string[] = [];

  if (fromEvents.preRequest.trim()) preParts.push(fromEvents.preRequest);
  if (typeof obj.preRequestScript === "string" && obj.preRequestScript.trim()) {
    preParts.push(obj.preRequestScript);
  }
  if (fromEvents.postResponse.trim()) postParts.push(fromEvents.postResponse);
  if (typeof obj.tests === "string" && obj.tests.trim()) {
    postParts.push(obj.tests);
  }

  return {
    preRequest: preParts.join("\n\n"),
    postResponse: postParts.join("\n\n"),
  };
}

function parseV1RequestItem(
  req: Record<string, unknown>,
  inheritedAuth: AuthConfig | undefined,
  now: number,
  onWarning?: (msg: string) => void,
): CollectionRequestItem {
  const method = normalizeHttpMethod(req.method);
  const { url, params } = parseV1UrlAndParams(req);
  const name = toStringOrEmpty(req.name).trim() || url || "Untitled Request";
  const scopedWarn = onWarning
    ? (msg: string) => onWarning(`Request "${name}": ${msg}`)
    : undefined;
  const { headers, cookies } = extractCookieHeaderRows(parseV1Headers(req));
  const auth = parseV1Auth(
    req.auth,
    req.currentHelper,
    req.helperAttributes,
    inheritedAuth,
    scopedWarn,
  );
  const body = parseV1Body(req, headers, scopedWarn);
  const scripts = parseV1Scripts(req);

  return {
    id: createId("req"),
    name,
    updatedAt: now,
    draft: createBlankRequestDraft({
      name,
      method,
      url,
      params,
      headers,
      cookies,
      auth,
      body,
      scripts,
    }),
  };
}

function parsePostmanCollectionV1Object(
  doc: Record<string, unknown>,
  sourceName: string,
  warnings: MigrationWarning[],
): ScannedCollectionItem {
  const now = Date.now();
  const colName = toStringOrEmpty(doc.name).trim() || "Imported Collection";
  const emitWarning = (message: string) => {
    warnings.push({
      sourceName,
      scope: "collection",
      message: `${colName}: ${message}`,
    });
  };

  const collectionAuth = doc.auth
    ? parsePostmanAuthObject(doc.auth, "none", emitWarning)
    : undefined;

  const rawRequests = Array.isArray(doc.requests) ? doc.requests : [];
  const rawFolders = Array.isArray(doc.folders) ? doc.folders : [];

  const requestById = new Map<string, Record<string, unknown>>();
  const orderedRequestIds: string[] = [];
  for (const r of rawRequests) {
    if (!isPlainObject(r)) continue;
    const rid = toStringOrEmpty(r.id).trim() || createId("v1req");
    requestById.set(rid, r);
    orderedRequestIds.push(rid);
  }

  const folderById = new Map<string, Record<string, unknown>>();
  const allFolderIds: string[] = [];
  for (const f of rawFolders) {
    if (!isPlainObject(f)) continue;
    const fid = toStringOrEmpty(f.id).trim() || createId("v1fld");
    folderById.set(fid, f);
    allFolderIds.push(fid);
  }

  // Determine parent->child folder relationships from both `folders_order` and child `folder` pointers
  const childFoldersOf = new Map<string, string[]>();
  const childFolderSet = new Set<string>();

  for (const [fid, fObj] of folderById.entries()) {
    if (Array.isArray(fObj.folders_order)) {
      const list = childFoldersOf.get(fid) ?? [];
      for (const rawChildId of fObj.folders_order) {
        const cid = toStringOrEmpty(rawChildId).trim();
        if (cid && folderById.has(cid) && cid !== fid && !list.includes(cid)) {
          list.push(cid);
          childFolderSet.add(cid);
        }
      }
      childFoldersOf.set(fid, list);
    }
  }

  for (const [fid, fObj] of folderById.entries()) {
    const parentId = toStringOrEmpty(fObj.folder).trim();
    if (parentId && folderById.has(parentId) && parentId !== fid) {
      const list = childFoldersOf.get(parentId) ?? [];
      if (!list.includes(fid)) {
        list.push(fid);
      }
      childFoldersOf.set(parentId, list);
      childFolderSet.add(fid);
    }
  }

  const placedRequests = new Set<string>();
  const visitedFolders = new Set<string>();

  function buildFolder(
    fid: string,
    inheritedAuth: AuthConfig | undefined,
  ): CollectionFolder | null {
    if (visitedFolders.has(fid)) return null;
    const fObj = folderById.get(fid);
    if (!fObj) return null;
    visitedFolders.add(fid);

    const folderName = toStringOrEmpty(fObj.name).trim() || "Untitled Folder";
    const folderWarn = (msg: string) => emitWarning(`Folder "${folderName}": ${msg}`);
    const folderAuth = fObj.auth
      ? parsePostmanAuthObject(fObj.auth, "inherit", folderWarn)
      : undefined;

    const requests: CollectionRequestItem[] = [];
    if (Array.isArray(fObj.order)) {
      for (const rawRid of fObj.order) {
        const rid = toStringOrEmpty(rawRid).trim();
        const reqObj = requestById.get(rid);
        if (reqObj && !placedRequests.has(rid)) {
          placedRequests.add(rid);
          requests.push(parseV1RequestItem(reqObj, folderAuth, now, emitWarning));
        }
      }
    }

    // Also include requests whose `folder` pointer targets this folder directly
    for (const rid of orderedRequestIds) {
      if (placedRequests.has(rid)) continue;
      const reqObj = requestById.get(rid);
      if (reqObj && toStringOrEmpty(reqObj.folder).trim() === fid) {
        placedRequests.add(rid);
        requests.push(parseV1RequestItem(reqObj, folderAuth, now, emitWarning));
      }
    }

    const subFolders: CollectionFolder[] = [];
    for (const cid of childFoldersOf.get(fid) ?? []) {
      const built = buildFolder(cid, folderAuth);
      if (built) subFolders.push(built);
    }

    return {
      id: createId("fld"),
      name: folderName,
      folders: subFolders,
      requests,
      scripts: parseV1Scripts(fObj),
      ...(folderAuth && folderAuth.type !== "inherit" ? { auth: folderAuth } : {}),
    };
  }

  // Root folders: respect `folders_order` first, then any remaining top-level folders
  const rootFolders: CollectionFolder[] = [];
  if (Array.isArray(doc.folders_order)) {
    for (const rawFid of doc.folders_order) {
      const fid = toStringOrEmpty(rawFid).trim();
      const built = buildFolder(fid, collectionAuth);
      if (built) rootFolders.push(built);
    }
  }
  for (const fid of allFolderIds) {
    if (!childFolderSet.has(fid) && !visitedFolders.has(fid)) {
      const built = buildFolder(fid, collectionAuth);
      if (built) rootFolders.push(built);
    }
  }
  // Safety net: any cyclic/unvisited folders
  for (const fid of allFolderIds) {
    if (!visitedFolders.has(fid)) {
      const built = buildFolder(fid, collectionAuth);
      if (built) rootFolders.push(built);
    }
  }

  // Root requests: respect `order` first, then any remaining unplaced requests
  const rootRequests: CollectionRequestItem[] = [];
  if (Array.isArray(doc.order)) {
    for (const rawRid of doc.order) {
      const rid = toStringOrEmpty(rawRid).trim();
      const reqObj = requestById.get(rid);
      if (reqObj && !placedRequests.has(rid)) {
        placedRequests.add(rid);
        rootRequests.push(parseV1RequestItem(reqObj, collectionAuth, now, emitWarning));
      }
    }
  }
  for (const rid of orderedRequestIds) {
    if (placedRequests.has(rid)) continue;
    const reqObj = requestById.get(rid);
    if (reqObj) {
      placedRequests.add(rid);
      rootRequests.push(parseV1RequestItem(reqObj, collectionAuth, now, emitWarning));
    }
  }

  const description = extractDescription(doc.description);
  const scripts = parseV1Scripts(doc);
  const variables = parsePostmanVariables(doc.variables ?? doc.variable);

  const collection: Collection = {
    id: createId("col"),
    name: colName,
    ...(description ? { description } : {}),
    folders: rootFolders,
    requests: rootRequests,
    scripts,
    variables,
    ...(collectionAuth ? { auth: collectionAuth } : {}),
    createdAt: now,
    updatedAt: now,
  };

  const metrics = computeCollectionMetrics(collection);
  return {
    scanId: createId("scan_col"),
    sourceName,
    format: "v1",
    collection,
    ...metrics,
  };
}

// ---------------------------------------------------------------------------
// History Parsing
// ---------------------------------------------------------------------------

function parseTimestamp(raw: unknown, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) return asNum;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

function parseHistoryArray(
  rawHistory: unknown[],
  sourceName: string,
  warnings: MigrationWarning[],
): HistoryEntry[] {
  const entries: HistoryEntry[] = [];
  const baseNow = Date.now();

  for (let idx = 0; idx < rawHistory.length; idx += 1) {
    const item = rawHistory[idx];
    if (!isPlainObject(item)) continue;

    // Support both flat v1-style history items and wrapped `{ request: {...} }` items
    const isWrappedV2 = isPlainObject(item.request);
    let method = normalizeHttpMethod(isWrappedV2 ? (item.request as Record<string, unknown>).method : item.method);
    let url = "";
    let params: KeyValueRow[] = [];
    let pathVariables: KeyValueRow[] | undefined;
    let headers: KeyValueRow[] = [];
    let cookies: KeyValueRow[] = [];
    let auth: AuthConfig = createDefaultAuth();
    let body: BodyConfig = createDefaultBody();
    let scripts: ScriptConfig = createDefaultScripts();

    if (isWrappedV2) {
      const reqObj = item.request as Record<string, unknown>;
      const parsedUrl = parsePostmanUrl(reqObj.url);
      url = parsedUrl.url;
      params = parsedUrl.params;
      pathVariables = parsedUrl.pathVariables;
      const extracted = extractCookieHeaderRows(
        parsePostmanHeaders(reqObj.header ?? reqObj.headers),
      );
      headers = extracted.headers;
      cookies = extracted.cookies;
      auth = parsePostmanAuth(reqObj.auth);
      body = parsePostmanBody(reqObj.body, headers);
      scripts = parsePostmanEvents(item.event ?? item.events);
    } else {
      const parsedUrl = parseV1UrlAndParams(item);
      url = parsedUrl.url;
      params = parsedUrl.params;
      const extracted = extractCookieHeaderRows(parseV1Headers(item));
      headers = extracted.headers;
      cookies = extracted.cookies;
      auth = parseV1Auth(item.auth, item.currentHelper, item.helperAttributes, undefined);
      body = parseV1Body(item, headers);
      scripts = parseV1Scripts(item);
    }

    if (!url) {
      warnings.push({
        sourceName,
        scope: "history",
        message: `Skipped history entry #${idx + 1}: missing request URL.`,
      });
      continue;
    }

    const timestamp = parseTimestamp(
      item.timestamp ?? item.time ?? item.createdAt,
      baseNow - idx,
    );
    const status =
      typeof item.status === "number" && Number.isFinite(item.status)
        ? item.status
        : null;
    const statusText = toStringOrEmpty(item.statusText);
    const elapsedRaw = item.elapsedMs ?? item.responseTime;
    const elapsedMs =
      typeof elapsedRaw === "number" && Number.isFinite(elapsedRaw) && elapsedRaw >= 0
        ? elapsedRaw
        : 0;
    const sizeRaw = item.sizeBytes ?? item.responseSize;
    const sizeBytes =
      typeof sizeRaw === "number" && Number.isFinite(sizeRaw) && sizeRaw >= 0
        ? sizeRaw
        : 0;
    const errorMessage =
      typeof item.errorMessage === "string" ? item.errorMessage : null;
    const name = toStringOrEmpty(item.name).trim() || `${method} ${url}`;

    entries.push({
      id: createId("hist"),
      timestamp,
      method,
      url,
      resolvedUrl: toStringOrEmpty(item.resolvedUrl).trim() || url,
      status,
      statusText,
      elapsedMs,
      sizeBytes,
      errorMessage,
      draft: createBlankRequestDraft({
        name,
        method,
        url,
        params,
        ...(pathVariables ? { pathVariables } : {}),
        headers,
        cookies,
        auth,
        body,
        scripts,
      }),
    });
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Document Classification & Unified Scanner
// ---------------------------------------------------------------------------

function isPostmanV2Collection(doc: Record<string, unknown>): boolean {
  return (
    isPlainObject(doc.info) &&
    typeof doc.info.name === "string" &&
    doc.info.name.trim().length > 0 &&
    (doc.item === undefined || Array.isArray(doc.item))
  );
}

function isPostmanV1Collection(doc: Record<string, unknown>): boolean {
  if (typeof doc.name !== "string" || !doc.name.trim()) return false;
  if (doc._postman_variable_scope !== undefined) return false;
  if (Array.isArray(doc.values)) return false;
  return (
    Array.isArray(doc.requests) ||
    Array.isArray(doc.order) ||
    Array.isArray(doc.folders)
  );
}

function isPostmanDataDump(doc: Record<string, unknown>): boolean {
  if (isPostmanV2Collection(doc)) return false;
  return (
    Array.isArray(doc.collections) ||
    Array.isArray(doc.environments) ||
    Array.isArray(doc.globals) ||
    (isPlainObject(doc.globals) && Array.isArray(doc.globals.values)) ||
    Array.isArray(doc.history)
  );
}

function isZipArchiveManifest(
  doc: Record<string, unknown>,
  sourceName: string,
): boolean {
  const leaf = extractFilename(sourceName).toLowerCase();
  if (leaf !== "archive.json") return false;
  const keys = Object.keys(doc);
  if (keys.length === 0) return true;
  return keys.every((k) => {
    const val = doc[k];
    if (!isPlainObject(val)) return false;
    return Object.values(val).every((v) => typeof v === "boolean");
  });
}

function scanParsedJsonDocument(
  parsed: unknown,
  sourceName: string,
  acc: PostmanMigrationScanResult,
): void {
  const now = Date.now();

  if (!isPlainObject(parsed)) {
    acc.warnings.push({
      sourceName,
      scope: "source",
      message: "Expected a JSON object at document root.",
    });
    return;
  }

  // 1. Postman Export Data zip manifest (`archive.json`)
  if (isZipArchiveManifest(parsed, sourceName)) {
    return;
  }

  // 2. Postman Data Dump / backup-*.json
  if (isPostmanDataDump(parsed)) {
    if (Array.isArray(parsed.collections)) {
      for (let i = 0; i < parsed.collections.length; i += 1) {
        const rawCol = parsed.collections[i];
        if (!isPlainObject(rawCol)) {
          acc.warnings.push({
            sourceName,
            scope: "collection",
            message: `Skipped invalid collection entry at index ${i}.`,
          });
          continue;
        }
        if (isPostmanV2Collection(rawCol)) {
          try {
            const { collection, format } = parsePostmanCollectionV2Object(rawCol, {
              onWarning: (msg) =>
                acc.warnings.push({
                  sourceName,
                  scope: "collection",
                  message: `${toStringOrEmpty((rawCol.info as Record<string, unknown>).name) || "Collection"}: ${msg}`,
                }),
            });
            acc.collections.push({
              scanId: createId("scan_col"),
              sourceName,
              format,
              collection,
              ...computeCollectionMetrics(collection),
            });
          } catch (err) {
            acc.warnings.push({
              sourceName,
              scope: "collection",
              message: `Failed to parse collection #${i + 1}: ${getErrorMessage(err)}`,
            });
          }
        } else if (isPostmanV1Collection(rawCol)) {
          acc.collections.push(
            parsePostmanCollectionV1Object(rawCol, sourceName, acc.warnings),
          );
        } else {
          acc.warnings.push({
            sourceName,
            scope: "collection",
            message: `Skipped unrecognized collection entry at index ${i}.`,
          });
        }
      }
    }

    if (Array.isArray(parsed.environments)) {
      for (let i = 0; i < parsed.environments.length; i += 1) {
        const rawEnv = parsed.environments[i];
        if (!isPlainObject(rawEnv)) {
          acc.warnings.push({
            sourceName,
            scope: "environment",
            message: `Skipped invalid environment entry at index ${i}.`,
          });
          continue;
        }
        acc.environments.push(
          parsePostmanEnvironmentObject(rawEnv, sourceName, now),
        );
      }
    }

    if (Array.isArray(parsed.globals)) {
      acc.globals.push(...parseEnvironmentVariablesList(parsed.globals));
    } else if (isPlainObject(parsed.globals) && Array.isArray(parsed.globals.values)) {
      acc.globals.push(...parseEnvironmentVariablesList(parsed.globals.values));
    }

    if (Array.isArray(parsed.history)) {
      acc.history.push(
        ...parseHistoryArray(parsed.history, sourceName, acc.warnings),
      );
    }

    return;
  }

  // 3. Standalone Collection v2.1 / v2.0
  if (isPostmanV2Collection(parsed)) {
    try {
      const colName = toStringOrEmpty(
        (parsed.info as Record<string, unknown>).name,
      ).trim();
      const { collection, format } = parsePostmanCollectionV2Object(parsed, {
        onWarning: (msg) =>
          acc.warnings.push({
            sourceName,
            scope: "collection",
            message: `${colName}: ${msg}`,
          }),
      });
      acc.collections.push({
        scanId: createId("scan_col"),
        sourceName,
        format,
        collection,
        ...computeCollectionMetrics(collection),
      });
    } catch (err) {
      acc.warnings.push({
        sourceName,
        scope: "collection",
        message: getErrorMessage(err),
      });
    }
    return;
  }

  // 4. Standalone Globals JSON
  const scope = toStringOrEmpty(parsed._postman_variable_scope).trim().toLowerCase();
  if (
    scope === "globals" ||
    (Array.isArray(parsed.values) &&
      scope !== "environment" &&
      (!toStringOrEmpty(parsed.name).trim() ||
        extractFilename(sourceName).toLowerCase().includes("global")))
  ) {
    const vars = parseEnvironmentVariablesList(parsed.values);
    acc.globals.push(...vars);
    return;
  }

  // 5. Standalone Environment JSON
  if (
    scope === "environment" ||
    (typeof parsed.name === "string" && Array.isArray(parsed.values))
  ) {
    acc.environments.push(parsePostmanEnvironmentObject(parsed, sourceName, now));
    return;
  }

  // 6. Standalone Collection v1
  if (isPostmanV1Collection(parsed)) {
    acc.collections.push(
      parsePostmanCollectionV1Object(parsed, sourceName, acc.warnings),
    );
    return;
  }

  // 7. Unrecognized JSON document
  acc.warnings.push({
    sourceName,
    scope: "source",
    message: "Unrecognized Postman JSON format.",
  });
}

/**
 * Scans one or more Postman source inputs (`.json` text, raw UTF-8 bytes, or `.zip` archives)
 * into a unified, selectable `PostmanMigrationScanResult`.
 * Never throws on individual malformed files; records non-fatal `MigrationWarning`s instead.
 */
export function scanPostmanSources(
  inputs: MigrationSourceInput[],
): PostmanMigrationScanResult {
  const result: PostmanMigrationScanResult = {
    sourceLabels: [],
    collections: [],
    environments: [],
    globals: [],
    history: [],
    warnings: [],
  };

  for (const input of inputs) {
    const label = input.name || "Untitled Source";
    result.sourceLabels.push(label);

    if (input.content instanceof Uint8Array) {
      if (
        looksLikeZipBytes(input.content) ||
        label.toLowerCase().endsWith(".zip")
      ) {
        const entries = extractPostmanZipEntries(
          input.content,
          label,
          result.warnings,
        );
        for (const entry of entries) {
          scanJsonTextEntry(entry.content as string, entry.name, result);
        }
      } else {
        scanJsonTextEntry(decodeUtf8(input.content), label, result);
      }
    } else if (typeof input.content === "string") {
      scanJsonTextEntry(input.content, label, result);
    } else {
      result.warnings.push({
        sourceName: label,
        scope: "source",
        message: "Unsupported source content type.",
      });
    }
  }

  return result;
}

function scanJsonTextEntry(
  rawText: string,
  sourceName: string,
  acc: PostmanMigrationScanResult,
): void {
  const cleaned = rawText.replace(/^\uFEFF/, "").trim();
  if (!cleaned) {
    acc.warnings.push({
      sourceName,
      scope: "source",
      message: "Source file is empty.",
    });
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    acc.warnings.push({
      sourceName,
      scope: "source",
      message: `Invalid JSON: ${getErrorMessage(err)}`,
    });
    return;
  }

  scanParsedJsonDocument(parsed, sourceName, acc);
}

// ---------------------------------------------------------------------------
// Default Selection & Options
// ---------------------------------------------------------------------------

export function createDefaultMigrationSelection(
  scan: PostmanMigrationScanResult,
): MigrationSelection {
  return {
    collectionScanIds: scan.collections.map((c) => c.scanId),
    environmentScanIds: scan.environments.map((e) => e.scanId),
    includeGlobals: scan.globals.length > 0,
    includeHistory: scan.history.length > 0,
  };
}

export function createDefaultMigrationOptions(): MigrationOptions {
  return {
    conflictStrategy: "keep-both",
    preserveFolderHierarchy: true,
    activateFirstImportedEnv: true,
  };
}

// ---------------------------------------------------------------------------
// Pure Migration Execution (`applyPostmanMigration`)
// ---------------------------------------------------------------------------

function cloneEnvVariable(v: EnvVariable): EnvVariable {
  return { ...v };
}

function cloneRequestItem(item: CollectionRequestItem): CollectionRequestItem {
  return {
    id: item.id,
    name: item.name,
    updatedAt: item.updatedAt,
    draft: cloneRequestDraft(item.draft, true),
  };
}

function cloneFolder(folder: CollectionFolder): CollectionFolder {
  return {
    id: folder.id,
    name: folder.name,
    folders: folder.folders.map(cloneFolder),
    requests: folder.requests.map(cloneRequestItem),
    ...(folder.scripts ? { scripts: ensureScripts(folder.scripts) } : {}),
    ...(folder.auth ? { auth: cloneAuth(folder.auth) } : {}),
  };
}

function cloneCollection(col: Collection): Collection {
  return {
    id: col.id,
    name: col.name,
    ...(col.description !== undefined ? { description: col.description } : {}),
    folders: col.folders.map(cloneFolder),
    requests: col.requests.map(cloneRequestItem),
    ...(col.scripts ? { scripts: ensureScripts(col.scripts) } : {}),
    ...(col.variables ? { variables: col.variables.map(cloneEnvVariable) } : {}),
    ...(col.auth ? { auth: cloneAuth(col.auth) } : {}),
    createdAt: col.createdAt,
    updatedAt: col.updatedAt,
  };
}

function cloneEnvironment(env: Environment): Environment {
  return {
    id: env.id,
    name: env.name,
    variables: env.variables.map(cloneEnvVariable),
    updatedAt: env.updatedAt,
  };
}

function cloneHistoryEntry(entry: HistoryEntry): HistoryEntry;
function cloneHistoryEntry(entry: StoredHistoryEntry): StoredHistoryEntry;
function cloneHistoryEntry(entry: StoredHistoryEntry): StoredHistoryEntry {
  // The workspace's own entries come as summaries, without their requests.
  return entry.draft ? { ...entry, draft: cloneRequestDraft(entry.draft, true) } : { ...entry };
}

function collectFolderRequestsFlat(
  folders: CollectionFolder[],
  out: CollectionRequestItem[],
): void {
  for (const folder of folders) {
    for (const req of folder.requests) {
      out.push(cloneRequestItem(req));
    }
    collectFolderRequestsFlat(folder.folders, out);
  }
}

function flattenCollectionFolders(col: Collection): Collection {
  const flatRequests: CollectionRequestItem[] = col.requests.map(cloneRequestItem);
  collectFolderRequestsFlat(col.folders, flatRequests);
  return {
    ...col,
    folders: [],
    requests: flatRequests,
  };
}

function normalizeNameKey(name: string): string {
  return name.trim().toLowerCase();
}

function makeUniqueName(baseName: string, existingNamesLower: Set<string>): string {
  const candidate1 = `${baseName} (Imported)`;
  if (!existingNamesLower.has(normalizeNameKey(candidate1))) {
    return candidate1;
  }
  let counter = 2;
  while (true) {
    const candidate = `${baseName} (Imported ${counter})`;
    if (!existingNamesLower.has(normalizeNameKey(candidate))) {
      return candidate;
    }
    counter += 1;
  }
}

function makeUniqueGlobalKey(
  baseKey: string,
  existingKeysLower: Set<string>,
): string {
  const candidate1 = `${baseKey}_imported`;
  if (!existingKeysLower.has(normalizeNameKey(candidate1))) {
    return candidate1;
  }
  let counter = 2;
  while (true) {
    const candidate = `${baseKey}_imported_${counter}`;
    if (!existingKeysLower.has(normalizeNameKey(candidate))) {
      return candidate;
    }
    counter += 1;
  }
}

/**
 * Pure, deterministic migration application: merges selected collections,
 * environments, globals, and history into a new workspace state snapshot
 * according to the chosen conflict strategy and options.
 */
export function applyPostmanMigration(
  current: {
    collections: Collection[];
    environments: Environment[];
    globals: EnvVariable[];
    history: StoredHistoryEntry[];
    activeEnvId: string | null;
  },
  scan: PostmanMigrationScanResult,
  selection: MigrationSelection,
  options: MigrationOptions,
): MigrationExecutionResult {
  const nextCollections = current.collections.map(cloneCollection);
  const nextEnvironments = current.environments.map(cloneEnvironment);
  const nextGlobals = current.globals.map(cloneEnvVariable);
  const nextHistory = current.history.map((h) => cloneHistoryEntry(h));

  const report: MigrationReport = {
    collections: { imported: 0, overwritten: 0, renamed: 0, skipped: 0 },
    environments: { imported: 0, overwritten: 0, renamed: 0, skipped: 0 },
    globals: { imported: 0, overwritten: 0, skipped: 0 },
    history: { imported: 0, skipped: 0 },
    totalRequestsImported: 0,
    totalFoldersImported: 0,
    totalVariablesImported: 0,
    activatedEnvName: null,
    warnings: scan.warnings.map((w) => ({ ...w })),
    outcomes: [],
  };

  // --- 1. Collections ---
  const selectedCollectionIds = new Set(selection.collectionScanIds);
  const existingColNames = new Set(
    nextCollections.map((c) => normalizeNameKey(c.name)),
  );
  const existingColIds = new Set(nextCollections.map((c) => c.id));

  for (const item of scan.collections) {
    if (!selectedCollectionIds.has(item.scanId)) continue;

    let prepared = cloneCollection(item.collection);
    if (!options.preserveFolderHierarchy) {
      prepared = flattenCollectionFolders(prepared);
    }

    const metrics = computeCollectionMetrics(prepared);
    const nameKey = normalizeNameKey(prepared.name);
    const conflictIdx = nextCollections.findIndex(
      (c) => normalizeNameKey(c.name) === nameKey,
    );

    if (conflictIdx < 0) {
      if (existingColIds.has(prepared.id)) {
        prepared.id = createId("col");
      }
      nextCollections.push(prepared);
      existingColNames.add(nameKey);
      existingColIds.add(prepared.id);

      report.collections.imported += 1;
      report.totalRequestsImported += metrics.requestCount;
      report.totalFoldersImported += metrics.folderCount;
      report.totalVariablesImported += metrics.variableCount;
      report.outcomes.push({
        kind: "collection",
        name: prepared.name,
        action: "imported",
      });
    } else if (options.conflictStrategy === "skip") {
      report.collections.skipped += 1;
      report.outcomes.push({
        kind: "collection",
        name: prepared.name,
        action: "skipped",
        detail: "Collection with the same name already exists.",
      });
    } else if (options.conflictStrategy === "overwrite") {
      const existing = nextCollections[conflictIdx];
      nextCollections[conflictIdx] = {
        ...prepared,
        id: existing.id,
        createdAt: existing.createdAt,
        updatedAt: Date.now(),
      };
      report.collections.overwritten += 1;
      report.totalRequestsImported += metrics.requestCount;
      report.totalFoldersImported += metrics.folderCount;
      report.totalVariablesImported += metrics.variableCount;
      report.outcomes.push({
        kind: "collection",
        name: prepared.name,
        action: "overwritten",
      });
    } else {
      // keep-both
      const originalName = prepared.name;
      const uniqueName = makeUniqueName(originalName, existingColNames);
      prepared.name = uniqueName;
      prepared.id = createId("col");

      nextCollections.push(prepared);
      existingColNames.add(normalizeNameKey(uniqueName));
      existingColIds.add(prepared.id);

      report.collections.renamed += 1;
      report.totalRequestsImported += metrics.requestCount;
      report.totalFoldersImported += metrics.folderCount;
      report.totalVariablesImported += metrics.variableCount;
      report.outcomes.push({
        kind: "collection",
        name: uniqueName,
        action: "renamed",
        detail: `Renamed from "${originalName}" to avoid duplicate.`,
      });
    }
  }

  // --- 2. Environments ---
  const selectedEnvIds = new Set(selection.environmentScanIds);
  const existingEnvNames = new Set(
    nextEnvironments.map((e) => normalizeNameKey(e.name)),
  );
  const existingEnvIds = new Set(nextEnvironments.map((e) => e.id));
  let firstImportedEnv: { id: string; name: string } | null = null;

  for (const item of scan.environments) {
    if (!selectedEnvIds.has(item.scanId)) continue;

    const prepared = cloneEnvironment(item.environment);
    const nameKey = normalizeNameKey(prepared.name);
    const conflictIdx = nextEnvironments.findIndex(
      (e) => normalizeNameKey(e.name) === nameKey,
    );

    if (conflictIdx < 0) {
      if (existingEnvIds.has(prepared.id)) {
        prepared.id = createId("env");
      }
      nextEnvironments.push(prepared);
      existingEnvNames.add(nameKey);
      existingEnvIds.add(prepared.id);

      report.environments.imported += 1;
      report.totalVariablesImported += prepared.variables.length;
      if (!firstImportedEnv) {
        firstImportedEnv = { id: prepared.id, name: prepared.name };
      }
      report.outcomes.push({
        kind: "environment",
        name: prepared.name,
        action: "imported",
      });
    } else if (options.conflictStrategy === "skip") {
      report.environments.skipped += 1;
      report.outcomes.push({
        kind: "environment",
        name: prepared.name,
        action: "skipped",
        detail: "Environment with the same name already exists.",
      });
    } else if (options.conflictStrategy === "overwrite") {
      const existing = nextEnvironments[conflictIdx];
      nextEnvironments[conflictIdx] = {
        ...prepared,
        id: existing.id,
        updatedAt: Date.now(),
      };
      report.environments.overwritten += 1;
      report.totalVariablesImported += prepared.variables.length;
      if (!firstImportedEnv) {
        firstImportedEnv = { id: existing.id, name: prepared.name };
      }
      report.outcomes.push({
        kind: "environment",
        name: prepared.name,
        action: "overwritten",
      });
    } else {
      // keep-both
      const originalName = prepared.name;
      const uniqueName = makeUniqueName(originalName, existingEnvNames);
      prepared.name = uniqueName;
      prepared.id = createId("env");

      nextEnvironments.push(prepared);
      existingEnvNames.add(normalizeNameKey(uniqueName));
      existingEnvIds.add(prepared.id);

      report.environments.renamed += 1;
      report.totalVariablesImported += prepared.variables.length;
      if (!firstImportedEnv) {
        firstImportedEnv = { id: prepared.id, name: uniqueName };
      }
      report.outcomes.push({
        kind: "environment",
        name: uniqueName,
        action: "renamed",
        detail: `Renamed from "${originalName}" to avoid duplicate.`,
      });
    }
  }

  let nextActiveEnvId = current.activeEnvId;
  if (options.activateFirstImportedEnv && firstImportedEnv) {
    nextActiveEnvId = firstImportedEnv.id;
    report.activatedEnvName = firstImportedEnv.name;
  }

  // --- 3. Globals ---
  if (selection.includeGlobals && scan.globals.length > 0) {
    const existingGlobalKeys = new Set(
      nextGlobals.map((g) => normalizeNameKey(g.key)),
    );

    for (const rawVar of scan.globals) {
      const prepared = cloneEnvVariable(rawVar);
      const keyNorm = normalizeNameKey(prepared.key);
      if (!keyNorm) continue;

      const conflictIdx = nextGlobals.findIndex(
        (g) => normalizeNameKey(g.key) === keyNorm,
      );

      if (conflictIdx < 0) {
        prepared.id = createId("var");
        nextGlobals.push(prepared);
        existingGlobalKeys.add(keyNorm);

        report.globals.imported += 1;
        report.totalVariablesImported += 1;
        report.outcomes.push({
          kind: "globals",
          name: prepared.key,
          action: "imported",
        });
      } else if (options.conflictStrategy === "skip") {
        report.globals.skipped += 1;
        report.outcomes.push({
          kind: "globals",
          name: prepared.key,
          action: "skipped",
          detail: "Global variable already exists.",
        });
      } else if (options.conflictStrategy === "overwrite") {
        const existing = nextGlobals[conflictIdx];
        nextGlobals[conflictIdx] = {
          ...prepared,
          id: existing.id,
        };
        report.globals.overwritten += 1;
        report.totalVariablesImported += 1;
        report.outcomes.push({
          kind: "globals",
          name: prepared.key,
          action: "overwritten",
        });
      } else {
        // keep-both
        const originalKey = prepared.key;
        const uniqueKey = makeUniqueGlobalKey(originalKey, existingGlobalKeys);
        prepared.key = uniqueKey;
        prepared.id = createId("var");
        nextGlobals.push(prepared);
        existingGlobalKeys.add(normalizeNameKey(uniqueKey));

        report.globals.imported += 1;
        report.totalVariablesImported += 1;
        report.outcomes.push({
          kind: "globals",
          name: uniqueKey,
          action: "renamed",
          detail: `Renamed from "${originalKey}" to avoid duplicate.`,
        });
      }
    }
  }

  // --- 4. History ---
  let finalHistory = nextHistory;
  if (selection.includeHistory && scan.history.length > 0) {
    const seenHistoryKeys = new Set(
      nextHistory.map((h) => `${h.method}|${h.url}|${h.timestamp}`),
    );
    const added: HistoryEntry[] = [];

    for (const rawEntry of scan.history) {
      const dedupKey = `${rawEntry.method}|${rawEntry.url}|${rawEntry.timestamp}`;
      if (seenHistoryKeys.has(dedupKey)) {
        report.history.skipped += 1;
        continue;
      }
      seenHistoryKeys.add(dedupKey);
      const cloned = cloneHistoryEntry(rawEntry);
      cloned.id = createId("hist");
      added.push(cloned);
      report.history.imported += 1;
    }

    if (added.length > 0) {
      finalHistory = [...added, ...nextHistory]
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, MAX_HISTORY_ENTRIES);
      report.outcomes.push({
        kind: "history",
        name: `${added.length} history ${added.length === 1 ? "entry" : "entries"}`,
        action: "imported",
      });
    }
  }

  return {
    nextCollections,
    nextEnvironments,
    nextGlobals,
    nextHistory: finalHistory,
    nextActiveEnvId,
    report,
  };
}
