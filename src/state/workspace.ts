import { batch, computed, signal } from "nsh";
import {
  applyQueryParamsToUrl,
  applyScopeMutations,
  buildLayeredVariableMap,
  buildVariableMap,
  executeRequestWithScripts,
  generateCurlCommand,
  hasScopeMutations,
  parseCurlCommand,
  parseQueryParamsFromUrl,
} from "../engine";
import type { ScriptChainEntry } from "../engine";
import { createStoreAdapter } from "../storage/adapter";
import {
  exportPostmanCollectionV21,
  importPostmanCollectionV21,
} from "../storage/postman";
import { createSeedCollections, createSeedEnvironments } from "../storage/seed";
import type { StoreAdapter, WorkspaceStore } from "../types/contracts";
import type { MigrationExecutionResult } from "../types/migration";
import type {
  Collection,
  CollectionFolder,
  CollectionRequestItem,
  ConsoleEntry,
  EnvVariable,
  Environment,
  ExportModalData,
  HistoryEntry,
  ImportModalMode,
  KeyValueRow,
  PersistedWorkspaceSnapshot,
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
} from "../types/models";
import {
  cloneRequestDraft,
  createBlankRequestDraft,
  createDefaultScripts,
  createId,
  createRequestTab,
  ensureScripts,
} from "../types/models";

export const WORKSPACE_STORAGE_KEY = "workspace";
export const WORKSPACE_SNAPSHOT_VERSION = 2;
export const MAX_HISTORY_ENTRIES = 200;
export const MAX_CONSOLE_ENTRIES = 500;

export interface WorkspaceStoreOptions {
  /** Debounce delay in ms before writing persisted workspace state (default: 200). */
  saveDebounceMs?: number;
  /** Toast auto-dismiss duration in ms (default: 3200). */
  toastDurationMs?: number;
  /** Skip async hydration on startup (defaults to false). */
  skipHydration?: boolean;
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
    if (col.requests.length > 0) {
      const first = col.requests[0];
      return createRequestTab(cloneRequestDraft(first.draft), {
        collectionId: col.id,
        folderId: null,
        savedRequestId: first.id,
      });
    }
    const nested = findFirstRequestInFolders(col.folders);
    if (nested) {
      return createRequestTab(cloneRequestDraft(nested.item.draft), {
        collectionId: col.id,
        folderId: nested.folderId,
        savedRequestId: nested.item.id,
      });
    }
  }
  return createRequestTab({
    name: "Untitled Request",
    method: "GET",
    url: "",
  });
}

function hasFolderId(folders: CollectionFolder[], folderId: string): boolean {
  for (const folder of folders) {
    if (folder.id === folderId) return true;
    if (hasFolderId(folder.folders, folderId)) return true;
  }
  return false;
}

function findFolderAncestorPath(
  folders: CollectionFolder[],
  targetFolderId: string,
  trail: CollectionFolder[] = [],
): CollectionFolder[] | null {
  for (const folder of folders) {
    const nextTrail = [...trail, folder];
    if (folder.id === targetFolderId) return nextTrail;
    const found = findFolderAncestorPath(folder.folders, targetFolderId, nextTrail);
    if (found) return found;
  }
  return null;
}

function findRequestAncestorPath(
  folders: CollectionFolder[],
  targetRequestId: string,
  trail: CollectionFolder[] = [],
): CollectionFolder[] | null {
  for (const folder of folders) {
    const nextTrail = [...trail, folder];
    if (folder.requests.some((r) => r.id === targetRequestId)) return nextTrail;
    const found = findRequestAncestorPath(folder.folders, targetRequestId, nextTrail);
    if (found) return found;
  }
  return null;
}

export interface ResolvedScopeChain {
  collection: Collection | null;
  ancestorFolders: CollectionFolder[];
}

