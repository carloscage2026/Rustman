import { batch, computed, signal } from "nsh";
import {
  appendJarCookies,
  applyQueryParamsToUrl,
  applyScopeMutations,
  buildLayeredVariableMap,
  buildVariableMap,
  createExecutionContext,
  encodeWebSocketPayload,
  executeRequestWithScripts,
  generateCurlCommand,
  hasScopeMutations,
  interpolateDraft,
  openWebSocketSession,
  parseCurlCommand,
  parseQueryParamsFromUrl,
  prepareRequestExecution,
  prepareWebSocketHandshake,
  syncPathVariables,
} from "../engine";
import type {
  AuthRuntime,
  ExecuteWithScriptsResult,
  VariableMutationsBundle,
  WebSocketConnectFn,
  WebSocketSession,
} from "../engine";
import { DYNAMIC_AUTH_TYPES, applyAuth, resolveEffectiveAuth } from "../engine/auth";
import {
  findRequestLocationInCollection,
  hasFolderId,
  resolveRequestScopeChain,
} from "../engine/collectionTree";
import { createStoreAdapter } from "../storage/adapter";
import {
  createDefaultWorkspaceRepository,
  createLegacyAdapterWorkspaceRepository,
  isWorkspaceRepository,
  sanitizeCollectionForPersist,
  sanitizeHistoryEntryForPersist,
  sanitizeSessionTabForPersist,
} from "../storage/sqliteRepo";
import {
  exportPostmanCollectionV21,
  importPostmanCollectionV21,
} from "../storage/postman";
import { createSeedCollections, createSeedEnvironments } from "../storage/seed";
import type {
  StoreAdapter,
  WorkspaceRepository,
  WorkspaceStore,
} from "../types/contracts";
import type { MigrationExecutionResult } from "../types/migration";
import type {
  AuthConfig,
  Collection,
  CollectionFolder,
  CollectionRequestItem,
  ConsoleEntry,
  DatabaseBackendKind,
  DatabaseBackupResult,
  DatabaseIntegrityReport,
  DatabaseStatus,
  DatabaseVacuumResult,
  EnvVariable,
  Environment,
  ExportModalData,
  HistoryEntry,
  HistorySummary,
  StoredHistoryEntry,
  ImportModalMode,
  KeyValueRow,
  MainView,
  PersistedSessionTab,
  SessionTabUpdate,
  PersistedWorkspaceState,
  PromptModalData,
  RequestDraft,
  RequestExecutionError,
  RequestSubTab,
  RequestTab,
  ResponseSubTab,
  ScopeInspectorTarget,
  ScriptConfig,
  ScriptErrorEntry,
  SidebarSection,
  ToastMessage,
  WebSocketConfig,
  WsMessageEntry,
} from "../types/models";
import {
  DEFAULT_HISTORY_LIMIT,
  REQUEST_VIEW,
  cloneRequestDraft,
  createBlankRequestDraft,
  createBlankWebSocketDraft,
  createDefaultAuth,
  createDefaultScripts,
  createDefaultWsTabRuntime,
  createId,
  createRequestTab,
  ensureAuth,
  ensureScripts,
  ensureWebSocketConfig,
  isBodyOmitted,
  isWebSocketDraft,
  omitLargeBody,
  toHistorySummary,
  withRawBody,
} from "../types/models";

export const WORKSPACE_STORAGE_KEY = "workspace";
export const WORKSPACE_SNAPSHOT_VERSION = 2;
export const MAX_HISTORY_ENTRIES = DEFAULT_HISTORY_LIMIT;
export const MAX_CONSOLE_ENTRIES = 500;
/**
 * Request and response body previews the console keeps in all, newest
 * entries first; older entries keep everything else. Without it 500 entries
 * of 64K-char previews could hold ~64 MB (twice that for CJK text).
 */
export const MAX_CONSOLE_BODY_CHARS_TOTAL = 2_000_000;

/** `entries` with the body previews of the oldest network entries dropped beyond the budget. */
export function boundConsoleBodies(entries: ConsoleEntry[], budget = MAX_CONSOLE_BODY_CHARS_TOTAL): ConsoleEntry[] {
  let kept = 0;
  let out: ConsoleEntry[] | null = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.kind !== "network") continue;
    const chars = e.requestBody.length + e.responseBody.length;
    if (chars === 0) continue;
    if (kept + chars <= budget) {
      kept += chars;
      continue;
    }
    out ??= entries.slice();
    out[i] = { ...e, requestBody: "", responseBody: "", bodiesDropped: true };
  }
  return out ?? entries;
}
export const MAX_WS_MESSAGES = 1000;
export const UI_LAYOUT_STORAGE_KEY = "ui-layout";
export const DEFAULT_SIDEBAR_WIDTH = 260;
export const MIN_SIDEBAR_WIDTH = 240;
export const MAX_SIDEBAR_WIDTH = 480;

function clampSidebarWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(width)));
}

export interface WorkspaceStoreOptions {
  /** Debounce delay in ms before persisting open session tabs (default: 250). */
  saveDebounceMs?: number;
  /** Toast auto-dismiss duration in ms (default: 3200). */
  toastDurationMs?: number;
  /** Skip async hydration on startup (defaults to false). */
  skipHydration?: boolean;
  /** Initial history retention limit before hydration (default: 2000). */
  defaultHistoryLimit?: number;
  /** Optional WebSocket connect override for deterministic testing. */
  wsConnectImpl?: WebSocketConnectFn;
  /** The fetch of manual sends and their scripts' `pm.sendRequest` (default: NSH's fetch). */
  resolveFetch?: () => typeof fetch | undefined;
  /** Cookies of the HTTP engine's workspace jar for a WebSocket URL, added to the handshake. */
  cookieHeaderFor?: (url: string) => Promise<string>;
  /** OAuth 2.0 tokens and signing for manual sends. */
  authRuntime?: () => AuthRuntime | undefined;
}

// ---------------------------------------------------------------------------
// Recursive Collection Tree Helpers (Pure / Immutable)
// ---------------------------------------------------------------------------

function findFirstRequestInFolders(
  folders: CollectionFolder[],
): { item: CollectionRequestItem; folderId: string } | null {
  for (const folder of folders) {
    if (folder.requests.length > 0) {
      return { item: folder.requests[0], folderId: folder.id };
    }
    const nested = findFirstRequestInFolders(folder.folders);
    if (nested) return nested;
  }
  return null;
}

function createInitialTabFromCollections(collections: Collection[]): RequestTab {
  for (const col of collections) {
    const first: { item: CollectionRequestItem; folderId: string | null } | null =
      col.requests.length > 0
        ? { item: col.requests[0], folderId: null }
        : findFirstRequestInFolders(col.folders);
    if (!first) continue;
    // A request whose body the load left out opens on demand, not here.
    if (isBodyOmitted(first.item.draft)) break;
    return createRequestTab(cloneRequestDraft(first.item.draft), {
      collectionId: col.id,
      folderId: first.folderId,
      savedRequestId: first.item.id,
    });
  }
  return createRequestTab({
    name: "Untitled Request",
    method: "GET",
    url: "",
  });
}

function updateFolderInTree(
  folders: CollectionFolder[],
  folderId: string,
  updater: (folder: CollectionFolder) => CollectionFolder,
): { folders: CollectionFolder[]; updated: boolean } {
  let updated = false;
  const next = folders.map((folder) => {
    if (folder.id === folderId) {
      updated = true;
      return updater(folder);
    }
    const child = updateFolderInTree(folder.folders, folderId, updater);
    if (child.updated) {
      updated = true;
      return { ...folder, folders: child.folders };
    }
    return folder;
  });
  return { folders: updated ? next : folders, updated };
}

function insertFolderIntoTree(
  folders: CollectionFolder[],
  parentFolderId: string,
  newFolder: CollectionFolder,
): { folders: CollectionFolder[]; inserted: boolean } {
  let inserted = false;
  const next = folders.map((folder) => {
    if (folder.id === parentFolderId) {
      inserted = true;
      return {
        ...folder,
        folders: [...folder.folders, newFolder],
      };
    }
    const child = insertFolderIntoTree(folder.folders, parentFolderId, newFolder);
    if (child.inserted) {
      inserted = true;
      return {
        ...folder,
        folders: child.folders,
      };
    }
    return folder;
  });
  return { folders: inserted ? next : folders, inserted };
}

function renameFolderInTree(
  folders: CollectionFolder[],
  folderId: string,
  newName: string,
): { folders: CollectionFolder[]; updated: boolean } {
  let updated = false;
  const next = folders.map((folder) => {
    if (folder.id === folderId) {
      updated = true;
      return { ...folder, name: newName };
    }
    const child = renameFolderInTree(folder.folders, folderId, newName);
    if (child.updated) {
      updated = true;
      return { ...folder, folders: child.folders };
    }
    return folder;
  });
  return { folders: updated ? next : folders, updated };
}

function collectSubtreeIds(
  folder: CollectionFolder,
  folderIds: Set<string>,
  requestIds: Set<string>,
): void {
  folderIds.add(folder.id);
  for (const req of folder.requests) {
    requestIds.add(req.id);
  }
  for (const sub of folder.folders) {
    collectSubtreeIds(sub, folderIds, requestIds);
  }
}

function deleteFolderFromTree(
  folders: CollectionFolder[],
  folderId: string,
): {
  folders: CollectionFolder[];
  deleted: boolean;
  removedFolderIds: Set<string>;
  removedRequestIds: Set<string>;
} {
  const removedFolderIds = new Set<string>();
  const removedRequestIds = new Set<string>();
  let deleted = false;
  const next: CollectionFolder[] = [];

  for (const folder of folders) {
    if (folder.id === folderId) {
      deleted = true;
      collectSubtreeIds(folder, removedFolderIds, removedRequestIds);
      continue;
    }
    const child = deleteFolderFromTree(folder.folders, folderId);
    if (child.deleted) {
      deleted = true;
      for (const id of child.removedFolderIds) removedFolderIds.add(id);
      for (const id of child.removedRequestIds) removedRequestIds.add(id);
      next.push({ ...folder, folders: child.folders });
    } else {
      next.push(folder);
    }
  }

  return {
    folders: deleted ? next : folders,
    deleted,
    removedFolderIds,
    removedRequestIds,
  };
}

function insertRequestIntoFolders(
  folders: CollectionFolder[],
  folderId: string,
  item: CollectionRequestItem,
): { folders: CollectionFolder[]; inserted: boolean } {
  let inserted = false;
  const next = folders.map((folder) => {
    if (folder.id === folderId) {
      inserted = true;
      return {
        ...folder,
        requests: [...folder.requests, item],
      };
    }
    const child = insertRequestIntoFolders(folder.folders, folderId, item);
    if (child.inserted) {
      inserted = true;
      return { ...folder, folders: child.folders };
    }
    return folder;
  });
  return { folders: inserted ? next : folders, inserted };
}

function updateRequestInFolders(
  folders: CollectionFolder[],
  requestId: string,
  updater: (item: CollectionRequestItem) => CollectionRequestItem,
): { folders: CollectionFolder[]; updated: boolean } {
  let updated = false;
  const next = folders.map((folder) => {
    let folderChanged = false;
    const nextRequests = folder.requests.map((req) => {
      if (req.id === requestId) {
        updated = true;
        folderChanged = true;
        return updater(req);
      }
      return req;
    });
    if (folderChanged) {
      return { ...folder, requests: nextRequests };
    }
    const child = updateRequestInFolders(folder.folders, requestId, updater);
    if (child.updated) {
      updated = true;
      return { ...folder, folders: child.folders };
    }
    return folder;
  });
  return { folders: updated ? next : folders, updated };
}

function updateRequestInCollection(
  col: Collection,
  requestId: string,
  updater: (item: CollectionRequestItem) => CollectionRequestItem,
): { collection: Collection; updated: boolean } {
  let updated = false;
  const nextRequests = col.requests.map((req) => {
    if (req.id === requestId) {
      updated = true;
      return updater(req);
    }
    return req;
  });
  if (updated) {
    return {
      collection: { ...col, requests: nextRequests, updatedAt: Date.now() },
      updated: true,
    };
  }
  const folderResult = updateRequestInFolders(col.folders, requestId, updater);
  if (folderResult.updated) {
    return {
      collection: {
        ...col,
        folders: folderResult.folders,
        updatedAt: Date.now(),
      },
      updated: true,
    };
  }
  return { collection: col, updated: false };
}