export function resolveRequestScopeChain(
  collections: Collection[],
  collectionId: string | null,
  folderId: string | null,
  savedRequestId: string | null,
): ResolvedScopeChain {
  if (!collectionId) {
    return { collection: null, ancestorFolders: [] };
  }
  const col = collections.find((c) => c.id === collectionId) ?? null;
  if (!col) {
    return { collection: null, ancestorFolders: [] };
  }
  if (folderId) {
    const byFolder = findFolderAncestorPath(col.folders, folderId);
    if (byFolder) {
      return { collection: col, ancestorFolders: byFolder };
    }
  }
  if (savedRequestId) {
    if (col.requests.some((r) => r.id === savedRequestId)) {
      return { collection: col, ancestorFolders: [] };
    }
    const byReq = findRequestAncestorPath(col.folders, savedRequestId);
    if (byReq) {
      return { collection: col, ancestorFolders: byReq };
    }
  }
  return { collection: col, ancestorFolders: [] };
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

// ---------------------------------------------------------------------------
// Persistence Sanitization & Normalization
// ---------------------------------------------------------------------------

function sanitizeFolderForPersist(folder: CollectionFolder): CollectionFolder {
  return {
    id: folder.id,
    name: folder.name,
    folders: folder.folders.map(sanitizeFolderForPersist),
    requests: folder.requests.map((r) => ({
      id: r.id,
      name: r.name,
      draft: cloneRequestDraft(r.draft, true),
      updatedAt: r.updatedAt,
    })),
    scripts: ensureScripts(folder.scripts),
  };
}

function sanitizeCollectionForPersist(col: Collection): Collection {
  return {
    id: col.id,
    name: col.name,
    ...(col.description ? { description: col.description } : {}),
    folders: col.folders.map(sanitizeFolderForPersist),
    requests: col.requests.map((r) => ({
      id: r.id,
      name: r.name,
      draft: cloneRequestDraft(r.draft, true),
      updatedAt: r.updatedAt,
    })),
    scripts: ensureScripts(col.scripts),
    variables: (col.variables ?? []).map((v) => ({ ...v })),
    createdAt: col.createdAt,
    updatedAt: col.updatedAt,
  };
}

function sanitizeHistoryEntryForPersist(entry: HistoryEntry): HistoryEntry {
  return {
    ...entry,
    draft: cloneRequestDraft(entry.draft, true),
  };
}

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
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : now,
  };
}

function normalizeHistoryEntry(raw: HistoryEntry): HistoryEntry {
  const draft = normalizeDraft(raw.draft);
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : createId("hist"),
    timestamp: typeof raw.timestamp === "number" ? raw.timestamp : Date.now(),
    method: raw.method ?? draft.method,
    url: typeof raw.url === "string" ? raw.url : draft.url,
    resolvedUrl:
      typeof raw.resolvedUrl === "string" ? raw.resolvedUrl : draft.url,
    status: typeof raw.status === "number" ? raw.status : null,
    statusText: typeof raw.statusText === "string" ? raw.statusText : "",
    elapsedMs: typeof raw.elapsedMs === "number" ? raw.elapsedMs : 0,
    sizeBytes: typeof raw.sizeBytes === "number" ? raw.sizeBytes : 0,
    errorMessage: typeof raw.errorMessage === "string" ? raw.errorMessage : null,
    draft,
  };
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