function deleteRequestFromFolders(
  folders: CollectionFolder[],
  requestId: string,
): { folders: CollectionFolder[]; deleted: boolean } {
  let deleted = false;
  const next = folders.map((folder) => {
    const filtered = folder.requests.filter((r) => r.id !== requestId);
    if (filtered.length !== folder.requests.length) {
      deleted = true;
      return { ...folder, requests: filtered };
    }
    const child = deleteRequestFromFolders(folder.folders, requestId);
    if (child.deleted) {
      deleted = true;
      return { ...folder, folders: child.folders };
    }
    return folder;
  });
  return { folders: deleted ? next : folders, deleted };
}

function deleteRequestFromCollection(
  col: Collection,
  requestId: string,
): { collection: Collection; deleted: boolean } {
  const filteredRoot = col.requests.filter((r) => r.id !== requestId);
  if (filteredRoot.length !== col.requests.length) {
    return {
      collection: { ...col, requests: filteredRoot, updatedAt: Date.now() },
      deleted: true,
    };
  }
  const folderResult = deleteRequestFromFolders(col.folders, requestId);
  if (folderResult.deleted) {
    return {
      collection: {
        ...col,
        folders: folderResult.folders,
        updatedAt: Date.now(),
      },
      deleted: true,
    };
  }
  return { collection: col, deleted: false };
}

function duplicateRequestInList(
  list: CollectionRequestItem[],
  requestId: string,
): { list: CollectionRequestItem[]; duplicated: CollectionRequestItem | null } {
  const idx = list.findIndex((r) => r.id === requestId);
  if (idx < 0) return { list, duplicated: null };
  const orig = list[idx];
  const copyName = `${orig.name} Copy`;
  // A body left out of memory stays the original's until the copy is stored
  // (`duplicateCollectionRequest`).
  const copyDraft = { ...cloneRequestDraft(orig.draft, true), name: copyName };
  const copyItem: CollectionRequestItem = {
    id: createId("req"),
    name: copyName,
    draft: copyDraft,
    updatedAt: Date.now(),
  };
  const next = [...list.slice(0, idx + 1), copyItem, ...list.slice(idx + 1)];
  return { list: next, duplicated: copyItem };
}

function duplicateRequestInFolders(
  folders: CollectionFolder[],
  requestId: string,
): { folders: CollectionFolder[]; duplicated: CollectionRequestItem | null } {
  let duplicated: CollectionRequestItem | null = null;
  const next = folders.map((folder) => {
    if (duplicated) return folder;
    const direct = duplicateRequestInList(folder.requests, requestId);
    if (direct.duplicated) {
      duplicated = direct.duplicated;
      return { ...folder, requests: direct.list };
    }
    const child = duplicateRequestInFolders(folder.folders, requestId);
    if (child.duplicated) {
      duplicated = child.duplicated;
      return { ...folder, folders: child.folders };
    }
    return folder;
  });
  return { folders: duplicated ? next : folders, duplicated };
}

function duplicateRequestInCollection(
  col: Collection,
  requestId: string,
): { collection: Collection; duplicated: CollectionRequestItem | null } {
  const direct = duplicateRequestInList(col.requests, requestId);
  if (direct.duplicated) {
    return {
      collection: { ...col, requests: direct.list, updatedAt: Date.now() },
      duplicated: direct.duplicated,
    };
  }
  const nested = duplicateRequestInFolders(col.folders, requestId);
  if (nested.duplicated) {
    return {
      collection: { ...col, folders: nested.folders, updatedAt: Date.now() },
      duplicated: nested.duplicated,
    };
  }
  return { collection: col, duplicated: null };
}

function findFolderLocationInTree(
  folders: CollectionFolder[],
  targetFolderId: string,
  parentFolderId: string | null,
): {
  parentFolderId: string | null;
  folder: CollectionFolder;
  sortOrder: number;
} | null {
  for (let i = 0; i < folders.length; i++) {
    const f = folders[i];
    if (f.id === targetFolderId) {
      return { parentFolderId, folder: f, sortOrder: i };
    }
    const nested = findFolderLocationInTree(f.folders, targetFolderId, f.id);
    if (nested) return nested;
  }
  return null;
}

function hasRequestIdInCollection(col: Collection, requestId: string): boolean {
  return findRequestLocationInCollection(col, requestId) !== null;
}

function clampHistoryLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_HISTORY_LIMIT;
  return Math.max(50, Math.min(10000, Math.round(limit)));
}

const VALID_REQUEST_SUB_TABS: ReadonlySet<string> = new Set([
  "message",
  "params",
  "auth",
  "headers",
  "cookies",
  "body",
  "scripts",
  "assertions",
  "settings",
]);
const VALID_RESPONSE_SUB_TABS: ReadonlySet<string> = new Set([
  "pretty",
  "raw",
  "headers",
  "cookies",
  "tests",
]);
const VALID_SIDEBAR_SECTIONS: ReadonlySet<string> = new Set([
  "collections",
  "history",
  "environments",
  "testing",
]);

function normalizeSessionTab(
  raw: PersistedSessionTab,
  collections: Collection[],
): RequestTab {
  let collectionId =
    typeof raw.collectionId === "string" && raw.collectionId
      ? raw.collectionId
      : null;
  let folderId =
    typeof raw.folderId === "string" && raw.folderId ? raw.folderId : null;
  let savedRequestId =
    typeof raw.savedRequestId === "string" && raw.savedRequestId
      ? raw.savedRequestId
      : null;

  if (collectionId) {
    const col = collections.find((c) => c.id === collectionId) ?? null;
    if (!col) {
      collectionId = null;
      folderId = null;
      savedRequestId = null;
    } else {
      if (folderId && !hasFolderId(col.folders, folderId)) {
        folderId = null;
      }
      if (savedRequestId && !hasRequestIdInCollection(col, savedRequestId)) {
        savedRequestId = null;
        folderId = null;
        collectionId = null;
      }
    }
  } else {
    folderId = null;
    savedRequestId = null;
  }

  const normalizedDraft = normalizeDraft(raw.draft);
  const defaultReqTab: RequestSubTab = isWebSocketDraft(normalizedDraft)
    ? "message"
    : "params";

  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : createId("tab"),
    collectionId,
    folderId,
    savedRequestId,
    dirty: Boolean(raw.dirty),
    draft: normalizedDraft,
    activeRequestTab: VALID_REQUEST_SUB_TABS.has(raw.activeRequestTab)
      ? raw.activeRequestTab
      : defaultReqTab,
    activeResponseTab: VALID_RESPONSE_SUB_TABS.has(raw.activeResponseTab)
      ? raw.activeResponseTab
      : "pretty",
    loading: false,
    loadingStartedAt: null,
    response: null,
    error: null,
    testResults: [],
    scriptErrors: [],
    wsRuntime: createDefaultWsTabRuntime(),
  };
}

// ---------------------------------------------------------------------------
// Persistence Sanitization & Normalization
// ---------------------------------------------------------------------------

function normalizeDraft(raw: Partial<RequestDraft> | undefined): RequestDraft {
  return createBlankRequestDraft(raw);
}

function normalizeEnvVarList(raw: unknown): EnvVariable[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((v) => {
    const item = v as Partial<EnvVariable>;
    return {
      id: typeof item.id === "string" && item.id ? item.id : createId("var"),
      key: typeof item.key === "string" ? item.key : "",
      value: typeof item.value === "string" ? item.value : "",
      enabled: item.enabled !== false,
      secret: item.secret === true,
    };
  });
}

function normalizeFolder(raw: CollectionFolder): CollectionFolder {
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : createId("fld"),
    name: typeof raw.name === "string" && raw.name ? raw.name : "Untitled Folder",
    folders: Array.isArray(raw.folders) ? raw.folders.map(normalizeFolder) : [],
    requests: Array.isArray(raw.requests)
      ? raw.requests.map((r) => ({
          id: typeof r.id === "string" && r.id ? r.id : createId("req"),
          name:
            typeof r.name === "string" && r.name
              ? r.name
              : r.draft?.name || "Untitled Request",
          draft: normalizeDraft(r.draft),
          updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : Date.now(),
        }))
      : [],
    scripts: ensureScripts(raw.scripts),
    ...(raw.auth ? { auth: ensureAuth(raw.auth) } : {}),
  };
}

function normalizeCollection(raw: Collection): Collection {
  const now = Date.now();
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : createId("col"),
    name:
      typeof raw.name === "string" && raw.name ? raw.name : "Untitled Collection",
    ...(typeof raw.description === "string" && raw.description
      ? { description: raw.description }
      : {}),
    folders: Array.isArray(raw.folders) ? raw.folders.map(normalizeFolder) : [],
    requests: Array.isArray(raw.requests)
      ? raw.requests.map((r) => ({
          id: typeof r.id === "string" && r.id ? r.id : createId("req"),
          name:
            typeof r.name === "string" && r.name
              ? r.name
              : r.draft?.name || "Untitled Request",
          draft: normalizeDraft(r.draft),
          updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : now,
        }))
      : [],
    scripts: ensureScripts(raw.scripts),
    variables: normalizeEnvVarList(raw.variables),
    ...(raw.auth ? { auth: ensureAuth(raw.auth) } : {}),
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : now,
  };
}

/** A history list entry from storage; its request, if it came with one, is not kept. */
function normalizeHistorySummary(raw: StoredHistoryEntry): HistorySummary {
  const isWs =
    raw.protocol === "websocket" ||
    raw.method === "WS" ||
    (raw.draft !== undefined && isWebSocketDraft(raw.draft));
  const draftUrl = typeof raw.draft?.url === "string" ? raw.draft.url : "";
  const url = typeof raw.url === "string" ? raw.url : draftUrl;
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : createId("hist"),
    timestamp: typeof raw.timestamp === "number" ? raw.timestamp : Date.now(),
    ...(isWs ? { protocol: "websocket" as const } : {}),
    method: isWs ? "WS" : (raw.method ?? raw.draft?.method ?? "GET"),
    url,
    resolvedUrl: typeof raw.resolvedUrl === "string" ? raw.resolvedUrl : url,
    status: typeof raw.status === "number" ? raw.status : null,
    statusText: typeof raw.statusText === "string" ? raw.statusText : "",
    elapsedMs: typeof raw.elapsedMs === "number" ? raw.elapsedMs : 0,
    sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : 0,
    errorMessage: typeof raw.errorMessage === "string" ? raw.errorMessage : null,
    name:
      typeof raw.name === "string"
        ? raw.name
        : typeof raw.draft?.name === "string"
          ? raw.draft.name
          : "",
  };
}

function normalizeHistoryEntry(raw: HistoryEntry): HistoryEntry {
  const summary = normalizeHistorySummary(raw);
  const draft =
    summary.protocol === "websocket"
      ? createBlankWebSocketDraft(raw.draft)
      : normalizeDraft(raw.draft);
  return { ...summary, draft };
}

/** `raw` normalized: in full when it has its request, else as a summary. */
function normalizeStoredHistoryEntry(raw: StoredHistoryEntry): StoredHistoryEntry {
  return raw.draft ? normalizeHistoryEntry({ ...raw, draft: raw.draft }) : normalizeHistorySummary(raw);
}

function normalizeEnvironment(raw: Environment): Environment {
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : createId("env"),
    name:
      typeof raw.name === "string" && raw.name ? raw.name : "Untitled Environment",
    variables: Array.isArray(raw.variables)
      ? raw.variables.map((v) => ({
          id: typeof v.id === "string" && v.id ? v.id : createId("var"),
          key: typeof v.key === "string" ? v.key : "",
          value: typeof v.value === "string" ? v.value : "",
          enabled: v.enabled !== false,
          secret: v.secret === true,
        }))
      : [],
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
  };
}

function collectValidSidebarNodeIds(collections: Collection[]): Set<string> {
  const ids = new Set<string>();
  const visitFolders = (folders: CollectionFolder[]) => {
    for (const folder of folders) {
      ids.add(folder.id);
      visitFolders(folder.folders);
    }
  };
  for (const col of collections) {
    ids.add(col.id);
    visitFolders(col.folders);
  }
  return ids;
}

function normalizeSidebarExpandedIds(
  raw: unknown,
  validIds?: Set<string>,
): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.length === 0) continue;
    if (validIds && !validIds.has(item)) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function errorStatusLabel(error: RequestExecutionError): string {
  switch (error.kind) {
    case "timeout":
      return "Timeout";
    case "aborted":
      return "Cancelled";
    case "invalid_url":
      return "Invalid URL";
    case "network":
      return "Network Error";
    case "skipped":
      return "Skipped";
    default:
      return "Error";
  }
}

// ---------------------------------------------------------------------------
// WorkspaceStore Factory
// ---------------------------------------------------------------------------

/**
 * Creates the reactive `WorkspaceStore` with:
 * - Normalized incremental SQLite persistence (with `StoreAdapter` fallback)
 * - Startup hydration of collections, environments, globals, history, and open session tabs
 * - Debounced session-tab persistence & configurable history retention
 * - Full recursive folder & request CRUD with linked tab synchronization
 * - Database status, integrity check, online hot backup, JSON export, and VACUUM
 */
export function createWorkspaceStore(
  persistence?: WorkspaceRepository | StoreAdapter,
  options?: WorkspaceStoreOptions,
): WorkspaceStore {
  const repo: WorkspaceRepository = persistence
    ? isWorkspaceRepository(persistence)
      ? persistence
      : createLegacyAdapterWorkspaceRepository(persistence)
    : createDefaultWorkspaceRepository();

  const saveDebounceMs = Math.max(0, options?.saveDebounceMs ?? 250);
  const toastDurationMs = Math.max(100, options?.toastDurationMs ?? 3200);

  const seedCols = createSeedCollections();
  const seedEnvs = createSeedEnvironments();
  const initialTab = createInitialTabFromCollections(seedCols);

  const ready = signal(Boolean(options?.skipHydration));
  const historyLimit = signal<number>(
    clampHistoryLimit(options?.defaultHistoryLimit ?? DEFAULT_HISTORY_LIMIT),
  );
  const collections = signal<Collection[]>(seedCols);
  // Summaries only: an entry's request is read when it is opened.
  const history = signal<HistorySummary[]>([]);
  const environments = signal<Environment[]>(seedEnvs);
  const activeEnvId = signal<string | null>(seedEnvs[0]?.id ?? null);
  const globals = signal<EnvVariable[]>([]);
  const mainView = signal<MainView>(REQUEST_VIEW);
  const scopeInspector = computed<ScopeInspectorTarget | null>(() => {
    const view = mainView();
    return view.kind === "scope" ? view.target : null;
  });
  const consoleOpen = signal(false);
  const consoleEntries = signal<ConsoleEntry[]>([]);
  const consoleUnreadErrors = signal(0);
  const tabs = signal<RequestTab[]>([initialTab]);
  const activeTabId = signal<string>(initialTab.id);

  const sidebarSection = signal<SidebarSection>("collections");
  const sidebarCollapsed = signal(false);
  const sidebarWidth = signal(DEFAULT_SIDEBAR_WIDTH);
  const sidebarExpandedIds = signal<string[]>([]);
  const sidebarSearch = signal("");
  const uiLayoutAdapter = createStoreAdapter();
  let hasSidebarLayoutMutation = false;

  function persistSidebarLayout(): void {
    hasSidebarLayoutMutation = true;
    const payload = {
      sidebarCollapsed: sidebarCollapsed(),
      sidebarWidth: sidebarWidth(),
    };
    void trackPersist(uiLayoutAdapter.writeJson(UI_LAYOUT_STORAGE_KEY, payload));
  }
  const responseWordWrap = signal(true);
  const importModalOpen = signal(false);
  const importModalMode = signal<ImportModalMode>("curl");
  const migrationWizardOpen = signal(false);
  const databaseModalOpen = signal(false);
  const saveModalOpen = signal(false);
  const exportModalData = signal<ExportModalData | null>(null);
  const promptModalData = signal<PromptModalData | null>(null);
  const toast = signal<ToastMessage | null>(null);

  const controllers = new Map<string, AbortController>();
  const requestSeqByTab = new Map<string, number>();
  const wsSessions = new Map<string, WebSocketSession>();
  const wsSeqByTab = new Map<string, number>();
  const pendingPersistOps = new Set<Promise<void>>();
  let toastTimer: number | undefined;
  let sessionSaveTimer: number | undefined;
  let sessionDirty = false;
  let hasUserMutations = false;

  const activeEnvironment = computed<Environment | null>(() => {
    const id = activeEnvId();
    if (!id) return null;
    return environments().find((e) => e.id === id) ?? null;
  });

  const activeVariables = computed<Record<string, string>>(() =>
    buildVariableMap(activeEnvironment()),
  );

  const activeTab = computed<RequestTab>(() => {
    const id = activeTabId();
    const list = tabs();
    return list.find((t) => t.id === id) ?? list[0];
  });

  const resolvedVariablesForActiveTab = computed<Record<string, string>>(() => {
    const tab = activeTab();
    const chain = resolveRequestScopeChain(
      collections(),
      tab.collectionId,
      tab.folderId,
      tab.savedRequestId,
    );
    return buildLayeredVariableMap({
      globals: globals(),
      collection: chain.collection?.variables ?? [],
      environment: activeEnvironment(),
    });
  });

  function appendConsoleEntry(entry: ConsoleEntry): void {
    consoleEntries.update((prev) => {
      const next = [...prev, entry];
      return boundConsoleBodies(
        next.length > MAX_CONSOLE_ENTRIES ? next.slice(next.length - MAX_CONSOLE_ENTRIES) : next,
      );
    });
    if (!consoleOpen()) {
      const isErr =
        entry.kind === "scriptError" ||
        (entry.kind === "log" && entry.level === "error") ||
        (entry.kind === "network" &&
          (entry.status === null || entry.status >= 400)) ||
        (entry.kind === "websocket" && entry.event === "error");
      if (isErr) {
        consoleUnreadErrors.update((n) => n + 1);
      }
    }
  }

  function clearConsole(): void {
    consoleEntries.set([]);
    consoleUnreadErrors.set(0);
  }

  function showToast(
    text: string,
    kind: "info" | "success" | "error" = "info",
  ): void {
    if (toastTimer !== undefined) {
      clearTimeout(toastTimer);
    }
    toast.set({ id: createId("toast"), text, kind });
    toastTimer = setTimeout(() => {
      toast.set(null);
      toastTimer = undefined;
    }, toastDurationMs);
  }

  function buildWorkspaceState(initialized: boolean): PersistedWorkspaceState {
    const limit = historyLimit();
    return {
      initialized,
      collections: collections().map(sanitizeCollectionForPersist),
      history: history().slice(0, limit).map(sanitizeHistoryEntryForPersist),
      environments: environments().map((e) => ({
        ...e,
        variables: e.variables.map((v) => ({ ...v })),
      })),
      activeEnvId: activeEnvId(),
      globals: globals().map((v) => ({ ...v })),
      tabs: tabs().map(sanitizeSessionTabForPersist),
      activeTabId: activeTabId(),
      sidebarSection: sidebarSection(),
      sidebarExpandedIds: [...sidebarExpandedIds()],
      responseWordWrap: responseWordWrap(),
      historyLimit: limit,
    };
  }

  function trackPersist(promise: Promise<unknown>): Promise<void> {
    const wrapped = promise.then(
      () => undefined,
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        showToast(`Failed to persist workspace: ${msg}`, "error");
      },
    );
    pendingPersistOps.add(wrapped);
    void wrapped.finally(() => {
      pendingPersistOps.delete(wrapped);
    });
    return wrapped;
  }

  function runPersist(task: () => Promise<unknown>): void {
    hasUserMutations = true;
    void trackPersist(task());
  }

  /**
   * The draft object each tab was last stored with. Drafts are replaced on
   * every edit, never changed in place, so a tab whose draft is the same
   * object is saved without it (storage keeps its draft): a tab switch does
   * not rewrite every tab's request.
   */
  let storedSessionDrafts = new Map<string, RequestDraft>();

  function persistSessionNow(): Promise<void> {
    sessionDirty = false;
    const current = tabs();
    const sent = new Map(current.map((tab) => [tab.id, tab.draft] as const));
    const updates: SessionTabUpdate[] = current.map((tab) => {
      const meta = {
        id: tab.id,
        collectionId: tab.collectionId,
        folderId: tab.folderId,
        savedRequestId: tab.savedRequestId,
        dirty: tab.dirty,
        activeRequestTab: tab.activeRequestTab,
        activeResponseTab: tab.activeResponseTab,
      };
      return storedSessionDrafts.get(tab.id) === tab.draft
        ? meta
        : { ...meta, draft: cloneRequestDraft(tab.draft, true) };
    });
    const currentActiveTab = activeTabId();
    return trackPersist(
      repo.saveSession(updates, currentActiveTab).then(
        () => {
          storedSessionDrafts = sent;
        },
        (err: unknown) => {
          // The next save sends every draft again.
          storedSessionDrafts = new Map();
          throw err;
        },
      ),
    );
  }

  function scheduleSessionSave(): void {
    hasUserMutations = true;
    sessionDirty = true;
    if (sessionSaveTimer !== undefined) {
      clearTimeout(sessionSaveTimer);
    }
    sessionSaveTimer = setTimeout(() => {
      sessionSaveTimer = undefined;
      void persistSessionNow();
    }, saveDebounceMs);
  }

  async function flushPersistence(): Promise<void> {
    if (sessionSaveTimer !== undefined) {
      clearTimeout(sessionSaveTimer);
      sessionSaveTimer = undefined;
    }
    if (sessionDirty) {
      await persistSessionNow();
    }
    while (pendingPersistOps.size > 0) {
      await Promise.all(Array.from(pendingPersistOps));
    }
  }

  function updateTabById(
    tabId: string,
    fn: (tab: RequestTab) => RequestTab,
  ): void {
    tabs.update((list) => list.map((t) => (t.id === tabId ? fn(t) : t)));
  }

  function updateActiveDraft(
    updater: (draft: RequestDraft) => RequestDraft,
  ): void {
    const id = activeTab().id;
    updateTabById(id, (tab) => ({
      ...tab,
      dirty: true,
      draft: updater(tab.draft),
    }));
    scheduleSessionSave();
  }

  /**
   * Applies scripts' variable writes to the globals, one collection and one
   * environment, and persists each changed scope. Writes to a scope without a
   * target (no collection, no environment, or one deleted meanwhile) are
   * dropped. Callers outside a `batch` use `commitVariableMutations`.
   */
  function applyVariableMutations(
    mutations: VariableMutationsBundle,
    target: { collectionId: string | null; environmentId: string | null },
  ): void {
    const now = Date.now();
    if (hasScopeMutations(mutations.globals)) {
      const nextGlobals = applyScopeMutations(globals(), mutations.globals);
      globals.set(nextGlobals);
      const snapshot = nextGlobals.map((v) => ({ ...v }));
      runPersist(() => repo.replaceVariables("global", "", snapshot));
    }
    const collectionId = target.collectionId;
    if (collectionId && hasScopeMutations(mutations.collection)) {
      const col = collections().find((c) => c.id === collectionId);
      if (col) {
        const nextVars = applyScopeMutations(col.variables, mutations.collection);
        collections.update((list) =>
          list.map((c) =>
            c.id === collectionId ? { ...c, variables: nextVars, updatedAt: now } : c,
          ),
        );
        const snapshot = nextVars.map((v) => ({ ...v }));
        runPersist(() => repo.replaceVariables("collection", collectionId, snapshot));
      }
    }
    const environmentId = target.environmentId;
    if (environmentId && hasScopeMutations(mutations.environment)) {
      const env = environments().find((e) => e.id === environmentId);
      if (env) {
        const nextVars = applyScopeMutations(env.variables, mutations.environment);
        environments.update((list) =>
          list.map((e) =>
            e.id === environmentId ? { ...e, variables: nextVars, updatedAt: now } : e,
          ),
        );
        const snapshot = nextVars.map((v) => ({ ...v }));
        runPersist(() => repo.replaceVariables("environment", environmentId, snapshot));
      }
    }
  }

  /** Large raw bodies stay out of memory only where storage reads them back. */
  const canOmitBodies = typeof repo.getRequestRawBody === "function";

  /** The draft a saved request keeps in memory (without a large raw body). */
  function inMemoryDraft(draft: RequestDraft, requestId: string): RequestDraft {
    return canOmitBodies ? omitLargeBody(draft, requestId) : draft;
  }

  /** `col` with every raw body the load left out read back (exports). */
  async function completeCollection(col: Collection): Promise<Collection> {
    const completeRequests = (requests: CollectionRequestItem[]) =>
      Promise.all(
        requests.map(async (r) =>
          isBodyOmitted(r.draft) ? { ...r, draft: await completeDraft(r.draft) } : r,
        ),
      );
    const completeFolders = (folders: CollectionFolder[]): Promise<CollectionFolder[]> =>
      Promise.all(
        folders.map(async (f) => ({
          ...f,
          requests: await completeRequests(f.requests),
          folders: await completeFolders(f.folders),
        })),
      );
    return { ...col, requests: await completeRequests(col.requests), folders: await completeFolders(col.folders) };
  }

  /** After a copy of a request is stored, its left-out body is read from the copy. */
  function repointOmittedBody(collectionId: string, requestId: string): void {
    collections.update((list) =>
      list.map((c) => {
        if (c.id !== collectionId) return c;
        const res = updateRequestInCollection(c, requestId, (item) =>
          item.draft.body.rawOmitted && item.draft.body.rawOmitted.requestId !== requestId
            ? {
                ...item,
                draft: {
                  ...item.draft,
                  body: { ...item.draft.body, rawOmitted: { ...item.draft.body.rawOmitted, requestId } },
                },
              }
            : item,
        );
        return res.updated ? res.collection : c;
      }),
    );
  }

  async function completeDraft(draft: RequestDraft): Promise<RequestDraft> {
    const omitted = draft.body.rawOmitted;
    if (!omitted) return draft;
    const raw = repo.getRequestRawBody ? await repo.getRequestRawBody(omitted.requestId) : null;
    if (raw === null) {
      throw new Error(`The body of "${draft.name}" could not be read from storage.`);
    }
    return withRawBody(draft, raw);
  }

  function prependHistoryEntry(entry: HistoryEntry): void {
    const limit = historyLimit();
    history.update((prev) => [toHistorySummary(entry), ...prev].slice(0, limit));
    runPersist(() => repo.appendHistory(entry, limit));
  }

  async function hydrateFromStorage(): Promise<void> {
    try {
      const loaded = await repo.loadWorkspace();
      if (loaded && loaded.initialized && !hasUserMutations) {
        batch(() => {
          const limit = clampHistoryLimit(
            typeof loaded.historyLimit === "number" && loaded.historyLimit > 0
              ? loaded.historyLimit
              : historyLimit(),
          );
          const sanitizedCols = loaded.collections.map(normalizeCollection);
          const sanitizedHist = loaded.history
            .slice(0, limit)
            .map(normalizeHistorySummary);
          const sanitizedEnvs = loaded.environments.map(normalizeEnvironment);
          const validActiveEnvId =
            loaded.activeEnvId &&
            sanitizedEnvs.some((e) => e.id === loaded.activeEnvId)
              ? loaded.activeEnvId
              : null;

          historyLimit.set(limit);
          collections.set(sanitizedCols);
          history.set(sanitizedHist);
          environments.set(sanitizedEnvs);
          activeEnvId.set(validActiveEnvId);
          globals.set(normalizeEnvVarList(loaded.globals));
          if (VALID_SIDEBAR_SECTIONS.has(loaded.sidebarSection)) {
            sidebarSection.set(loaded.sidebarSection);
          }
          const validNodeIds = collectValidSidebarNodeIds(sanitizedCols);
          sidebarExpandedIds.set(
            normalizeSidebarExpandedIds(loaded.sidebarExpandedIds, validNodeIds),
          );
          if (typeof loaded.responseWordWrap === "boolean") {
            responseWordWrap.set(loaded.responseWordWrap);
          }

          // Restore saved session tabs if present; otherwise open first saved request
          const currentTabs = tabs();
          const initialUntouched =
            currentTabs.length === 1 &&
            currentTabs[0].id === initialTab.id &&
            !currentTabs[0].dirty &&
            !currentTabs[0].loading &&
            !currentTabs[0].response &&
            !currentTabs[0].error;

          if (initialUntouched) {
            if (Array.isArray(loaded.tabs) && loaded.tabs.length > 0) {
              const restoredTabs = loaded.tabs.map((t) =>
                normalizeSessionTab(t, sanitizedCols),
              );
              const restoredActive =
                loaded.activeTabId &&
                restoredTabs.some((t) => t.id === loaded.activeTabId)
                  ? loaded.activeTabId
                  : restoredTabs[0].id;
              tabs.set(restoredTabs);
              activeTabId.set(restoredActive);
              // Their drafts are the stored ones: not sent again until edited.
              storedSessionDrafts = new Map(restoredTabs.map((t) => [t.id, t.draft] as const));
            } else {
              const hydratedTab = createInitialTabFromCollections(sanitizedCols);
              tabs.set([hydratedTab]);
              activeTabId.set(hydratedTab.id);
            }
          }
        });
      } else if ((!loaded || !loaded.initialized) && !hasUserMutations) {
        // Fresh database: persist initial starter seed once so subsequent launches hydrate cleanly
        void trackPersist(repo.seedWorkspace(buildWorkspaceState(true)));
      }
    } catch {
      // Keep starter seed defaults when storage cannot be read
    } finally {
      ready.set(true);
    }
  }

  if (!options?.skipHydration) {
    void hydrateFromStorage();
    void uiLayoutAdapter
      .readJson<{ sidebarCollapsed?: unknown; sidebarWidth?: unknown }>(
        UI_LAYOUT_STORAGE_KEY,
      )
      .then((layout) => {
        if (!layout || hasSidebarLayoutMutation) return;
        batch(() => {
          if (typeof layout.sidebarCollapsed === "boolean") {
            sidebarCollapsed.set(layout.sidebarCollapsed);
          }
          if (typeof layout.sidebarWidth === "number") {
            sidebarWidth.set(clampSidebarWidth(layout.sidebarWidth));
          }
        });
      })
      .catch(() => undefined);
  }

  const store: WorkspaceStore = {
    ready,
    storageBackend: () => repo.backendName(),
    historyLimit,
    collections,
    history,
    environments,
    activeEnvId,
    activeEnvironment,
    activeVariables,
    resolvedVariablesForActiveTab,
    globals,
    mainView,
    scopeInspector,
    consoleOpen,
    consoleEntries,
    consoleUnreadErrors,
    tabs,
    activeTabId,
    activeTab,
    sidebarSection,
    sidebarCollapsed,
    sidebarWidth,
    sidebarExpandedIds,
    sidebarSearch,
    responseWordWrap,
    importModalOpen,
    importModalMode,
    migrationWizardOpen,
    databaseModalOpen,
    saveModalOpen,
    exportModalData,
    promptModalData,
    toast,

    // -----------------------------------------------------------------------
    // Tab actions
    // -----------------------------------------------------------------------

    newTab(draft?: Partial<RequestDraft>): string {
      const t = createRequestTab(draft);
      batch(() => {
        tabs.update((list) => [...list, t]);
        activeTabId.set(t.id);
        mainView.set(REQUEST_VIEW);
      });
      scheduleSessionSave();
      return t.id;
    },

    newWebSocketTab(draft?: Partial<RequestDraft>): string {
      const t = createRequestTab(createBlankWebSocketDraft(draft));
      batch(() => {
        tabs.update((list) => [...list, t]);
        activeTabId.set(t.id);
        mainView.set(REQUEST_VIEW);
      });
      scheduleSessionSave();
      return t.id;
    },

    selectTab(tabId: string): void {
      if (tabs().some((t) => t.id === tabId)) {
        const changed = activeTabId() !== tabId;
        batch(() => {
          activeTabId.set(tabId);
          mainView.set(REQUEST_VIEW);
        });
        if (changed) {
          scheduleSessionSave();
        }
      }
    },

    closeTab(tabId: string): void {
      const ctrl = controllers.get(tabId);
      if (ctrl) {
        // Bump sequence so the aborted request will not update state after close
        requestSeqByTab.set(tabId, (requestSeqByTab.get(tabId) ?? 0) + 1);
        ctrl.abort();
        controllers.delete(tabId);
      }
      const wsSess = wsSessions.get(tabId);
      if (wsSess) {
        wsSeqByTab.set(tabId, (wsSeqByTab.get(tabId) ?? 0) + 1);
        wsSessions.delete(tabId);
        wsSess.forceDispose();
      }

      const list = tabs();
      if (list.length <= 1) {
        const fresh = createRequestTab();
        batch(() => {
          tabs.set([fresh]);
          activeTabId.set(fresh.id);
        });
        scheduleSessionSave();
        return;
      }

      const idx = list.findIndex((t) => t.id === tabId);
      if (idx < 0) return;

      const next = list.filter((t) => t.id !== tabId);
      batch(() => {
        tabs.set(next);
        if (activeTabId() === tabId) {
          const fallback = next[Math.min(idx, next.length - 1)];
          activeTabId.set(fallback.id);
        }
      });
      scheduleSessionSave();
    },

    closeOtherTabs(tabId: string): void {
      const list = tabs();
      const target = list.find((t) => t.id === tabId);
      if (!target || list.length <= 1) return;

      for (const tab of list) {
        if (tab.id === tabId) continue;
        const ctrl = controllers.get(tab.id);
        if (ctrl) {
          requestSeqByTab.set(tab.id, (requestSeqByTab.get(tab.id) ?? 0) + 1);
          ctrl.abort();
          controllers.delete(tab.id);
        }
        const wsSess = wsSessions.get(tab.id);
        if (wsSess) {
          wsSeqByTab.set(tab.id, (wsSeqByTab.get(tab.id) ?? 0) + 1);
          wsSessions.delete(tab.id);
          wsSess.forceDispose();
        }
      }

      batch(() => {
        tabs.set([target]);
        activeTabId.set(target.id);
        mainView.set(REQUEST_VIEW);
      });
      scheduleSessionSave();
    },

    duplicateTab(tabId: string): string {
      const source = tabs().find((t) => t.id === tabId);
      const dup = createRequestTab(
        source
          ? {
              ...cloneRequestDraft(source.draft),
              name: `${source.draft.name} Copy`,
            }
          : undefined,
      );
      batch(() => {
        tabs.update((list) => [...list, dup]);
        activeTabId.set(dup.id);
      });
      scheduleSessionSave();
      return dup.id;
    },

    updateActiveDraft,

    updateActiveWebSocketConfig(patch: Partial<WebSocketConfig>): void {
      updateActiveDraft((d) => ({
        ...d,
        protocol: "websocket",
        ws: { ...ensureWebSocketConfig(d.ws), ...patch },
      }));
    },

    setActiveUrl(url: string): void {
      updateActiveDraft((d) => {
        const pathVariables = syncPathVariables(url, d.pathVariables);
        return {
          ...d,
          url,
          params: parseQueryParamsFromUrl(url, d.params),
          ...(pathVariables ? { pathVariables } : {}),
        };
      });
    },

    setActiveParams(params: KeyValueRow[]): void {
      updateActiveDraft((d) => ({
        ...d,
        params,
        url: applyQueryParamsToUrl(d.url, params),
      }));
    },

    setActiveRequestSubTab(sub: RequestSubTab): void {
      updateTabById(activeTab().id, (t) => ({ ...t, activeRequestTab: sub }));
      scheduleSessionSave();
    },

    setActiveResponseSubTab(sub: ResponseSubTab): void {
      updateTabById(activeTab().id, (t) => ({ ...t, activeResponseTab: sub }));
      scheduleSessionSave();
    },

    toggleResponseWordWrap(): void {
      responseWordWrap.update((v) => !v);
      const next = responseWordWrap();
      runPersist(() => repo.setSetting("workspace.responseWordWrap", next));
    },

    // -----------------------------------------------------------------------
    // HTTP Execution
    // -----------------------------------------------------------------------

    async sendActiveRequest(): Promise<void> {
      const tab = activeTab();
      const tabId = tab.id;

      // Cancel any prior in-flight request on this tab
      const existingCtrl = controllers.get(tabId);
      const reqSeq = (requestSeqByTab.get(tabId) ?? 0) + 1;
      requestSeqByTab.set(tabId, reqSeq);
      if (existingCtrl) {
        existingCtrl.abort();
      }

      const ctrl = new AbortController();
      controllers.set(tabId, ctrl);
      const draftSnapshot = cloneRequestDraft(tab.draft);
      const targetEnvId = activeEnvId();
      const prepared = prepareRequestExecution({
        collections: collections(),
        link: {
          collectionId: tab.collectionId,
          folderId: tab.folderId,
          requestId: tab.savedRequestId,
        },
        draft: draftSnapshot,
        requestScopeId: tab.savedRequestId ?? tab.id,
        context: createExecutionContext({
          globals: globals(),
          environment: activeEnvironment()?.variables ?? null,
        }),
      });
      const targetCollectionId = prepared.collectionId;
      const startedAt = Date.now();

      updateTabById(tabId, (t) => ({
        ...t,
        loading: true,
        loadingStartedAt: startedAt,
        error: null,
        testResults: [],
        scriptErrors: [],
      }));

      let execOut: ExecuteWithScriptsResult;
      try {
        execOut = await executeRequestWithScripts({
          ...prepared.options,
          fetchImpl: options?.resolveFetch?.(),
          ...(options?.authRuntime?.() ? { authRuntime: options.authRuntime() } : {}),
          signal: ctrl.signal,
          onConsoleEntry: (entry) => appendConsoleEntry(entry),
          onConsoleClear: () => clearConsole(),
        });
      } catch (err) {
        const elapsedMs = Math.max(0, Date.now() - startedAt);
        const msg = err instanceof Error ? err.message : String(err);
        const scriptErr: ScriptErrorEntry = {
          id: createId("serr"),
          message: msg,
          source: {
            scope: "request",
            name: draftSnapshot.name || "Untitled Request",
            phase: "prerequest",
          },
        };
        execOut = {
          httpResult: {
            ok: false,
            resolvedUrl: draftSnapshot.url,
            error: {
              kind: ctrl.signal.aborted ? "aborted" : "unknown",
              message: ctrl.signal.aborted ? "Request cancelled." : msg,
              elapsedMs,
              timestamp: Date.now(),
            },
          },
          workingDraft: draftSnapshot,
          testResults: [],
          scriptErrors: [scriptErr],
          mutations: {
            globals: { set: {}, unset: [], cleared: false },
            collection: { set: {}, unset: [], cleared: false },
            environment: { set: {}, unset: [], cleared: false },
          },
          finalVariables: {},
          localVariables: {},
          control: { skipRequest: false },
        };
      }

      if (controllers.get(tabId) === ctrl) {
        controllers.delete(tabId);
      }

      // Drop stale result if superseded by a newer send or tab closure
      if (requestSeqByTab.get(tabId) !== reqSeq) {
        return;
      }

      const tabStillOpen = tabs().some((t) => t.id === tabId);
      const { httpResult, testResults, scriptErrors, mutations } = execOut;

      batch(() => {
        applyVariableMutations(mutations, {
          collectionId: targetCollectionId,
          environmentId: targetEnvId,
        });

        if (httpResult.ok) {
          if (tabStillOpen) {
            updateTabById(tabId, (t) => ({
              ...t,
              loading: false,
              loadingStartedAt: null,
              response: httpResult.response,
              error: null,
              testResults,
              scriptErrors,
            }));
          }
          prependHistoryEntry({
            id: createId("hist"),
            timestamp: httpResult.response.timestamp || Date.now(),
            method: execOut.workingDraft.method,
            url: draftSnapshot.url,
            resolvedUrl: httpResult.resolvedUrl,
            status: httpResult.response.status,
            statusText: httpResult.response.statusText,
            elapsedMs: httpResult.response.elapsedMs,
            sizeBytes: httpResult.response.sizeBytes,
            errorMessage: null,
            // The auth that was sent, so a replay does not depend on the collection.
            draft: cloneRequestDraft(prepared.options.draft, true),
          });
        } else {
          if (tabStillOpen) {
            updateTabById(tabId, (t) => ({
              ...t,
              loading: false,
              loadingStartedAt: null,
              response: null,
              error: httpResult.error,
              testResults,
              scriptErrors,
            }));
          }
          prependHistoryEntry({
            id: createId("hist"),
            timestamp: httpResult.error.timestamp || Date.now(),
            method: execOut.workingDraft.method,
            url: draftSnapshot.url,
            resolvedUrl: httpResult.resolvedUrl,
            status: null,
            statusText: errorStatusLabel(httpResult.error),
            elapsedMs: httpResult.error.elapsedMs,
            sizeBytes: 0,
            errorMessage: httpResult.error.message,
            draft: cloneRequestDraft(prepared.options.draft, true),
          });
        }
      });
    },

    commitVariableMutations(
      mutations: VariableMutationsBundle,
      target: { collectionId: string | null; environmentId: string | null },
    ): void {
      batch(() => applyVariableMutations(mutations, target));
    },

    cancelActiveRequest(): void {
      const tabId = activeTab().id;
      const ctrl = controllers.get(tabId);
      if (ctrl) {
        ctrl.abort();
      }
    },

    // -----------------------------------------------------------------------
    // WebSocket Execution
    // -----------------------------------------------------------------------

    async connectActiveWebSocket(): Promise<void> {
      const tab = activeTab();
      if (!isWebSocketDraft(tab.draft)) return;
      const tabId = tab.id;

      // Cleanly tear down any existing session on this tab
      const existing = wsSessions.get(tabId);
      const seq = (wsSeqByTab.get(tabId) ?? 0) + 1;
      wsSeqByTab.set(tabId, seq);
      if (existing) {
        wsSessions.delete(tabId);
        existing.forceDispose();
      }

      const scopeChain = resolveRequestScopeChain(
        collections(),
        tab.collectionId,
        tab.folderId,
        tab.savedRequestId,
      );
      const tabDraft = cloneRequestDraft(tab.draft, true);
      const draftSnapshot = { ...tabDraft, auth: resolveEffectiveAuth(tabDraft.auth, scopeChain).auth };
      const variables = resolvedVariablesForActiveTab();
      let extraAuthHeaders: { name: string; value: string }[] = [];
      if (draftSnapshot.auth.type === "oauth2" || draftSnapshot.auth.type === "jwt") {
        try {
          const resolvedAuth = interpolateDraft(draftSnapshot, variables).auth;
          extraAuthHeaders = (await applyAuth(resolvedAuth, options?.authRuntime?.())).headers;
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), "error");
          return;
        }
        // The tab may have reconnected or closed meanwhile.
        if (wsSeqByTab.get(tabId) !== seq || !tabs().some((t) => t.id === tabId)) return;
      } else if (DYNAMIC_AUTH_TYPES.has(draftSnapshot.auth.type)) {
        showToast("Digest, AWS Signature, Hawk and OAuth 1.0 are not applied to WebSocket handshakes.", "info");
      }
      const prepared = prepareWebSocketHandshake(draftSnapshot, variables, extraAuthHeaders);

      const appendTabWsMsg = (
        msg: WsMessageEntry,
        patchRuntime?: (prev: RequestTab["wsRuntime"]) => RequestTab["wsRuntime"],
      ) => {
        updateTabById(tabId, (t) => {
          const base = patchRuntime ? patchRuntime(t.wsRuntime) : t.wsRuntime;
          const nextMessages = [...base.messages, msg];
          const capped =
            nextMessages.length > MAX_WS_MESSAGES
              ? nextMessages.slice(nextMessages.length - MAX_WS_MESSAGES)
              : nextMessages;
          return {
            ...t,
            wsRuntime: {
              ...base,
              messages: capped,
            },
          };
        });
      };

      if (!prepared.ok) {
        const errMsg: WsMessageEntry = {
          id: createId("wsmsg"),
          timestamp: prepared.error.timestamp,
          direction: "system",
          payloadType: "text",
          text: prepared.error.message,
          sizeBytes: 0,
          systemKind: "error",
        };
        batch(() => {
          appendTabWsMsg(errMsg, (prev) => ({
            ...prev,
            status: "disconnected",
            resolvedUrl: prepared.resolvedUrl || null,
            error: prepared.error,
          }));
          appendConsoleEntry({
            kind: "websocket",
            id: createId("con"),
            timestamp: prepared.error.timestamp,
            event: "error",
            url: prepared.resolvedUrl || draftSnapshot.url || "(empty URL)",
            summary: prepared.error.message,
            errorMessage: prepared.error.message,
          });
          prependHistoryEntry({
            id: createId("hist"),
            timestamp: prepared.error.timestamp,
            protocol: "websocket",
            method: "WS",
            url: draftSnapshot.url,
            resolvedUrl: prepared.resolvedUrl || draftSnapshot.url,
            status: null,
            statusText: errorStatusLabel(prepared.error),
            elapsedMs: 0,
            sizeBytes: 0,
            errorMessage: prepared.error.message,
            draft: draftSnapshot,
          });
        });
        showToast(prepared.error.message, "error");
        return;
      }

      if (prepared.warnings.length > 0) {
        for (const w of prepared.warnings) {
          appendConsoleEntry({
            kind: "log",
            id: createId("con"),
            timestamp: Date.now(),
            level: "warn",
            summary: w,
            details: [],
          });
        }
        showToast(prepared.warnings[0], "info");
      }

      const resolvedUrl = prepared.resolvedUrl;
      if (options?.cookieHeaderFor) {
        const jarCookies = await options.cookieHeaderFor(resolvedUrl).catch(() => "");
        // The tab may have reconnected or closed meanwhile.
        if (wsSeqByTab.get(tabId) !== seq || !tabs().some((t) => t.id === tabId)) return;
        appendJarCookies(prepared.headers, jarCookies);
      }
      const headerSummary = Object.entries(prepared.headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join("\n");

      batch(() => {
        updateTabById(tabId, (t) => ({
          ...t,
          wsRuntime: {
            ...t.wsRuntime,
            status: "connecting",
            resolvedUrl,
            error: null,
            closeCode: null,
            closeReason: null,
          },
        }));
        appendConsoleEntry({
          kind: "websocket",
          id: createId("con"),
          timestamp: Date.now(),
          event: "connecting",
          url: resolvedUrl,
          summary: `Connecting to ${resolvedUrl}`,
          details: headerSummary ? `Handshake Headers:\n${headerSummary}` : undefined,
        });
      });

      let opened = false;
      const session = openWebSocketSession({
        url: resolvedUrl,
        headers: prepared.headers,
        timeoutMs: draftSnapshot.settings.timeoutMs,
        connectImpl: options?.wsConnectImpl,
        callbacks: {
          onOpen: ({ elapsedMs }) => {
            if (wsSeqByTab.get(tabId) !== seq) return;
            if (!tabs().some((t) => t.id === tabId)) return;
            opened = true;
            const now = Date.now();
            const sysMsg: WsMessageEntry = {
              id: createId("wsmsg"),
              timestamp: now,
              direction: "system",
              payloadType: "text",
              text: `Connected to ${resolvedUrl} (${elapsedMs} ms)`,
              sizeBytes: 0,
              systemKind: "connected",
            };
            batch(() => {
              appendTabWsMsg(sysMsg, (prev) => ({
                ...prev,
                status: "connected",
                resolvedUrl,
                connectedAt: now,
                disconnectedAt: null,
                handshakeElapsedMs: elapsedMs,
                error: null,
                closeCode: null,
                closeReason: null,
              }));
              appendConsoleEntry({
                kind: "websocket",
                id: createId("con"),
                timestamp: now,
                event: "connected",
                url: resolvedUrl,
                summary: `Connected (${elapsedMs} ms)`,
                elapsedMs,
              });
              prependHistoryEntry({
                id: createId("hist"),
                timestamp: now,
                protocol: "websocket",
                method: "WS",
                url: draftSnapshot.url,
                resolvedUrl,
                status: 101,
                statusText: "Connected",
                elapsedMs,
                sizeBytes: 0,
                errorMessage: null,
                draft: draftSnapshot,
              });
            });
          },
          onMessage: (entry) => {
            if (wsSeqByTab.get(tabId) !== seq) return;
            if (!tabs().some((t) => t.id === tabId)) return;
            const preview =
              entry.payloadType === "binary"
                ? `[Binary ${entry.sizeBytes} B] ${(entry.hex ?? "").slice(0, 80)}`
                : entry.text.length > 120
                  ? `${entry.text.slice(0, 120)}…`
                  : entry.text;
            batch(() => {
              appendTabWsMsg(entry, (prev) => ({
                ...prev,
                receivedCount: prev.receivedCount + 1,
                receivedBytes: prev.receivedBytes + entry.sizeBytes,
              }));
              appendConsoleEntry({
                kind: "websocket",
                id: createId("con"),
                timestamp: entry.timestamp,
                event: "received",
                url: resolvedUrl,
                summary: preview || "(empty frame)",
                details:
                  entry.payloadType === "binary"
                    ? `Hex: ${entry.hex ?? ""}\nBase64: ${entry.base64 ?? ""}`
                    : entry.text,
                sizeBytes: entry.sizeBytes,
              });
            });
          },
          onClose: ({ code, reason, error }) => {
            if (wsSessions.get(tabId) === session) {
              wsSessions.delete(tabId);
            }
            if (wsSeqByTab.get(tabId) !== seq) return;
            if (!tabs().some((t) => t.id === tabId)) return;

            const now = Date.now();
            const isErr = Boolean(error && error.kind !== "aborted");
            const closeText = isErr
              ? error!.message
              : error?.kind === "aborted"
                ? error.message
                : reason
                  ? `Disconnected (${code ?? 1000}: ${reason})`
                  : `Disconnected (${code ?? 1000})`;

            const sysMsg: WsMessageEntry = {
              id: createId("wsmsg"),
              timestamp: now,
              direction: "system",
              payloadType: "text",
              text: closeText,
              sizeBytes: 0,
              systemKind: isErr ? "error" : "disconnected",
              closeCode: code,
              closeReason: reason || null,
            };

            batch(() => {
              appendTabWsMsg(sysMsg, (prev) => ({
                ...prev,
                status: "disconnected",
                disconnectedAt: now,
                closeCode: code,
                closeReason: reason || null,
                error: error ?? null,
              }));
              appendConsoleEntry({
                kind: "websocket",
                id: createId("con"),
                timestamp: now,
                event: isErr ? "error" : "disconnected",
                url: resolvedUrl,
                summary: closeText,
                closeCode: code,
                closeReason: reason || null,
                errorMessage: isErr ? error!.message : undefined,
                elapsedMs: error?.elapsedMs,
              });
              if (!opened && error && error.kind !== "aborted") {
                prependHistoryEntry({
                  id: createId("hist"),
                  timestamp: now,
                  protocol: "websocket",
                  method: "WS",
                  url: draftSnapshot.url,
                  resolvedUrl,
                  status: null,
                  statusText: errorStatusLabel(error),
                  elapsedMs: error.elapsedMs,
                  sizeBytes: 0,
                  errorMessage: error.message,
                  draft: draftSnapshot,
                });
              }
            });
          },
        },
      });

      wsSessions.set(tabId, session);
    },

    async disconnectActiveWebSocket(): Promise<void> {
      const tab = activeTab();
      const tabId = tab.id;
      const session = wsSessions.get(tabId);
      if (!session) {
        if (tab.wsRuntime.status !== "disconnected") {
          updateTabById(tabId, (t) => ({
            ...t,
            wsRuntime: { ...t.wsRuntime, status: "disconnected" },
          }));
        }
        return;
      }

      if (tab.wsRuntime.status === "connected") {
        updateTabById(tabId, (t) => ({
          ...t,
          wsRuntime: { ...t.wsRuntime, status: "closing" },
        }));
      }

      const wsCfg = ensureWebSocketConfig(tab.draft.ws);
      await session.close(wsCfg.closeCode, wsCfg.closeReason);
    },

    async sendActiveWebSocketMessage(): Promise<void> {
      const tab = activeTab();
      if (!isWebSocketDraft(tab.draft)) return;
      const tabId = tab.id;
      const session = wsSessions.get(tabId);
      if (!session || tab.wsRuntime.status !== "connected") {
        showToast("Connect to a WebSocket server before sending messages", "error");
        return;
      }

      const wsCfg = ensureWebSocketConfig(tab.draft.ws);
      const variables = resolvedVariablesForActiveTab();
      const encoded = encodeWebSocketPayload(
        wsCfg.messageDraft,
        wsCfg.messageFormat,
        variables,
      );
      if (!encoded.ok) {
        showToast(encoded.error, "error");
        return;
      }

      try {
        await session.send(encoded.data);
        const now = Date.now();
        const entry: WsMessageEntry = {
          id: createId("wsmsg"),
          timestamp: now,
          direction: "sent",
          payloadType: encoded.payloadType,
          text: encoded.text,
          ...(encoded.hex !== undefined ? { hex: encoded.hex } : {}),
          ...(encoded.base64 !== undefined ? { base64: encoded.base64 } : {}),
          sizeBytes: encoded.sizeBytes,
        };
        const resolvedUrl = tab.wsRuntime.resolvedUrl ?? tab.draft.url;
        const preview =
          entry.payloadType === "binary"
            ? `[Binary ${entry.sizeBytes} B] ${(entry.hex ?? "").slice(0, 80)}`
            : entry.text.length > 120
              ? `${entry.text.slice(0, 120)}…`
              : entry.text;

        batch(() => {
          updateTabById(tabId, (t) => {
            const nextMessages = [...t.wsRuntime.messages, entry];
            const capped =
              nextMessages.length > MAX_WS_MESSAGES
                ? nextMessages.slice(nextMessages.length - MAX_WS_MESSAGES)
                : nextMessages;
            return {
              ...t,
              wsRuntime: {
                ...t.wsRuntime,
                sentCount: t.wsRuntime.sentCount + 1,
                sentBytes: t.wsRuntime.sentBytes + entry.sizeBytes,
                messages: capped,
              },
            };
          });
          appendConsoleEntry({
            kind: "websocket",
            id: createId("con"),
            timestamp: now,
            event: "sent",
            url: resolvedUrl,
            summary: preview || "(empty frame)",
            details:
              entry.payloadType === "binary"
                ? `Hex: ${entry.hex ?? ""}\nBase64: ${entry.base64 ?? ""}`
                : entry.text,
            sizeBytes: entry.sizeBytes,
          });
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const now = Date.now();
        const resolvedUrl = tab.wsRuntime.resolvedUrl ?? tab.draft.url;
        batch(() => {
          updateTabById(tabId, (t) => {
            const errEntry: WsMessageEntry = {
              id: createId("wsmsg"),
              timestamp: now,
              direction: "system",
              payloadType: "text",
              text: `Send failed: ${msg}`,
              sizeBytes: 0,
              systemKind: "error",
            };
            const nextMessages = [...t.wsRuntime.messages, errEntry];
            return {
              ...t,
              wsRuntime: {
                ...t.wsRuntime,
                messages:
                  nextMessages.length > MAX_WS_MESSAGES
                    ? nextMessages.slice(nextMessages.length - MAX_WS_MESSAGES)
                    : nextMessages,
              },
            };
          });
          appendConsoleEntry({
            kind: "websocket",
            id: createId("con"),
            timestamp: now,
            event: "error",
            url: resolvedUrl,
            summary: `Send failed: ${msg}`,
            errorMessage: msg,
          });
        });
        showToast(`Failed to send WebSocket message: ${msg}`, "error");
      }
    },

    clearActiveWebSocketMessages(): void {
      const tabId = activeTab().id;
      updateTabById(tabId, (t) => ({
        ...t,
        wsRuntime: {
          ...t.wsRuntime,
          sentCount: 0,
          receivedCount: 0,
          sentBytes: 0,
          receivedBytes: 0,
          messages: [],
        },
      }));
    },

    // -----------------------------------------------------------------------
    // Collection, Recursive Folder & Saved Request CRUD
    // -----------------------------------------------------------------------

    createCollection(name: string): Collection {
      const now = Date.now();
      const col: Collection = {
        id: createId("col"),
        name: name.trim() || "New Collection",
        folders: [],
        requests: [],
        scripts: createDefaultScripts(),
        variables: [],
        createdAt: now,
        updatedAt: now,
      };
      const sortOrder = collections().length;
      collections.update((list) => [...list, col]);
      runPersist(() => repo.upsertCollection(col, sortOrder));
      return col;
    },

    renameCollection(collectionId: string, name: string): void {
      const trimmed = name.trim();
      if (!trimmed) return;
      let changedIdx = -1;
      let updatedCol: Collection | null = null;
      collections.update((list) =>
        list.map((c, idx) => {
          if (c.id !== collectionId) return c;
          changedIdx = idx;
          updatedCol = { ...c, name: trimmed, updatedAt: Date.now() };
          return updatedCol;
        }),
      );
      if (updatedCol && changedIdx >= 0) {
        const colToSave = updatedCol;
        const order = changedIdx;
        runPersist(() => repo.upsertCollection(colToSave, order));
      }
    },

    deleteCollection(collectionId: string): void {
      const target = collections().find((c) => c.id === collectionId);
      if (!target) return;
      const removedNodeIds = new Set<string>([collectionId]);
      const removedReqIds = new Set<string>();
      for (const folder of target.folders) {
        collectSubtreeIds(folder, removedNodeIds, removedReqIds);
      }
      const prevExpanded = sidebarExpandedIds();
      const nextExpanded = prevExpanded.filter((id) => !removedNodeIds.has(id));
      const expandedChanged = nextExpanded.length !== prevExpanded.length;

      batch(() => {
        collections.update((list) => list.filter((c) => c.id !== collectionId));
        if (expandedChanged) {
          sidebarExpandedIds.set(nextExpanded);
        }
        if (scopeInspector()?.collectionId === collectionId) {
          mainView.set(REQUEST_VIEW);
        }
        tabs.update((list) =>
          list.map((t) =>
            t.collectionId === collectionId
              ? {
                  ...t,
                  collectionId: null,
                  folderId: null,
                  savedRequestId: null,
                }
              : t,
          ),
        );
      });
      runPersist(() => repo.deleteCollection(collectionId));
      if (expandedChanged) {
        runPersist(() =>
          repo.setSetting("workspace.sidebarExpandedIds", nextExpanded),
        );
      }
      scheduleSessionSave();
    },

    createFolder(
      collectionId: string,
      parentFolderId: string | null,
      name: string,
    ): CollectionFolder | null {
      const targetCol = collections().find((c) => c.id === collectionId);
      if (!targetCol) return null;
      if (
        parentFolderId !== null &&
        !hasFolderId(targetCol.folders, parentFolderId)
      ) {
        return null;
      }

      const folder: CollectionFolder = {
        id: createId("fld"),
        name: name.trim() || "New Folder",
        folders: [],
        requests: [],
        scripts: createDefaultScripts(),
      };

      let inserted = false;
      collections.update((list) =>
        list.map((c) => {
          if (c.id !== collectionId) return c;
          if (parentFolderId === null) {
            inserted = true;
            return {
              ...c,
              folders: [...c.folders, folder],
              updatedAt: Date.now(),
            };
          }
          const res = insertFolderIntoTree(c.folders, parentFolderId, folder);
          if (res.inserted) {
            inserted = true;
            return { ...c, folders: res.folders, updatedAt: Date.now() };
          }
          return c;
        }),
      );

      if (!inserted) return null;
      const updatedCol = collections().find((c) => c.id === collectionId);
      const loc = updatedCol
        ? findFolderLocationInTree(updatedCol.folders, folder.id, null)
        : null;
      runPersist(() =>
        repo.upsertFolder(
          collectionId,
          parentFolderId,
          folder,
          loc?.sortOrder ?? 0,
        ),
      );
      return folder;
    },

    renameFolder(collectionId: string, folderId: string, name: string): void {
      const trimmed = name.trim();
      if (!trimmed) return;
      let updated = false;
      collections.update((list) =>
        list.map((c) => {
          if (c.id !== collectionId) return c;
          const res = renameFolderInTree(c.folders, folderId, trimmed);
          if (!res.updated) return c;
          updated = true;
          return { ...c, folders: res.folders, updatedAt: Date.now() };
        }),
      );
      if (updated) {
        const updatedCol = collections().find((c) => c.id === collectionId);
        const loc = updatedCol
          ? findFolderLocationInTree(updatedCol.folders, folderId, null)
          : null;
        if (loc) {
          runPersist(() =>
            repo.upsertFolder(
              collectionId,
              loc.parentFolderId,
              loc.folder,
              loc.sortOrder,
            ),
          );
        }
      }
    },

    deleteFolder(collectionId: string, folderId: string): void {
      let deleted = false;
      let removedFolders = new Set<string>();
      let removedRequests = new Set<string>();
      let nextExpanded: string[] | null = null;

      batch(() => {
        collections.update((list) =>
          list.map((c) => {
            if (c.id !== collectionId) return c;
            const res = deleteFolderFromTree(c.folders, folderId);
            if (!res.deleted) return c;
            deleted = true;
            removedFolders = res.removedFolderIds;
            removedRequests = res.removedRequestIds;
            return { ...c, folders: res.folders, updatedAt: Date.now() };
          }),
        );

        if (deleted) {
          const prevExpanded = sidebarExpandedIds();
          const pruned = prevExpanded.filter((id) => !removedFolders.has(id));
          if (pruned.length !== prevExpanded.length) {
            nextExpanded = pruned;
            sidebarExpandedIds.set(pruned);
          }
          const insp = scopeInspector();
          if (
            insp &&
            insp.kind === "folder" &&
            insp.collectionId === collectionId &&
            removedFolders.has(insp.folderId)
          ) {
            mainView.set(REQUEST_VIEW);
          }
          tabs.update((list) =>
            list.map((t) => {
              if (t.collectionId !== collectionId) return t;
              const folderDeleted =
                t.folderId !== null && removedFolders.has(t.folderId);
              const reqDeleted =
                t.savedRequestId !== null &&
                removedRequests.has(t.savedRequestId);
              if (folderDeleted || reqDeleted) {
                return {
                  ...t,
                  collectionId: null,
                  folderId: null,
                  savedRequestId: null,
                };
              }
              return t;
            }),
          );
        }
      });

      if (deleted) {
        runPersist(() => repo.deleteFolder(folderId));
        if (nextExpanded !== null) {
          const persisted = nextExpanded;
          runPersist(() =>
            repo.setSetting("workspace.sidebarExpandedIds", persisted),
          );
        }
        scheduleSessionSave();
      }
    },

    addRequestToCollection(
      collectionId: string,
      folderId: string | null,
      draft?: RequestDraft,
    ): CollectionRequestItem | null {
      const targetCol = collections().find((c) => c.id === collectionId);
      if (!targetCol) return null;
      if (folderId !== null && !hasFolderId(targetCol.folders, folderId)) {
        return null;
      }

      // New requests in a collection inherit its auth, as in Postman.
      const cloned = draft
        ? cloneRequestDraft(draft, true)
        : createBlankRequestDraft({ auth: createDefaultAuth("inherit") });
      const itemName =
        cloned.name.trim() ||
        (isWebSocketDraft(cloned) ? "Untitled WebSocket" : "Untitled Request");
      const stored: CollectionRequestItem = {
        id: createId("req"),
        name: itemName,
        draft: { ...cloned, name: itemName },
        updatedAt: Date.now(),
      };
      // Written in full; memory keeps it without a large raw body.
      const item: CollectionRequestItem = {
        ...stored,
        draft: inMemoryDraft(stored.draft, stored.id),
      };

      let inserted = false;
      collections.update((list) =>
        list.map((c) => {
          if (c.id !== collectionId) return c;
          if (folderId === null) {
            inserted = true;
            return {
              ...c,
              requests: [...c.requests, item],
              updatedAt: Date.now(),
            };
          }
          const res = insertRequestIntoFolders(c.folders, folderId, item);
          if (res.inserted) {
            inserted = true;
            return { ...c, folders: res.folders, updatedAt: Date.now() };
          }
          return c;
        }),
      );

      if (!inserted) return null;
      const updatedCol = collections().find((c) => c.id === collectionId);
      const loc = updatedCol
        ? findRequestLocationInCollection(updatedCol, item.id)
        : null;
      runPersist(() =>
        repo.upsertRequest(
          collectionId,
          folderId,
          stored,
          loc?.sortOrder ?? 0,
        ),
      );
      return item;
    },

    addWebSocketToCollection(
      collectionId: string,
      folderId: string | null,
      draft?: RequestDraft,
    ): CollectionRequestItem | null {
      return store.addRequestToCollection(
        collectionId,
        folderId,
        createBlankWebSocketDraft(draft),
      );
    },

    saveActiveTabToCollection(
      collectionId: string,
      folderId: string | null,
      name: string,
    ): void {
      const tab = activeTab();
      const finalName =
        name.trim() || tab.draft.name.trim() || "Untitled Request";
      const savedDraft: RequestDraft = {
        ...cloneRequestDraft(tab.draft, true),
        name: finalName,
      };
      const item = store.addRequestToCollection(
        collectionId,
        folderId,
        savedDraft,
      );
      if (!item) {
        showToast("Could not save request: target collection not found", "error");
        return;
      }

      batch(() => {
        updateTabById(tab.id, (t) => ({
          ...t,
          collectionId,
          folderId,
          savedRequestId: item.id,
          dirty: false,
          draft: { ...t.draft, name: item.name },
        }));
        saveModalOpen.set(false);
      });
      scheduleSessionSave();
      showToast(`Saved "${item.name}"`, "success");
    },

    saveActiveTab(): void {
      const tab = activeTab();
      if (!tab.collectionId || !tab.savedRequestId) {
        saveModalOpen.set(true);
        return;
      }

      const targetCollectionId = tab.collectionId;
      const targetRequestId = tab.savedRequestId;
      const nextName = tab.draft.name.trim() || "Untitled Request";
      const nextDraft: RequestDraft = {
        ...cloneRequestDraft(tab.draft, true),
        name: nextName,
      };

      let updated = false;
      collections.update((list) =>
        list.map((c) => {
          if (c.id !== targetCollectionId) return c;
          const res = updateRequestInCollection(c, targetRequestId, (existing) => ({
            ...existing,
            name: nextName,
            draft: inMemoryDraft(nextDraft, targetRequestId),
            updatedAt: Date.now(),
          }));
          if (res.updated) {
            updated = true;
            return res.collection;
          }
          return c;
        }),
      );

      if (!updated) {
        // Linked collection or saved item no longer exists: unlink and prompt Save As
        batch(() => {
          updateTabById(tab.id, (t) => ({
            ...t,
            collectionId: null,
            folderId: null,
            savedRequestId: null,
          }));
          saveModalOpen.set(true);
        });
        scheduleSessionSave();
        return;
      }

      updateTabById(tab.id, (t) => ({
        ...t,
        dirty: false,
        draft: { ...t.draft, name: nextName },
      }));
      const updatedCol = collections().find((c) => c.id === targetCollectionId);
      const loc = updatedCol
        ? findRequestLocationInCollection(updatedCol, targetRequestId)
        : null;
      if (loc) {
        // Written in full; memory keeps it without a large raw body.
        const stored = { ...loc.item, draft: nextDraft };
        runPersist(() =>
          repo.upsertRequest(
            targetCollectionId,
            loc.folderId,
            stored,
            loc.sortOrder,
          ),
        );
      }
      scheduleSessionSave();
      showToast(`Saved "${nextName}"`, "success");
    },

    renameCollectionRequest(
      collectionId: string,
      requestId: string,
      name: string,
    ): void {
      const trimmed = name.trim();
      if (!trimmed) return;
      let updated = false;

      batch(() => {
        collections.update((list) =>
          list.map((c) => {
            if (c.id !== collectionId) return c;
            const res = updateRequestInCollection(c, requestId, (item) => ({
              ...item,
              name: trimmed,
              draft: { ...item.draft, name: trimmed },
              updatedAt: Date.now(),
            }));
            if (res.updated) {
              updated = true;
              return res.collection;
            }
            return c;
          }),
        );

        if (updated) {
          tabs.update((list) =>
            list.map((t) =>
              t.savedRequestId === requestId
                ? { ...t, draft: { ...t.draft, name: trimmed } }
                : t,
            ),
          );
        }
      });

      if (updated) {
        const updatedCol = collections().find((c) => c.id === collectionId);
        const loc = updatedCol
          ? findRequestLocationInCollection(updatedCol, requestId)
          : null;
        if (loc) {
          runPersist(() =>
            repo.upsertRequest(
              collectionId,
              loc.folderId,
              loc.item,
              loc.sortOrder,
            ),
          );
        }
        scheduleSessionSave();
      }
    },

    deleteCollectionRequest(collectionId: string, requestId: string): void {
      let deleted = false;
      batch(() => {
        collections.update((list) =>
          list.map((c) => {
            if (c.id !== collectionId) return c;
            const res = deleteRequestFromCollection(c, requestId);
            if (res.deleted) {
              deleted = true;
              return res.collection;
            }
            return c;
          }),
        );
        if (deleted) {
          tabs.update((list) =>
            list.map((t) =>
              t.savedRequestId === requestId
                ? {
                    ...t,
                    collectionId: null,
                    folderId: null,
                    savedRequestId: null,
                  }
                : t,
            ),
          );
        }
      });
      if (deleted) {
        runPersist(() => repo.deleteRequest(requestId));
        scheduleSessionSave();
      }
    },

    duplicateCollectionRequest(collectionId: string, requestId: string): void {
      let duplicatedItem: CollectionRequestItem | null = null;
      collections.update((list) =>
        list.map((c) => {
          if (c.id !== collectionId) return c;
          const res = duplicateRequestInCollection(c, requestId);
          if (res.duplicated) {
            duplicatedItem = res.duplicated;
            return res.collection;
          }
          return c;
        }),
      );
      if (duplicatedItem) {
        const targetId = (duplicatedItem as CollectionRequestItem).id;
        const updatedCol = collections().find((c) => c.id === collectionId);
        const loc = updatedCol
          ? findRequestLocationInCollection(updatedCol, targetId)
          : null;
        if (loc) {
          // Persist duplicated request and re-sync sibling sort orders in list
          const folderId = loc.folderId;
          const siblings = loc.siblings;
          const startIdx = loc.sortOrder;
          runPersist(async () => {
            for (let i = startIdx; i < siblings.length; i++) {
              const sibling = siblings[i];
              if (sibling.id === targetId && isBodyOmitted(sibling.draft)) {
                // The copy is stored with the original's body; from then on
                // its own row holds it.
                await repo.upsertRequest(
                  collectionId,
                  folderId,
                  { ...sibling, draft: await completeDraft(sibling.draft) },
                  i,
                );
                repointOmittedBody(collectionId, targetId);
                continue;
              }
              await repo.upsertRequest(collectionId, folderId, sibling, i);
            }
          });
        }
      }
    },

    async openCollectionRequest(
      collectionId: string,
      folderId: string | null,
      item: CollectionRequestItem,
    ): Promise<void> {
      const focusExisting = (): boolean => {
        const existing = tabs().find((t) => t.savedRequestId === item.id);
        if (!existing) return false;
        const changed = activeTabId() !== existing.id;
        batch(() => {
          activeTabId.set(existing.id);
          mainView.set(REQUEST_VIEW);
        });
        if (changed) scheduleSessionSave();
        return true;
      };
      if (focusExisting()) return;
      let draft = item.draft;
      if (isBodyOmitted(draft)) {
        try {
          draft = await completeDraft(draft);
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), "error");
          return;
        }
        // Opened meanwhile (a second press while the body was read).
        if (focusExisting()) return;
      }
      const next = createRequestTab(cloneRequestDraft(draft), {
        collectionId,
        folderId,
        savedRequestId: item.id,
      });
      batch(() => {
        tabs.update((list) => [...list, next]);
        activeTabId.set(next.id);
        mainView.set(REQUEST_VIEW);
      });
      scheduleSessionSave();
    },

    // -----------------------------------------------------------------------
    // Postman v2.1 & cURL Import / Export
    // -----------------------------------------------------------------------

    importPostmanJson(jsonText: string) {
      try {
        const { collection, requestCount } =
          importPostmanCollectionV21(jsonText);
        const sortOrder = collections().length;
        collections.update((list) => [...list, collection]);
        runPersist(() => repo.upsertCollectionTree(collection, sortOrder));
        showToast(
          `Imported "${collection.name}" (${requestCount} ${requestCount === 1 ? "request" : "requests"})`,
          "success",
        );
        return { ok: true as const, collection, requestCount };
      } catch (err) {
        return {
          ok: false as const,
          error:
            err instanceof Error
              ? err.message
              : "Failed to import Postman JSON",
        };
      }
    },

    async exportCollectionAsPostman(collectionId: string): Promise<string | null> {
      const col = collections().find((c) => c.id === collectionId);
      if (!col) return null;
      return exportPostmanCollectionV21(await completeCollection(col));
    },

    completeDraft,

    importCurlToNewTab(curlCommand: string) {
      try {
        const draft = parseCurlCommand(curlCommand);
        const tabId = store.newTab(draft);
        return { ok: true as const, tabId };
      } catch (err) {
        return {
          ok: false as const,
          error: err instanceof Error ? err.message : "Failed to parse cURL",
        };
      }
    },

    exportActiveRequestAsCurl(): string {
      return generateCurlCommand(
        activeTab().draft,
        resolvedVariablesForActiveTab(),
      );
    },

    // -----------------------------------------------------------------------
    // History actions
    // -----------------------------------------------------------------------

    async openHistoryEntry(entry: HistorySummary): Promise<boolean> {
      let stored: HistoryEntry | null = null;
      try {
        stored = await repo.getHistoryEntry(entry.id);
      } catch {
        stored = null;
      }
      if (!stored) return false;
      store.newTab(cloneRequestDraft(normalizeHistoryEntry(stored).draft));
      return true;
    },

    deleteHistoryEntry(entryId: string): void {
      const prevLen = history().length;
      history.update((list) => list.filter((h) => h.id !== entryId));
      if (history().length !== prevLen) {
        runPersist(() => repo.deleteHistory(entryId));
      }
    },

    clearHistory(): void {
      if (history().length === 0) return;
      history.set([]);
      runPersist(() => repo.clearHistory());
    },

    async setHistoryLimit(limit: number): Promise<number> {
      const clamped = clampHistoryLimit(limit);
      historyLimit.set(clamped);
      history.update((prev) => prev.slice(0, clamped));
      hasUserMutations = true;
      await trackPersist(repo.setSetting("workspace.historyLimit", clamped));
      const removed = await repo.pruneHistory(clamped);
      return removed;
    },

    // -----------------------------------------------------------------------
    // Environment actions
    // -----------------------------------------------------------------------

    setActiveEnvId(envId: string | null): void {
      const nextId =
        envId !== null && environments().some((e) => e.id === envId)
          ? envId
          : null;
      if (activeEnvId() === nextId) return;
      activeEnvId.set(nextId);
      runPersist(() => repo.setSetting("workspace.activeEnvId", nextId));
    },

    createEnvironment(name: string): Environment {
      const env: Environment = {
        id: createId("env"),
        name: name.trim() || "New Environment",
        variables: [],
        updatedAt: Date.now(),
      };
      const sortOrder = environments().length;
      environments.update((list) => [...list, env]);
      runPersist(() => repo.upsertEnvironment(env, sortOrder));
      return env;
    },

    renameEnvironment(envId: string, name: string): void {
      const trimmed = name.trim();
      if (!trimmed) return;
      let changedIdx = -1;
      let updatedEnv: Environment | null = null;
      environments.update((list) =>
        list.map((e, idx) => {
          if (e.id !== envId) return e;
          changedIdx = idx;
          updatedEnv = { ...e, name: trimmed, updatedAt: Date.now() };
          return updatedEnv;
        }),
      );
      if (updatedEnv && changedIdx >= 0) {
        const envToSave = updatedEnv;
        const order = changedIdx;
        runPersist(() => repo.upsertEnvironment(envToSave, order));
      }
    },

    deleteEnvironment(envId: string): void {
      const exists = environments().some((e) => e.id === envId);
      if (!exists) return;
      batch(() => {
        environments.update((list) => list.filter((e) => e.id !== envId));
        if (activeEnvId() === envId) {
          activeEnvId.set(null);
        }
      });
      runPersist(() => repo.deleteEnvironment(envId));
    },

    setEnvironmentVariables(envId: string, variables: EnvVariable[]): void {
      let updated = false;
      const clonedVars = variables.map((v) => ({ ...v }));
      environments.update((list) =>
        list.map((e) => {
          if (e.id !== envId) return e;
          updated = true;
          return { ...e, variables: clonedVars, updatedAt: Date.now() };
        }),
      );
      if (updated) {
        runPersist(() =>
          repo.replaceVariables("environment", envId, clonedVars),
        );
      }
    },

    setGlobalVariables(variables: EnvVariable[]): void {
      const cloned = variables.map((v) => ({ ...v }));
      globals.set(cloned);
      runPersist(() => repo.replaceVariables("global", "", cloned));
    },

    // -----------------------------------------------------------------------
    // Collection / Folder Scripts, Variables & Scope Inspector
    // -----------------------------------------------------------------------

    updateCollectionAuth(collectionId: string, auth: AuthConfig): void {
      let changedIdx = -1;
      let updatedCol: Collection | null = null;
      const safe = ensureAuth(auth);
      collections.update((list) =>
        list.map((c, idx) => {
          if (c.id !== collectionId) return c;
          changedIdx = idx;
          updatedCol = { ...c, auth: safe, updatedAt: Date.now() };
          return updatedCol;
        }),
      );
      if (updatedCol && changedIdx >= 0) {
        const colToSave = updatedCol;
        const order = changedIdx;
        runPersist(() => repo.upsertCollection(colToSave, order));
      }
    },

    updateFolderAuth(collectionId: string, folderId: string, auth: AuthConfig): void {
      let updated = false;
      const safe = ensureAuth(auth);
      collections.update((list) =>
        list.map((c) => {
          if (c.id !== collectionId) return c;
          const res = updateFolderInTree(c.folders, folderId, (folder) => ({ ...folder, auth: safe }));
          if (!res.updated) return c;
          updated = true;
          return { ...c, folders: res.folders, updatedAt: Date.now() };
        }),
      );
      if (updated) {
        const updatedCol = collections().find((c) => c.id === collectionId);
        const loc = updatedCol ? findFolderLocationInTree(updatedCol.folders, folderId, null) : null;
        if (loc) {
          runPersist(() => repo.upsertFolder(collectionId, loc.parentFolderId, loc.folder, loc.sortOrder));
        }
      }
    },

    updateCollectionScripts(collectionId: string, scripts: ScriptConfig): void {
      let changedIdx = -1;
      let updatedCol: Collection | null = null;
      const safe = ensureScripts(scripts);
      collections.update((list) =>
        list.map((c, idx) => {
          if (c.id !== collectionId) return c;
          changedIdx = idx;
          updatedCol = { ...c, scripts: safe, updatedAt: Date.now() };
          return updatedCol;
        }),
      );
      if (updatedCol && changedIdx >= 0) {
        const colToSave = updatedCol;
        const order = changedIdx;
        runPersist(() => repo.upsertCollection(colToSave, order));
      }
    },

    setCollectionVariables(
      collectionId: string,
      variables: EnvVariable[],
    ): void {
      let updated = false;
      const clonedVars = variables.map((v) => ({ ...v }));
      collections.update((list) =>
        list.map((c) => {
          if (c.id !== collectionId) return c;
          updated = true;
          return { ...c, variables: clonedVars, updatedAt: Date.now() };
        }),
      );
      if (updated) {
        runPersist(() =>
          repo.replaceVariables("collection", collectionId, clonedVars),
        );
      }
    },

    updateFolderScripts(
      collectionId: string,
      folderId: string,
      scripts: ScriptConfig,
    ): void {
      let updated = false;
      const safe = ensureScripts(scripts);
      collections.update((list) =>
        list.map((c) => {
          if (c.id !== collectionId) return c;
          const res = updateFolderInTree(c.folders, folderId, (folder) => ({
            ...folder,
            scripts: safe,
          }));
          if (!res.updated) return c;
          updated = true;
          return { ...c, folders: res.folders, updatedAt: Date.now() };
        }),
      );
      if (updated) {
        const updatedCol = collections().find((c) => c.id === collectionId);
        const loc = updatedCol
          ? findFolderLocationInTree(updatedCol.folders, folderId, null)
          : null;
        if (loc) {
          runPersist(() =>
            repo.upsertFolder(
              collectionId,
              loc.parentFolderId,
              loc.folder,
              loc.sortOrder,
            ),
          );
        }
      }
    },

    openScopeInspector(target: ScopeInspectorTarget): void {
      mainView.set({ kind: "scope", target });
    },

    closeScopeInspector(): void {
      if (mainView().kind === "scope") mainView.set(REQUEST_VIEW);
    },

    openMainView(view: MainView): void {
      mainView.set(view);
    },

    showRequestView(): void {
      mainView.set(REQUEST_VIEW);
    },

    // -----------------------------------------------------------------------
    // Console Drawer actions
    // -----------------------------------------------------------------------

    toggleConsole(): void {
      const next = !consoleOpen();
      batch(() => {
        consoleOpen.set(next);
        if (next) {
          consoleUnreadErrors.set(0);
        }
      });
    },

    setConsoleOpen(open: boolean): void {
      batch(() => {
        consoleOpen.set(open);
        if (open) {
          consoleUnreadErrors.set(0);
        }
      });
    },

    appendConsoleEntry,

    clearConsole,

    // -----------------------------------------------------------------------
    // Sidebar / Modal / Toast / Database Maintenance actions
    // -----------------------------------------------------------------------

    setSidebarSection(section: SidebarSection): void {
      if (sidebarSection() === section) return;
      sidebarSection.set(section);
      runPersist(() => repo.setSetting("workspace.sidebarSection", section));
    },

    toggleSidebarCollapsed(): void {
      sidebarCollapsed.update((v) => !v);
      persistSidebarLayout();
    },

    setSidebarCollapsed(collapsed: boolean): void {
      if (sidebarCollapsed() === collapsed) return;
      sidebarCollapsed.set(collapsed);
      persistSidebarLayout();
    },

    setSidebarWidth(width: number): void {
      const clamped = clampSidebarWidth(width);
      if (sidebarWidth() === clamped) return;
      sidebarWidth.set(clamped);
      persistSidebarLayout();
    },

    toggleSidebarNodeExpanded(nodeId: string): void {
      if (!nodeId) return;
      const prev = sidebarExpandedIds();
      const exists = prev.includes(nodeId);
      const next = exists
        ? prev.filter((id) => id !== nodeId)
        : [...prev, nodeId];
      sidebarExpandedIds.set(next);
      runPersist(() => repo.setSetting("workspace.sidebarExpandedIds", next));
    },

    setSidebarNodeExpanded(nodeId: string, expanded: boolean): void {
      if (!nodeId) return;
      const prev = sidebarExpandedIds();
      const exists = prev.includes(nodeId);
      if (expanded === exists) return;
      const next = expanded
        ? [...prev, nodeId]
        : prev.filter((id) => id !== nodeId);
      sidebarExpandedIds.set(next);
      runPersist(() => repo.setSetting("workspace.sidebarExpandedIds", next));
    },

    setSidebarSearch(query: string): void {
      sidebarSearch.set(query);
    },

    openImportModal(mode: ImportModalMode = "curl"): void {
      importModalMode.set(mode);
      importModalOpen.set(true);
    },

    closeImportModal(): void {
      importModalOpen.set(false);
    },

    openMigrationWizard(): void {
      migrationWizardOpen.set(true);
    },

    closeMigrationWizard(): void {
      migrationWizardOpen.set(false);
    },

    applyMigrationResult(result: MigrationExecutionResult): void {
      const limit = historyLimit();
      const nextCols = result.nextCollections.map(normalizeCollection);
      const nextEnvs = result.nextEnvironments.map(normalizeEnvironment);
      const nextGlobals = normalizeEnvVarList(result.nextGlobals);
      // Imported entries come with their requests, the existing ones as summaries.
      const nextHist = result.nextHistory
        .slice(0, limit)
        .map(normalizeStoredHistoryEntry);
      const nextEnvId =
        result.nextActiveEnvId !== null &&
        nextEnvs.some((e) => e.id === result.nextActiveEnvId)
          ? result.nextActiveEnvId
          : null;

      const validNodeIds = collectValidSidebarNodeIds(nextCols);
      const nextExpanded = normalizeSidebarExpandedIds(
        sidebarExpandedIds(),
        validNodeIds,
      );

      batch(() => {
        collections.set(nextCols);
        sidebarExpandedIds.set(nextExpanded);
        environments.set(nextEnvs);
        globals.set(nextGlobals);
        history.set(nextHist.map(toHistorySummary));
        activeEnvId.set(nextEnvId);
      });
      // The imported requests are written with the entries; stored ones are kept.
      runPersist(() =>
        repo.replaceWorkspace({
          ...buildWorkspaceState(true),
          history: nextHist.map(sanitizeHistoryEntryForPersist),
        }),
      );

      const r = result.report;
      const colChanged =
        r.collections.imported +
        r.collections.overwritten +
        r.collections.renamed;
      const envChanged =
        r.environments.imported +
        r.environments.overwritten +
        r.environments.renamed;
      const globalChanged = r.globals.imported + r.globals.overwritten;
      const histChanged = r.history.imported;
      const parts: string[] = [];
      if (colChanged > 0) {
        parts.push(`${colChanged} collection${colChanged === 1 ? "" : "s"}`);
      }
      if (envChanged > 0) {
        parts.push(`${envChanged} env${envChanged === 1 ? "" : "s"}`);
      }
      if (globalChanged > 0) {
        parts.push(
          `${globalChanged} global${globalChanged === 1 ? "" : "s"}`,
        );
      }
      if (histChanged > 0) {
        parts.push(`${histChanged} history`);
      }
      const summary =
        parts.length > 0
          ? `Migrated ${parts.join(", ")} from Postman`
          : "Postman migration completed (no new items imported)";
      showToast(summary, parts.length > 0 ? "success" : "info");
    },

    openDatabaseModal(): void {
      databaseModalOpen.set(true);
    },

    closeDatabaseModal(): void {
      databaseModalOpen.set(false);
    },

    async getDatabaseStatus(): Promise<DatabaseStatus> {
      await flushPersistence();
      return repo.getDatabaseStatus();
    },

    async checkDatabaseIntegrity(): Promise<DatabaseIntegrityReport> {
      await flushPersistence();
      return repo.checkDatabaseIntegrity();
    },

    async backupDatabase(): Promise<DatabaseBackupResult> {
      await flushPersistence();
      return repo.backupDatabase();
    },

    async exportWorkspaceDatabaseJson(): Promise<DatabaseBackupResult> {
      await flushPersistence();
      return repo.exportWorkspaceJson();
    },

    async vacuumDatabase(): Promise<DatabaseVacuumResult> {
      await flushPersistence();
      return repo.vacuumDatabase();
    },

    flushPersistence,

    openSaveModal(): void {
      saveModalOpen.set(true);
    },

    closeSaveModal(): void {
      saveModalOpen.set(false);
    },

    openExportModal(data: ExportModalData): void {
      exportModalData.set(data);
    },

    closeExportModal(): void {
      exportModalData.set(null);
    },

    openPromptModal(data: PromptModalData): void {
      promptModalData.set(data);
    },

    closePromptModal(): void {
      promptModalData.set(null);
    },

    showToast,

    dismissToast(): void {
      if (toastTimer !== undefined) {
        clearTimeout(toastTimer);
        toastTimer = undefined;
      }
      toast.set(null);
    },

    async saveToDataFile(
      filename: string,
      content: string,
    ): Promise<string | null> {
      return repo.writeTextFile(filename, content);
    },
  };

  return store;
}