async function loadPersistedSnapshot(
  adapter: StoreAdapter,
): Promise<PersistedWorkspaceSnapshot | null> {
  const snap = await adapter.readJson<Partial<PersistedWorkspaceSnapshot>>(
    WORKSPACE_STORAGE_KEY,
  );
  if (snap && typeof snap === "object") {
    const hasKnownField =
      Array.isArray(snap.collections) ||
      Array.isArray(snap.history) ||
      Array.isArray(snap.environments) ||
      Array.isArray(snap.globals) ||
      snap.activeEnvId !== undefined;
    if (hasKnownField) {
      return {
        version:
          typeof snap.version === "number"
            ? snap.version
            : WORKSPACE_SNAPSHOT_VERSION,
        collections: Array.isArray(snap.collections) ? snap.collections : [],
        history: Array.isArray(snap.history) ? snap.history : [],
        environments: Array.isArray(snap.environments) ? snap.environments : [],
        activeEnvId:
          typeof snap.activeEnvId === "string" ? snap.activeEnvId : null,
        globals: Array.isArray(snap.globals) ? snap.globals : [],
      };
    }
  }

  // Fallback compatibility if split keys exist from an earlier schema
  const [cols, hist, envs] = await Promise.all([
    adapter.readJson<Collection[]>("collections"),
    adapter.readJson<HistoryEntry[]>("history"),
    adapter.readJson<Environment[]>("environments"),
  ]);
  if (Array.isArray(cols) || Array.isArray(hist) || Array.isArray(envs)) {
    return {
      version: WORKSPACE_SNAPSHOT_VERSION,
      collections: Array.isArray(cols) ? cols : [],
      history: Array.isArray(hist) ? hist : [],
      environments: Array.isArray(envs) ? envs : [],
      activeEnvId:
        Array.isArray(envs) && envs.length > 0 ? envs[0].id : null,
    };
  }

  return null;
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
    default:
      return "Error";
  }
}

// ---------------------------------------------------------------------------
// WorkspaceStore Factory
// ---------------------------------------------------------------------------

/**
 * Creates the reactive `WorkspaceStore` with:
 * - Startup hydration from `StoreAdapter` (preserving first-launch seed data
 *   when no persisted state exists, and honoring empty saved collections)
 * - Debounced auto-save for all persistent mutations
 * - Full recursive folder & request CRUD with linked tab synchronization
 * - History recording (success + error entries) capped at 200 items
 * - Multi-tab management, URL <-> Params sync, cURL & Postman v2.1 import/export
 */
export function createWorkspaceStore(
  adapter: StoreAdapter = createStoreAdapter(),
  options?: WorkspaceStoreOptions,
): WorkspaceStore {
  const saveDebounceMs = Math.max(0, options?.saveDebounceMs ?? 200);
  const toastDurationMs = Math.max(100, options?.toastDurationMs ?? 3200);

  const seedCols = createSeedCollections();
  const seedEnvs = createSeedEnvironments();
  const initialTab = createInitialTabFromCollections(seedCols);

  const ready = signal(Boolean(options?.skipHydration));
  const collections = signal<Collection[]>(seedCols);
  const history = signal<HistoryEntry[]>([]);
  const environments = signal<Environment[]>(seedEnvs);
  const activeEnvId = signal<string | null>(seedEnvs[0]?.id ?? null);
  const globals = signal<EnvVariable[]>([]);
  const scopeInspector = signal<ScopeInspectorTarget | null>(null);
  const consoleOpen = signal(false);
  const consoleEntries = signal<ConsoleEntry[]>([]);
  const consoleUnreadErrors = signal(0);
  const tabs = signal<RequestTab[]>([initialTab]);
  const activeTabId = signal<string>(initialTab.id);

  const sidebarSection = signal<SidebarSection>("collections");
  const sidebarSearch = signal("");
  const responseWordWrap = signal(true);
  const importModalOpen = signal(false);
  const importModalMode = signal<ImportModalMode>("curl");
  const migrationWizardOpen = signal(false);
  const saveModalOpen = signal(false);
  const exportModalData = signal<ExportModalData | null>(null);
  const promptModalData = signal<PromptModalData | null>(null);
  const toast = signal<ToastMessage | null>(null);

  const controllers = new Map<string, AbortController>();
  const requestSeqByTab = new Map<string, number>();
  let toastTimer: number | undefined;
  let saveTimer: number | undefined;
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
      return next.length > MAX_CONSOLE_ENTRIES
        ? next.slice(next.length - MAX_CONSOLE_ENTRIES)
        : next;
    });
    if (!consoleOpen()) {
      const isErr =
        entry.kind === "scriptError" ||
        (entry.kind === "log" && entry.level === "error") ||
        (entry.kind === "network" &&
          (entry.status === null || entry.status >= 400));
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

  function buildSnapshot(): PersistedWorkspaceSnapshot {
    return {
      version: WORKSPACE_SNAPSHOT_VERSION,
      collections: collections().map(sanitizeCollectionForPersist),
      history: history()
        .slice(0, MAX_HISTORY_ENTRIES)
        .map(sanitizeHistoryEntryForPersist),
      environments: environments().map((e) => ({
        ...e,
        variables: e.variables.map((v) => ({ ...v })),
      })),
      activeEnvId: activeEnvId(),
      globals: globals().map((v) => ({ ...v })),
    };
  }

  async function persistNow(): Promise<void> {
    try {
      await adapter.writeJson(WORKSPACE_STORAGE_KEY, buildSnapshot());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      showToast(`Failed to persist workspace: ${msg}`, "error");
    }
  }

  function scheduleSave(): void {
    hasUserMutations = true;
    if (saveTimer !== undefined) {
      clearTimeout(saveTimer);
    }
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      void persistNow();
    }, saveDebounceMs);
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
  }

  function prependHistoryEntry(entry: HistoryEntry): void {
    history.update((prev) => [entry, ...prev].slice(0, MAX_HISTORY_ENTRIES));
    scheduleSave();
  }

  async function hydrateFromStorage(): Promise<void> {
    try {
      const loaded = await loadPersistedSnapshot(adapter);
      if (loaded && !hasUserMutations) {
        batch(() => {
          const sanitizedCols = loaded.collections.map(normalizeCollection);
          const sanitizedHist = loaded.history
            .slice(0, MAX_HISTORY_ENTRIES)
            .map(normalizeHistoryEntry);
          const sanitizedEnvs = loaded.environments.map(normalizeEnvironment);
          const validActiveEnvId =
            loaded.activeEnvId &&
            sanitizedEnvs.some((e) => e.id === loaded.activeEnvId)
              ? loaded.activeEnvId
              : null;

          collections.set(sanitizedCols);
          history.set(sanitizedHist);
          environments.set(sanitizedEnvs);
          activeEnvId.set(validActiveEnvId);
          globals.set(normalizeEnvVarList(loaded.globals));

          // If the initial seed tab has not been touched, load the first persisted request
          const currentTabs = tabs();
          if (
            currentTabs.length === 1 &&
            currentTabs[0].id === initialTab.id &&
            !currentTabs[0].dirty &&
            !currentTabs[0].loading &&
            !currentTabs[0].response &&
            !currentTabs[0].error
          ) {
            const hydratedTab = createInitialTabFromCollections(sanitizedCols);
            tabs.set([hydratedTab]);
            activeTabId.set(hydratedTab.id);
          }
        });
      }
    } catch {
      // Keep starter seed defaults when storage cannot be read
    } finally {
      ready.set(true);
    }
  }

  if (!options?.skipHydration) {
    void hydrateFromStorage();
  }

  const store: WorkspaceStore = {
    ready,
    collections,
    history,
    environments,
    activeEnvId,
    activeEnvironment,
    activeVariables,
    resolvedVariablesForActiveTab,
    globals,
    scopeInspector,
    consoleOpen,
    consoleEntries,
    consoleUnreadErrors,
    tabs,
    activeTabId,
    activeTab,
    sidebarSection,
    sidebarSearch,
    responseWordWrap,
    importModalOpen,
    importModalMode,
    migrationWizardOpen,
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
        scopeInspector.set(null);
      });
      return t.id;
    },

    selectTab(tabId: string): void {
      if (tabs().some((t) => t.id === tabId)) {
        batch(() => {
          activeTabId.set(tabId);
          scopeInspector.set(null);
        });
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

      const list = tabs();
      if (list.length <= 1) {
        const fresh = createRequestTab();
        batch(() => {
          tabs.set([fresh]);
          activeTabId.set(fresh.id);
        });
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
      return dup.id;
    },

    updateActiveDraft,

    setActiveUrl(url: string): void {
      updateActiveDraft((d) => ({
        ...d,
        url,
        params: parseQueryParamsFromUrl(url, d.params),
      }));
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
    },

    setActiveResponseSubTab(sub: ResponseSubTab): void {
      updateTabById(activeTab().id, (t) => ({ ...t, activeResponseTab: sub }));
    },

    toggleResponseWordWrap(): void {
      responseWordWrap.update((v) => !v);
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
      const scopeChain = resolveRequestScopeChain(
        collections(),
        tab.collectionId,
        tab.folderId,
        tab.savedRequestId,
      );
      const targetCollectionId = scopeChain.collection?.id ?? null;
      const targetEnvId = activeEnvId();

      const preRequestChain: ScriptChainEntry[] = [];
      const postResponseChain: ScriptChainEntry[] = [];

      if (scopeChain.collection) {
        const colScripts = ensureScripts(scopeChain.collection.scripts);
        if (colScripts.preRequest.trim()) {
          preRequestChain.push({
            source: {
              scope: "collection",
              name: scopeChain.collection.name,
              phase: "prerequest",
              scopeId: scopeChain.collection.id,
            },
            code: colScripts.preRequest,
          });
        }
        if (colScripts.postResponse.trim()) {
          postResponseChain.push({
            source: {
              scope: "collection",
              name: scopeChain.collection.name,
              phase: "test",
              scopeId: scopeChain.collection.id,
            },
            code: colScripts.postResponse,
          });
        }
      }

      for (const folder of scopeChain.ancestorFolders) {
        const fldScripts = ensureScripts(folder.scripts);
        if (fldScripts.preRequest.trim()) {
          preRequestChain.push({
            source: {
              scope: "folder",
              name: folder.name,
              phase: "prerequest",
              scopeId: folder.id,
            },
            code: fldScripts.preRequest,
          });
        }
        if (fldScripts.postResponse.trim()) {
          postResponseChain.push({
            source: {
              scope: "folder",
              name: folder.name,
              phase: "test",
              scopeId: folder.id,
            },
            code: fldScripts.postResponse,
          });
        }
      }

      const reqScripts = ensureScripts(draftSnapshot.scripts);
      if (reqScripts.preRequest.trim()) {
        preRequestChain.push({
          source: {
            scope: "request",
            name: draftSnapshot.name || "Untitled Request",
            phase: "prerequest",
            scopeId: tab.savedRequestId ?? tab.id,
          },
          code: reqScripts.preRequest,
        });
      }
      if (reqScripts.postResponse.trim()) {
        postResponseChain.push({
          source: {
            scope: "request",
            name: draftSnapshot.name || "Untitled Request",
            phase: "test",
            scopeId: tab.savedRequestId ?? tab.id,
          },
          code: reqScripts.postResponse,
        });
      }

      const globalsSnapshot = globals().map((v) => ({ ...v }));
      const collectionVarsSnapshot = (scopeChain.collection?.variables ?? []).map(
        (v) => ({ ...v }),
      );
      const envSnapshot = (activeEnvironment()?.variables ?? []).map((v) => ({
        ...v,
      }));
      const startedAt = Date.now();

      updateTabById(tabId, (t) => ({
        ...t,
        loading: true,
        loadingStartedAt: startedAt,
        error: null,
        testResults: [],
        scriptErrors: [],
      }));

      let execOut: Awaited<ReturnType<typeof executeRequestWithScripts>>;
      try {
        execOut = await executeRequestWithScripts({
          draft: draftSnapshot,
          preRequestChain,
          postResponseChain,
          globals: globalsSnapshot,
          collectionVariables: collectionVarsSnapshot,
          environmentVariables: envSnapshot,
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
      let mutatedAnyVars = false;

      batch(() => {
        // Persist variable mutations back to their respective scopes
        if (hasScopeMutations(mutations.globals)) {
          globals.update((curr) => applyScopeMutations(curr, mutations.globals));
          mutatedAnyVars = true;
        }
        if (targetCollectionId && hasScopeMutations(mutations.collection)) {
          collections.update((list) =>
            list.map((c) =>
              c.id === targetCollectionId
                ? {
                    ...c,
                    variables: applyScopeMutations(c.variables, mutations.collection),
                    updatedAt: Date.now(),
                  }
                : c,
            ),
          );
          mutatedAnyVars = true;
        }
        if (targetEnvId && hasScopeMutations(mutations.environment)) {
          environments.update((list) =>
            list.map((e) =>
              e.id === targetEnvId
                ? {
                    ...e,
                    variables: applyScopeMutations(e.variables, mutations.environment),
                    updatedAt: Date.now(),
                  }
                : e,
            ),
          );
          mutatedAnyVars = true;
        }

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
            draft: cloneRequestDraft(draftSnapshot, true),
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
            draft: cloneRequestDraft(draftSnapshot, true),
          });
        }
      });

      if (mutatedAnyVars) {
        scheduleSave();
      }
    },

    cancelActiveRequest(): void {
      const tabId = activeTab().id;
      const ctrl = controllers.get(tabId);
      if (ctrl) {
        ctrl.abort();
      }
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
      collections.update((list) => [...list, col]);
      scheduleSave();
      return col;
    },

    renameCollection(collectionId: string, name: string): void {
      const trimmed = name.trim();
      if (!trimmed) return;
      let changed = false;
      collections.update((list) =>
        list.map((c) => {
          if (c.id !== collectionId) return c;
          changed = true;
          return { ...c, name: trimmed, updatedAt: Date.now() };
        }),
      );
      if (changed) scheduleSave();
    },

    deleteCollection(collectionId: string): void {
      const exists = collections().some((c) => c.id === collectionId);
      if (!exists) return;
      batch(() => {
        collections.update((list) => list.filter((c) => c.id !== collectionId));
        if (scopeInspector()?.collectionId === collectionId) {
          scopeInspector.set(null);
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
      scheduleSave();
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
      scheduleSave();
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
      if (updated) scheduleSave();
    },

    deleteFolder(collectionId: string, folderId: string): void {
      let deleted = false;
      let removedFolders = new Set<string>();
      let removedRequests = new Set<string>();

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
          const insp = scopeInspector();
          if (
            insp &&
            insp.kind === "folder" &&
            insp.collectionId === collectionId &&
            removedFolders.has(insp.folderId)
          ) {
            scopeInspector.set(null);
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

      if (deleted) scheduleSave();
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

      const cloned = draft
        ? cloneRequestDraft(draft, true)
        : createBlankRequestDraft();
      const itemName = cloned.name.trim() || "Untitled Request";
      const item: CollectionRequestItem = {
        id: createId("req"),
        name: itemName,
        draft: { ...cloned, name: itemName },
        updatedAt: Date.now(),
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
      scheduleSave();
      return item;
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
            draft: nextDraft,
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
        return;
      }

      updateTabById(tab.id, (t) => ({
        ...t,
        dirty: false,
        draft: { ...t.draft, name: nextName },
      }));
      scheduleSave();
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

      if (updated) scheduleSave();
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
      if (deleted) scheduleSave();
    },

    duplicateCollectionRequest(collectionId: string, requestId: string): void {
      let duplicated = false;
      collections.update((list) =>
        list.map((c) => {
          if (c.id !== collectionId) return c;
          const res = duplicateRequestInCollection(c, requestId);
          if (res.duplicated) {
            duplicated = true;
            return res.collection;
          }
          return c;
        }),
      );
      if (duplicated) scheduleSave();
    },

    openCollectionRequest(
      collectionId: string,
      folderId: string | null,
      item: CollectionRequestItem,
    ): void {
      const existing = tabs().find((t) => t.savedRequestId === item.id);
      if (existing) {
        batch(() => {
          activeTabId.set(existing.id);
          scopeInspector.set(null);
        });
        return;
      }
      const next = createRequestTab(cloneRequestDraft(item.draft), {
        collectionId,
        folderId,
        savedRequestId: item.id,
      });
      batch(() => {
        tabs.update((list) => [...list, next]);
        activeTabId.set(next.id);
        scopeInspector.set(null);
      });
    },

    // -----------------------------------------------------------------------
    // Postman v2.1 & cURL Import / Export
    // -----------------------------------------------------------------------

    importPostmanJson(jsonText: string) {
      try {
        const { collection, requestCount } =
          importPostmanCollectionV21(jsonText);
        collections.update((list) => [...list, collection]);
        scheduleSave();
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

    exportCollectionAsPostman(collectionId: string): string | null {
      const col = collections().find((c) => c.id === collectionId);
      if (!col) return null;
      return exportPostmanCollectionV21(col);
    },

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

    openHistoryEntry(entry: HistoryEntry): void {
      store.newTab(cloneRequestDraft(entry.draft));
    },

    deleteHistoryEntry(entryId: string): void {
      const prevLen = history().length;
      history.update((list) => list.filter((h) => h.id !== entryId));
      if (history().length !== prevLen) {
        scheduleSave();
      }
    },

    clearHistory(): void {
      if (history().length === 0) return;
      history.set([]);
      scheduleSave();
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
      scheduleSave();
    },

    createEnvironment(name: string): Environment {
      const env: Environment = {
        id: createId("env"),
        name: name.trim() || "New Environment",
        variables: [],
        updatedAt: Date.now(),
      };
      environments.update((list) => [...list, env]);
      scheduleSave();
      return env;
    },

    renameEnvironment(envId: string, name: string): void {
      const trimmed = name.trim();
      if (!trimmed) return;
      let updated = false;
      environments.update((list) =>
        list.map((e) => {
          if (e.id !== envId) return e;
          updated = true;
          return { ...e, name: trimmed, updatedAt: Date.now() };
        }),
      );
      if (updated) scheduleSave();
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
      scheduleSave();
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
      if (updated) scheduleSave();
    },

    setGlobalVariables(variables: EnvVariable[]): void {
      globals.set(variables.map((v) => ({ ...v })));
      scheduleSave();
    },

    // -----------------------------------------------------------------------
    // Collection / Folder Scripts, Variables & Scope Inspector
    // -----------------------------------------------------------------------

    updateCollectionScripts(collectionId: string, scripts: ScriptConfig): void {
      let updated = false;
      const safe = ensureScripts(scripts);
      collections.update((list) =>
        list.map((c) => {
          if (c.id !== collectionId) return c;
          updated = true;
          return { ...c, scripts: safe, updatedAt: Date.now() };
        }),
      );
      if (updated) scheduleSave();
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
      if (updated) scheduleSave();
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
      if (updated) scheduleSave();
    },

    openScopeInspector(target: ScopeInspectorTarget): void {
      scopeInspector.set(target);
    },

    closeScopeInspector(): void {
      scopeInspector.set(null);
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
    // Sidebar / Modal / Toast / Data File Export actions
    // -----------------------------------------------------------------------

    setSidebarSection(section: SidebarSection): void {
      sidebarSection.set(section);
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
      const nextCols = result.nextCollections.map(normalizeCollection);
      const nextEnvs = result.nextEnvironments.map(normalizeEnvironment);
      const nextGlobals = normalizeEnvVarList(result.nextGlobals);
      const nextHist = result.nextHistory
        .slice(0, MAX_HISTORY_ENTRIES)
        .map(normalizeHistoryEntry);
      const nextEnvId =
        result.nextActiveEnvId !== null &&
        nextEnvs.some((e) => e.id === result.nextActiveEnvId)
          ? result.nextActiveEnvId
          : null;

      batch(() => {
        collections.set(nextCols);
        environments.set(nextEnvs);
        globals.set(nextGlobals);
        history.set(nextHist);
        activeEnvId.set(nextEnvId);
      });
      scheduleSave();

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
      return adapter.writeTextFile(filename, content);
    },
  };

  return store;
}
