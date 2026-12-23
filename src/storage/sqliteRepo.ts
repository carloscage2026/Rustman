import * as fs from "fs/promises";
import { SqliteStore } from "rustman/native";
import type {
  StoreAdapter,
  VariableScopeType,
  WorkspaceRepository,
} from "../types/contracts";
import type {
  Collection,
  CollectionFolder,
  CollectionRequestItem,
  DatabaseBackendKind,
  DatabaseBackupResult,
  DatabaseIntegrityReport,
  DatabaseStatus,
  DatabaseVacuumResult,
  EnvVariable,
  Environment,
  HistoryEntry,
  HttpMethod,
  PersistedSessionTab,
  PersistedWorkspaceSnapshot,
  PersistedWorkspaceState,
  RequestDraft,
  RequestTab,
  SessionTabUpdate,
  SidebarSection,
  StoredHistoryEntry,
} from "../types/models";
import {
  DEFAULT_HISTORY_LIMIT,
  cloneAuth,
  cloneRequestDraft,
  createBlankRequestDraft,
  createBlankWebSocketDraft,
  ensureScripts,
} from "../types/models";
import {
  createStoreAdapter,
  detectProcessDataDir,
  sanitizeExportFilename,
} from "./adapter";

export const DEFAULT_SQLITE_FILENAME = "rustman.db";
export const LEGACY_WORKSPACE_KEY = "workspace";
export const LEGACY_SESSION_KEY = "workspace-session";
export const LEGACY_SETTINGS_KEY = "workspace-settings";

export interface SqliteNativeBridge {
  open(dbPath: string): Promise<string>;
  close(dbPath?: string | null): Promise<void>;
  loadWorkspace(dbPath: string): Promise<string>;
  getRequestRawBody(dbPath: string, requestId: string): Promise<string | null>;
  getHistoryEntry(dbPath: string, entryId: string): Promise<string>;
  seedWorkspace(dbPath: string, payloadJson: string): Promise<void>;
  replaceWorkspace(dbPath: string, payloadJson: string): Promise<void>;
  upsertCollection(
    dbPath: string,
    collectionJson: string,
    sortOrder: number,
  ): Promise<void>;
  upsertCollectionTree(
    dbPath: string,
    collectionJson: string,
    sortOrder: number,
  ): Promise<void>;
  deleteCollection(dbPath: string, collectionId: string): Promise<void>;
  upsertFolder(
    dbPath: string,
    collectionId: string,
    parentFolderId: string | null,
    folderJson: string,
    sortOrder: number,
  ): Promise<void>;
  deleteFolder(dbPath: string, folderId: string): Promise<void>;
  upsertRequest(
    dbPath: string,
    collectionId: string,
    folderId: string | null,
    requestJson: string,
    sortOrder: number,
  ): Promise<void>;
  deleteRequest(dbPath: string, requestId: string): Promise<void>;
  upsertEnvironment(
    dbPath: string,
    envJson: string,
    sortOrder: number,
  ): Promise<void>;
  deleteEnvironment(dbPath: string, envId: string): Promise<void>;
  replaceVariables(
    dbPath: string,
    scopeType: string,
    scopeId: string,
    varsJson: string,
  ): Promise<void>;
  appendHistory(
    dbPath: string,
    entryJson: string,
    limit: number,
  ): Promise<void>;
  deleteHistory(dbPath: string, entryId: string): Promise<void>;
  clearHistory(dbPath: string): Promise<void>;
  pruneHistory(dbPath: string, limit: number): Promise<number>;
  saveSession(
    dbPath: string,
    tabsJson: string,
    activeTabId: string | null,
  ): Promise<void>;
  getSetting(dbPath: string, key: string): Promise<string | null>;
  setSetting(dbPath: string, key: string, valueJson: string): Promise<void>;
  deleteSetting(dbPath: string, key: string): Promise<void>;
  getStatus(dbPath: string): Promise<string>;
  checkIntegrity(dbPath: string): Promise<string>;
  backupDatabase(dbPath: string, targetPath: string): Promise<string>;
  exportWorkspaceJson(dbPath: string, targetPath: string): Promise<string>;
  vacuumDatabase(dbPath: string): Promise<string>;
}

export interface SqliteRepositoryOptions {
  /** Directory rooted at `${dataDir}` (used for default DB, backups & exports). */
  dataDir?: string | null;
  /** Explicit SQLite path (e.g. `"/tmp/test.db"` or `":memory:test-1"`). */
  dbPath?: string;
  /** Optional native bridge override for tests. */
  nativeBridge?: SqliteNativeBridge;
}

export function formatTimestampSlug(date = new Date()): string {
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mi = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${yyyy}${mm}${dd}-${hh}${mi}${ss}`;
}

export function sanitizeFolderForPersist(
  folder: CollectionFolder,
): CollectionFolder {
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
    ...(folder.auth ? { auth: cloneAuth(folder.auth) } : {}),
  };
}

export function sanitizeCollectionForPersist(col: Collection): Collection {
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
    ...(col.auth ? { auth: cloneAuth(col.auth) } : {}),
    createdAt: col.createdAt,
    updatedAt: col.updatedAt,
  };
}

/** A copy to store; an entry without its request (a summary) stays one. */
export function sanitizeHistoryEntryForPersist(entry: HistoryEntry): HistoryEntry;
export function sanitizeHistoryEntryForPersist(entry: StoredHistoryEntry): StoredHistoryEntry;
export function sanitizeHistoryEntryForPersist(entry: StoredHistoryEntry): StoredHistoryEntry {
  return entry.draft ? { ...entry, draft: cloneRequestDraft(entry.draft, true) } : { ...entry };
}

/** A request made from what a history entry says of it, when its own is gone. */
function draftFromHistoryFields(entry: StoredHistoryEntry): RequestDraft {
  const named = entry.name ? { name: entry.name } : {};
  return entry.method === "WS" || entry.protocol === "websocket"
    ? createBlankWebSocketDraft({ ...named, url: entry.url })
    : createBlankRequestDraft({ ...named, method: entry.method as HttpMethod, url: entry.url });
}

/** `next` with each entry's request: its own, else the one `stored` has for its id. */
function withStoredHistoryDrafts(
  next: readonly StoredHistoryEntry[],
  stored: readonly StoredHistoryEntry[],
): HistoryEntry[] {
  const drafts = new Map<string, RequestDraft>();
  for (const h of stored) if (h.draft) drafts.set(h.id, h.draft);
  return next.map((h) => ({ ...h, draft: h.draft ?? drafts.get(h.id) ?? draftFromHistoryFields(h) }));
}

export function sanitizeSessionTabForPersist(
  tab: RequestTab | PersistedSessionTab,
): PersistedSessionTab {
  return {
    id: tab.id,
    collectionId: tab.collectionId,
    folderId: tab.folderId,
    savedRequestId: tab.savedRequestId,
    dirty: tab.dirty,
    activeRequestTab: tab.activeRequestTab,
    activeResponseTab: tab.activeResponseTab,
    draft: cloneRequestDraft(tab.draft, true),
  };
}

function sanitizeWorkspaceStateForPersist(
  state: PersistedWorkspaceState,
): PersistedWorkspaceState {
  return {
    initialized: state.initialized,
    collections: state.collections.map(sanitizeCollectionForPersist),
    history: state.history.map(sanitizeHistoryEntryForPersist),
    environments: state.environments.map((e) => ({
      ...e,
      variables: e.variables.map((v) => ({ ...v })),
    })),
    activeEnvId: state.activeEnvId,
    globals: state.globals.map((v) => ({ ...v })),
    tabs: state.tabs.map(sanitizeSessionTabForPersist),
    activeTabId: state.activeTabId,
    sidebarSection: state.sidebarSection,
    sidebarExpandedIds: Array.isArray(state.sidebarExpandedIds)
      ? Array.from(
          new Set(
            state.sidebarExpandedIds.filter(
              (id): id is string => typeof id === "string" && id.length > 0,
            ),
          ),
        )
      : [],
    responseWordWrap: state.responseWordWrap,
    historyLimit: state.historyLimit,
  };
}

function getNativeBridge(override?: SqliteNativeBridge): SqliteNativeBridge {
  if (override) return override;
  return SqliteStore as unknown as SqliteNativeBridge;
}

export function isNativeSqliteAvailable(): boolean {
  try {
    return (
      typeof SqliteStore !== "undefined" &&
      SqliteStore !== null &&
      typeof (SqliteStore as unknown as Partial<SqliteNativeBridge>)
        .loadWorkspace === "function"
    );
  } catch {
    return false;
  }
}

export function resolveSqliteDbPath(dataDir: string): string {
  const normalized = dataDir.trim().replace(/[\\/]+$/, "");
  return `${normalized}/${DEFAULT_SQLITE_FILENAME}`;
}

function deriveBaseDirFromDbPath(dbPath: string): string | null {
  if (dbPath === ":memory:" || dbPath.startsWith(":memory:")) {
    return null;
  }
  const idx = Math.max(dbPath.lastIndexOf("/"), dbPath.lastIndexOf("\\"));
  return idx > 0 ? dbPath.slice(0, idx) : null;
}

/**
 * Creates a normalized SQLite-backed `WorkspaceRepository` communicating with
 * the embedded Rust native module (`ext/rustman-native`).
 */
export function createSqliteWorkspaceRepository(
  options?: SqliteRepositoryOptions,
): WorkspaceRepository {
  const resolvedDataDir =
    options?.dataDir !== undefined
      ? options.dataDir
        ? options.dataDir.trim().replace(/[\\/]+$/, "")
        : null
      : detectProcessDataDir();

  const resolvedDbPath =
    options?.dbPath?.trim() ||
    (resolvedDataDir ? resolveSqliteDbPath(resolvedDataDir) : ":memory:");

  const baseDir = resolvedDataDir ?? deriveBaseDirFromDbPath(resolvedDbPath);
  const bridge = getNativeBridge(options?.nativeBridge);

  // Strict FIFO queue so dependent incremental writes (e.g. create collection ->
  // create folder -> create request) always execute in exact submission order.
  let queueTail: Promise<void> = Promise.resolve();
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queueTail.catch(() => undefined).then(task);
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return {
    backendName(): DatabaseBackendKind {
      return "sqlite";
    },

    dbPath(): string | null {
      return resolvedDbPath;
    },

    async loadWorkspace(): Promise<PersistedWorkspaceState | null> {
      return enqueue(async () => {
        const raw = await bridge.loadWorkspace(resolvedDbPath);
        if (!raw) return null;
        return JSON.parse(raw) as PersistedWorkspaceState;
      });
    },

    async getRequestRawBody(requestId: string): Promise<string | null> {
      // Queued behind pending writes: a request just written is found.
      return enqueue(() => bridge.getRequestRawBody(resolvedDbPath, requestId));
    },

    async getHistoryEntry(entryId: string): Promise<HistoryEntry | null> {
      // Queued behind pending writes, so an entry just appended is found.
      return enqueue(async () => {
        const raw = await bridge.getHistoryEntry(resolvedDbPath, entryId);
        const entry = raw ? (JSON.parse(raw) as StoredHistoryEntry | null) : null;
        return entry?.draft ? (entry as HistoryEntry) : null;
      });
    },

    async seedWorkspace(state: PersistedWorkspaceState): Promise<void> {
      const sanitized = sanitizeWorkspaceStateForPersist(state);
      const payload = JSON.stringify(sanitized);
      await enqueue(() => bridge.seedWorkspace(resolvedDbPath, payload));
    },

    async replaceWorkspace(state: PersistedWorkspaceState): Promise<void> {
      const sanitized = sanitizeWorkspaceStateForPersist(state);
      const payload = JSON.stringify(sanitized);
      await enqueue(() => bridge.replaceWorkspace(resolvedDbPath, payload));
    },

    async upsertCollection(
      collection: Collection,
      sortOrder: number,
    ): Promise<void> {
      const payload = JSON.stringify({
        id: collection.id,
        name: collection.name,
        ...(collection.description
          ? { description: collection.description }
          : {}),
        folders: [],
        requests: [],
        scripts: ensureScripts(collection.scripts),
        ...(collection.auth ? { auth: collection.auth } : {}),
        createdAt: collection.createdAt,
        updatedAt: collection.updatedAt,
      });
      await enqueue(() =>
        bridge.upsertCollection(resolvedDbPath, payload, sortOrder),
      );
    },

    async upsertCollectionTree(
      collection: Collection,
      sortOrder: number,
    ): Promise<void> {
      const payload = JSON.stringify(sanitizeCollectionForPersist(collection));
      await enqueue(() =>
        bridge.upsertCollectionTree(resolvedDbPath, payload, sortOrder),
      );
    },

    async deleteCollection(collectionId: string): Promise<void> {
      await enqueue(() =>
        bridge.deleteCollection(resolvedDbPath, collectionId),
      );
    },

    async upsertFolder(
      collectionId: string,
      parentFolderId: string | null,
      folder: CollectionFolder,
      sortOrder: number,
    ): Promise<void> {
      const payload = JSON.stringify({
        id: folder.id,
        name: folder.name,
        folders: [],
        requests: [],
        scripts: ensureScripts(folder.scripts),
        ...(folder.auth ? { auth: folder.auth } : {}),
      });
      await enqueue(() =>
        bridge.upsertFolder(
          resolvedDbPath,
          collectionId,
          parentFolderId,
          payload,
          sortOrder,
        ),
      );
    },

    async deleteFolder(folderId: string): Promise<void> {
      await enqueue(() => bridge.deleteFolder(resolvedDbPath, folderId));
    },

    async upsertRequest(
      collectionId: string,
      folderId: string | null,
      request: CollectionRequestItem,
      sortOrder: number,
    ): Promise<void> {
      const payload = JSON.stringify({
        id: request.id,
        name: request.name,
        draft: cloneRequestDraft(request.draft, true),
        updatedAt: request.updatedAt,
      });
      await enqueue(() =>
        bridge.upsertRequest(
          resolvedDbPath,
          collectionId,
          folderId,
          payload,
          sortOrder,
        ),
      );
    },

    async deleteRequest(requestId: string): Promise<void> {
      await enqueue(() => bridge.deleteRequest(resolvedDbPath, requestId));
    },

    async upsertEnvironment(
      environment: Environment,
      sortOrder: number,
    ): Promise<void> {
      const payload = JSON.stringify({
        ...environment,
        variables: environment.variables.map((v) => ({ ...v })),
      });
      await enqueue(() =>
        bridge.upsertEnvironment(resolvedDbPath, payload, sortOrder),
      );
    },

    async deleteEnvironment(environmentId: string): Promise<void> {
      await enqueue(() =>
        bridge.deleteEnvironment(resolvedDbPath, environmentId),
      );
    },

    async replaceVariables(
      scopeType: VariableScopeType,
      scopeId: string,
      variables: EnvVariable[],
    ): Promise<void> {
      const payload = JSON.stringify(variables.map((v) => ({ ...v })));
      await enqueue(() =>
        bridge.replaceVariables(resolvedDbPath, scopeType, scopeId, payload),
      );
    },

    async appendHistory(entry: HistoryEntry, limit: number): Promise<void> {
      const payload = JSON.stringify(sanitizeHistoryEntryForPersist(entry));
      await enqueue(() =>
        bridge.appendHistory(resolvedDbPath, payload, limit),
      );
    },

    async deleteHistory(entryId: string): Promise<void> {
      await enqueue(() => bridge.deleteHistory(resolvedDbPath, entryId));
    },

    async clearHistory(): Promise<void> {
      await enqueue(() => bridge.clearHistory(resolvedDbPath));
    },

    async pruneHistory(limit: number): Promise<number> {
      return enqueue(() => bridge.pruneHistory(resolvedDbPath, limit));
    },

    async saveSession(
      tabs: SessionTabUpdate[],
      activeTabId: string | null,
    ): Promise<void> {
      const payload = JSON.stringify(
        tabs.map((t) => (t.draft ? sanitizeSessionTabForPersist({ ...t, draft: t.draft }) : { ...t })),
      );
      await enqueue(() =>
        bridge.saveSession(resolvedDbPath, payload, activeTabId),
      );
    },

    async setSetting<T>(key: string, value: T): Promise<void> {
      const payload = JSON.stringify(value);
      await enqueue(() => bridge.setSetting(resolvedDbPath, key, payload));
    },

    async writeTextFile(
      filename: string,
      content: string,
    ): Promise<string | null> {
      if (!baseDir) return null;
      const safeName = sanitizeExportFilename(filename);
      const exportsDir = `${baseDir}/exports`;
      const outPath = `${exportsDir}/${safeName}`;
      await fs.mkdir(exportsDir, { recursive: true });
      await fs.writeFile(outPath, content);
      return outPath;
    },

    async getDatabaseStatus(): Promise<DatabaseStatus> {
      return enqueue(async () => {
        const raw = await bridge.getStatus(resolvedDbPath);
        return JSON.parse(raw) as DatabaseStatus;
      });
    },

    async checkDatabaseIntegrity(): Promise<DatabaseIntegrityReport> {
      return enqueue(async () => {
        const raw = await bridge.checkIntegrity(resolvedDbPath);
        return JSON.parse(raw) as DatabaseIntegrityReport;
      });
    },

    async backupDatabase(filename?: string): Promise<DatabaseBackupResult> {
      return enqueue(async () => {
        let targetPath: string;
        if (filename && (filename.startsWith("/") || /^[A-Za-z]:[\\/]/.test(filename))) {
          targetPath = filename;
        } else {
          if (!baseDir) {
            throw new Error(
              "Cannot create a disk backup for an in-memory SQLite database without an explicit target path.",
            );
          }
          const safeName = sanitizeExportFilename(
            filename ?? `rustman-backup-${formatTimestampSlug()}.db`,
          );
          targetPath = `${baseDir}/backups/${safeName}`;
        }
        const raw = await bridge.backupDatabase(resolvedDbPath, targetPath);
        return JSON.parse(raw) as DatabaseBackupResult;
      });
    },

    async exportWorkspaceJson(
      filename?: string,
    ): Promise<DatabaseBackupResult> {
      return enqueue(async () => {
        let targetPath: string;
        if (filename && (filename.startsWith("/") || /^[A-Za-z]:[\\/]/.test(filename))) {
          targetPath = filename;
        } else {
          if (!baseDir) {
            throw new Error(
              "Cannot export workspace JSON to disk for an in-memory SQLite database without an explicit target path.",
            );
          }
          const safeName = sanitizeExportFilename(
            filename ?? `rustman-workspace-${formatTimestampSlug()}.json`,
          );
          targetPath = `${baseDir}/exports/${safeName}`;
        }
        const raw = await bridge.exportWorkspaceJson(
          resolvedDbPath,
          targetPath,
        );
        return JSON.parse(raw) as DatabaseBackupResult;
      });
    },

    async vacuumDatabase(): Promise<DatabaseVacuumResult> {
      return enqueue(async () => {
        const raw = await bridge.vacuumDatabase(resolvedDbPath);
        return JSON.parse(raw) as DatabaseVacuumResult;
      });
    },

    async close(): Promise<void> {
      await enqueue(() => bridge.close(resolvedDbPath));
    },
  };
}

// ---------------------------------------------------------------------------
// Legacy StoreAdapter Compatibility Wrapper (for unit tests & Storage fallback)
// ---------------------------------------------------------------------------

function countFolderStats(folders: CollectionFolder[]): {
  folders: number;
  requests: number;
} {
  let folderCount = 0;
  let reqCount = 0;
  for (const f of folders) {
    folderCount += 1;
    reqCount += f.requests.length;
    const nested = countFolderStats(f.folders);
    folderCount += nested.folders;
    reqCount += nested.requests;
  }
  return { folders: folderCount, requests: reqCount };
}

function upsertFolderRecursive(
  folders: CollectionFolder[],
  parentFolderId: string | null,
  folder: CollectionFolder,
): { folders: CollectionFolder[]; done: boolean } {
  if (parentFolderId === null) {
    const idx = folders.findIndex((f) => f.id === folder.id);
    if (idx >= 0) {
      const next = [...folders];
      next[idx] = {
        ...next[idx],
        name: folder.name,
        scripts: ensureScripts(folder.scripts),
        auth: folder.auth ? cloneAuth(folder.auth) : undefined,
      };
      return { folders: next, done: true };
    }
    return {
      folders: [...folders, sanitizeFolderForPersist(folder)],
      done: true,
    };
  }

  let done = false;
  const next = folders.map((f) => {
    if (f.id === parentFolderId) {
      done = true;
      const idx = f.folders.findIndex((c) => c.id === folder.id);
      if (idx >= 0) {
        const sub = [...f.folders];
        sub[idx] = {
          ...sub[idx],
          name: folder.name,
          scripts: ensureScripts(folder.scripts),
          auth: folder.auth ? cloneAuth(folder.auth) : undefined,
        };
        return { ...f, folders: sub };
      }
      return {
        ...f,
        folders: [...f.folders, sanitizeFolderForPersist(folder)],
      };
    }
    const child = upsertFolderRecursive(f.folders, parentFolderId, folder);
    if (child.done) {
      done = true;
      return { ...f, folders: child.folders };
    }
    return f;
  });
  return { folders: done ? next : folders, done };
}

function deleteFolderRecursive(
  folders: CollectionFolder[],
  folderId: string,
): CollectionFolder[] {
  const next: CollectionFolder[] = [];
  for (const f of folders) {
    if (f.id === folderId) continue;
    next.push({
      ...f,
      folders: deleteFolderRecursive(f.folders, folderId),
    });
  }
  return next;
}

function upsertRequestInFolderTree(
  folders: CollectionFolder[],
  folderId: string,
  req: CollectionRequestItem,
): CollectionFolder[] {
  return folders.map((f) => {
    if (f.id === folderId) {
      const idx = f.requests.findIndex((r) => r.id === req.id);
      const nextReqs = [...f.requests];
      if (idx >= 0) {
        nextReqs[idx] = req;
      } else {
        nextReqs.push(req);
      }
      return { ...f, requests: nextReqs };
    }
    return {
      ...f,
      folders: upsertRequestInFolderTree(f.folders, folderId, req),
    };
  });
}

function deleteRequestInFolderTree(
  folders: CollectionFolder[],
  requestId: string,
): CollectionFolder[] {
  return folders.map((f) => ({
    ...f,
    requests: f.requests.filter((r) => r.id !== requestId),
    folders: deleteRequestInFolderTree(f.folders, requestId),
  }));
}

interface LegacySettingsBlob {
  sidebarSection?: SidebarSection;
  sidebarExpandedIds?: string[];
  responseWordWrap?: boolean;
  historyLimit?: number;
}

interface LegacySessionBlob {
  tabs: PersistedSessionTab[];
  activeTabId: string | null;
}

/** The legacy repository's state: its history entries always hold their requests. */
type LegacyWorkspaceState = Omit<PersistedWorkspaceState, "history"> & { history: HistoryEntry[] };

/**
 * Wraps a legacy `StoreAdapter` (such as `createMemoryStoreAdapter` or NSH
 * `Storage` KV) behind the incremental `WorkspaceRepository` contract so
 * headless unit tests and non-SQLite environments remain 100% functional.
 */
export function createLegacyAdapterWorkspaceRepository(
  adapter: StoreAdapter,
): WorkspaceRepository {
  let state: LegacyWorkspaceState = {
    initialized: false,
    collections: [],
    history: [],
    environments: [],
    activeEnvId: null,
    globals: [],
    tabs: [],
    activeTabId: null,
    sidebarSection: "collections",
    sidebarExpandedIds: [],
    responseWordWrap: true,
    historyLimit: DEFAULT_HISTORY_LIMIT,
  };

  /** `next` as the state, its history entries keeping the requests stored for them. */
  function legacyStateFrom(next: PersistedWorkspaceState): LegacyWorkspaceState {
    // Both lists hold sanitized entries already.
    const sanitized = sanitizeWorkspaceStateForPersist({ ...next, initialized: true });
    return { ...sanitized, history: withStoredHistoryDrafts(sanitized.history, state.history) };
  }

  async function flushSnapshot(): Promise<void> {
    const snap: PersistedWorkspaceSnapshot = {
      version: 2,
      collections: state.collections.map(sanitizeCollectionForPersist),
      history: state.history
        .slice(0, state.historyLimit)
        .map((h) => sanitizeHistoryEntryForPersist(h)),
      environments: state.environments.map((e) => ({
        ...e,
        variables: e.variables.map((v) => ({ ...v })),
      })),
      activeEnvId: state.activeEnvId,
      globals: state.globals.map((v) => ({ ...v })),
    };
    await adapter.writeJson(LEGACY_WORKSPACE_KEY, snap);
  }

  async function flushSettings(): Promise<void> {
    const blob: LegacySettingsBlob = {
      sidebarSection: state.sidebarSection,
      sidebarExpandedIds: [...(state.sidebarExpandedIds ?? [])],
      responseWordWrap: state.responseWordWrap,
      historyLimit: state.historyLimit,
    };
    await adapter.writeJson(LEGACY_SETTINGS_KEY, blob);
  }

  return {
    backendName(): DatabaseBackendKind {
      return adapter.backendName();
    },

    dbPath(): string | null {
      return null;
    },

    async loadWorkspace(): Promise<PersistedWorkspaceState | null> {
      const snap =
        await adapter.readJson<Partial<PersistedWorkspaceSnapshot>>(
          LEGACY_WORKSPACE_KEY,
        );
      const session =
        await adapter.readJson<LegacySessionBlob>(LEGACY_SESSION_KEY);
      const settings =
        await adapter.readJson<LegacySettingsBlob>(LEGACY_SETTINGS_KEY);

      let loadedSnap: PersistedWorkspaceSnapshot | null = null;
      if (snap && typeof snap === "object") {
        const hasKnownField =
          Array.isArray(snap.collections) ||
          Array.isArray(snap.history) ||
          Array.isArray(snap.environments) ||
          Array.isArray(snap.globals) ||
          snap.activeEnvId !== undefined;
        if (hasKnownField) {
          loadedSnap = {
            version: typeof snap.version === "number" ? snap.version : 2,
            collections: Array.isArray(snap.collections)
              ? snap.collections
              : [],
            history: Array.isArray(snap.history) ? snap.history : [],
            environments: Array.isArray(snap.environments)
              ? snap.environments
              : [],
            activeEnvId:
              typeof snap.activeEnvId === "string" ? snap.activeEnvId : null,
            globals: Array.isArray(snap.globals) ? snap.globals : [],
          };
        }
      }

      if (!loadedSnap) {
        const [cols, hist, envs] = await Promise.all([
          adapter.readJson<Collection[]>("collections"),
          adapter.readJson<HistoryEntry[]>("history"),
          adapter.readJson<Environment[]>("environments"),
        ]);
        if (Array.isArray(cols) || Array.isArray(hist) || Array.isArray(envs)) {
          loadedSnap = {
            version: 2,
            collections: Array.isArray(cols) ? cols : [],
            history: Array.isArray(hist) ? hist : [],
            environments: Array.isArray(envs) ? envs : [],
            activeEnvId:
              Array.isArray(envs) && envs.length > 0 ? envs[0].id : null,
            globals: [],
          };
        }
      }

      if (!loadedSnap) {
        return null;
      }

      state = {
        initialized: true,
        collections: loadedSnap.collections,
        history: loadedSnap.history,
        environments: loadedSnap.environments,
        activeEnvId: loadedSnap.activeEnvId,
        globals: loadedSnap.globals ?? [],
        tabs: Array.isArray(session?.tabs) ? session.tabs : [],
        activeTabId:
          typeof session?.activeTabId === "string" ? session.activeTabId : null,
        sidebarSection: settings?.sidebarSection ?? "collections",
        sidebarExpandedIds: Array.isArray(settings?.sidebarExpandedIds)
          ? settings.sidebarExpandedIds.filter(
              (id): id is string => typeof id === "string" && id.length > 0,
            )
          : [],
        responseWordWrap:
          typeof settings?.responseWordWrap === "boolean"
            ? settings.responseWordWrap
            : true,
        historyLimit:
          typeof settings?.historyLimit === "number"
            ? settings.historyLimit
            : DEFAULT_HISTORY_LIMIT,
      };

      return {
        ...state,
        historyLimit:
          typeof settings?.historyLimit === "number"
            ? settings.historyLimit
            : 0,
      };
    },

    async seedWorkspace(next: PersistedWorkspaceState): Promise<void> {
      if (state.initialized) return;
      state = legacyStateFrom(next);
      // Do not write seed immediately into legacy memory adapters until first user mutation,
      // preserving original WorkspaceStore first-launch behavior for existing tests.
    },

    async replaceWorkspace(next: PersistedWorkspaceState): Promise<void> {
      state = legacyStateFrom(next);
      await flushSnapshot();
      await flushSettings();
    },

    async upsertCollection(
      collection: Collection,
      _sortOrder: number,
    ): Promise<void> {
      state.initialized = true;
      const idx = state.collections.findIndex((c) => c.id === collection.id);
      if (idx >= 0) {
        const existing = state.collections[idx];
        state.collections[idx] = {
          ...existing,
          name: collection.name,
          description: collection.description,
          scripts: ensureScripts(collection.scripts),
          auth: collection.auth ? cloneAuth(collection.auth) : undefined,
          updatedAt: collection.updatedAt,
        };
      } else {
        state.collections.push(sanitizeCollectionForPersist(collection));
      }
      await flushSnapshot();
    },

    async upsertCollectionTree(
      collection: Collection,
      _sortOrder: number,
    ): Promise<void> {
      state.initialized = true;
      const clean = sanitizeCollectionForPersist(collection);
      const idx = state.collections.findIndex((c) => c.id === clean.id);
      if (idx >= 0) {
        state.collections[idx] = clean;
      } else {
        state.collections.push(clean);
      }
      await flushSnapshot();
    },

    async deleteCollection(collectionId: string): Promise<void> {
      state.initialized = true;
      state.collections = state.collections.filter(
        (c) => c.id !== collectionId,
      );
      await flushSnapshot();
    },

    async upsertFolder(
      collectionId: string,
      parentFolderId: string | null,
      folder: CollectionFolder,
      _sortOrder: number,
    ): Promise<void> {
      state.initialized = true;
      state.collections = state.collections.map((c) => {
        if (c.id !== collectionId) return c;
        const res = upsertFolderRecursive(c.folders, parentFolderId, folder);
        return { ...c, folders: res.folders, updatedAt: Date.now() };
      });
      await flushSnapshot();
    },

    async deleteFolder(folderId: string): Promise<void> {
      state.initialized = true;
      state.collections = state.collections.map((c) => ({
        ...c,
        folders: deleteFolderRecursive(c.folders, folderId),
      }));
      await flushSnapshot();
    },

    async upsertRequest(
      collectionId: string,
      folderId: string | null,
      request: CollectionRequestItem,
      _sortOrder: number,
    ): Promise<void> {
      state.initialized = true;
      const cleanReq: CollectionRequestItem = {
        id: request.id,
        name: request.name,
        draft: cloneRequestDraft(request.draft, true),
        updatedAt: request.updatedAt,
      };
      state.collections = state.collections.map((c) => {
        if (c.id !== collectionId) return c;
        if (folderId === null) {
          const idx = c.requests.findIndex((r) => r.id === cleanReq.id);
          const nextReqs = [...c.requests];
          if (idx >= 0) nextReqs[idx] = cleanReq;
          else nextReqs.push(cleanReq);
          return { ...c, requests: nextReqs, updatedAt: Date.now() };
        }
        return {
          ...c,
          folders: upsertRequestInFolderTree(c.folders, folderId, cleanReq),
          updatedAt: Date.now(),
        };
      });
      await flushSnapshot();
    },

    async deleteRequest(requestId: string): Promise<void> {
      state.initialized = true;
      state.collections = state.collections.map((c) => ({
        ...c,
        requests: c.requests.filter((r) => r.id !== requestId),
        folders: deleteRequestInFolderTree(c.folders, requestId),
      }));
      await flushSnapshot();
    },

    async upsertEnvironment(
      environment: Environment,
      _sortOrder: number,
    ): Promise<void> {
      state.initialized = true;
      const cleanEnv: Environment = {
        ...environment,
        variables: environment.variables.map((v) => ({ ...v })),
      };
      const idx = state.environments.findIndex((e) => e.id === cleanEnv.id);
      if (idx >= 0) {
        state.environments[idx] = cleanEnv;
      } else {
        state.environments.push(cleanEnv);
      }
      await flushSnapshot();
    },

    async deleteEnvironment(environmentId: string): Promise<void> {
      state.initialized = true;
      state.environments = state.environments.filter(
        (e) => e.id !== environmentId,
      );
      if (state.activeEnvId === environmentId) {
        state.activeEnvId = null;
      }
      await flushSnapshot();
    },

    async replaceVariables(
      scopeType: VariableScopeType,
      scopeId: string,
      variables: EnvVariable[],
    ): Promise<void> {
      state.initialized = true;
      const cloned = variables.map((v) => ({ ...v }));
      if (scopeType === "global") {
        state.globals = cloned;
      } else if (scopeType === "environment") {
        state.environments = state.environments.map((e) =>
          e.id === scopeId ? { ...e, variables: cloned } : e,
        );
      } else if (scopeType === "collection") {
        state.collections = state.collections.map((c) =>
          c.id === scopeId ? { ...c, variables: cloned } : c,
        );
      }
      await flushSnapshot();
    },

    async appendHistory(entry: HistoryEntry, limit: number): Promise<void> {
      state.initialized = true;
      const clean = sanitizeHistoryEntryForPersist(entry);
      state.history = [clean, ...state.history.filter((h) => h.id !== clean.id)]
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, limit);
      await flushSnapshot();
    },

    async getHistoryEntry(entryId: string): Promise<HistoryEntry | null> {
      const entry = state.history.find((h) => h.id === entryId);
      return entry ? sanitizeHistoryEntryForPersist(entry) : null;
    },

    async deleteHistory(entryId: string): Promise<void> {
      state.initialized = true;
      state.history = state.history.filter((h) => h.id !== entryId);
      await flushSnapshot();
    },

    async clearHistory(): Promise<void> {
      state.initialized = true;
      state.history = [];
      await flushSnapshot();
    },

    async pruneHistory(limit: number): Promise<number> {
      const before = state.history.length;
      state.history = state.history.slice(0, limit);
      const removed = Math.max(0, before - state.history.length);
      if (removed > 0) {
        await flushSnapshot();
      }
      return removed;
    },

    async saveSession(
      tabs: SessionTabUpdate[],
      activeTabId: string | null,
    ): Promise<void> {
      // A tab sent without a draft keeps the one stored for it.
      const stored = new Map(state.tabs.map((t) => [t.id, t.draft] as const));
      state.tabs = tabs.map((t) => {
        const draft = t.draft ?? stored.get(t.id);
        if (!draft) throw new Error(`Session tab ${t.id} was sent without a draft but none is stored.`);
        return sanitizeSessionTabForPersist({ ...t, draft });
      });
      state.activeTabId = activeTabId;
      await adapter.writeJson(LEGACY_SESSION_KEY, {
        tabs: state.tabs,
        activeTabId: state.activeTabId,
      } satisfies LegacySessionBlob);
    },

    async setSetting<T>(key: string, value: T): Promise<void> {
      if (key === "workspace.activeEnvId") {
        state.activeEnvId = typeof value === "string" ? value : null;
        await flushSnapshot();
        return;
      }
      if (key === "workspace.sidebarSection") {
        state.sidebarSection = value as SidebarSection;
        await flushSettings();
        return;
      }
      if (key === "workspace.sidebarExpandedIds") {
        state.sidebarExpandedIds = Array.isArray(value)
          ? Array.from(
              new Set(
                value.filter(
                  (id): id is string => typeof id === "string" && id.length > 0,
                ),
              ),
            )
          : [];
        await flushSettings();
        return;
      }
      if (key === "workspace.responseWordWrap") {
        state.responseWordWrap = Boolean(value);
        await flushSettings();
        return;
      }
      if (key === "workspace.historyLimit") {
        state.historyLimit = Number(value) || DEFAULT_HISTORY_LIMIT;
        await flushSettings();
      }
    },

    async writeTextFile(
      filename: string,
      content: string,
    ): Promise<string | null> {
      return adapter.writeTextFile(filename, content);
    },

    async getDatabaseStatus(): Promise<DatabaseStatus> {
      let folderCount = 0;
      let requestCount = 0;
      let varCount = state.globals.length;
      for (const col of state.collections) {
        requestCount += col.requests.length;
        varCount += col.variables?.length ?? 0;
        const stats = countFolderStats(col.folders);
        folderCount += stats.folders;
        requestCount += stats.requests;
      }
      for (const env of state.environments) {
        varCount += env.variables.length;
      }
      const serialized = JSON.stringify(state);
      return {
        dbPath: null,
        backend: adapter.backendName(),
        schemaVersion: 5,
        journalMode: "N/A",
        dbSizeBytes: serialized.length,
        walSizeBytes: 0,
        pageCount: 0,
        pageSize: 0,
        freelistCount: 0,
        historyLimit: state.historyLimit,
        counts: {
          collections: state.collections.length,
          folders: folderCount,
          requests: requestCount,
          environments: state.environments.length,
          variables: varCount,
          history: state.history.length,
          sessionTabs: state.tabs.length,
        },
      };
    },

    async checkDatabaseIntegrity(): Promise<DatabaseIntegrityReport> {
      return {
        ok: true,
        messages: ["ok (non-SQLite fallback backend)"],
        foreignKeyViolations: 0,
        checkedAt: Date.now(),
      };
    },

    async backupDatabase(filename?: string): Promise<DatabaseBackupResult> {
      const content = JSON.stringify(state, null, 2);
      const outPath = await adapter.writeTextFile(
        filename ?? `rustman-backup-${formatTimestampSlug()}.json`,
        content,
      );
      return {
        path: outPath,
        sizeBytes: content.length,
        createdAt: Date.now(),
      };
    },

    async exportWorkspaceJson(
      filename?: string,
    ): Promise<DatabaseBackupResult> {
      const content = JSON.stringify(state, null, 2);
      const outPath = await adapter.writeTextFile(
        filename ?? `rustman-workspace-${formatTimestampSlug()}.json`,
        content,
      );
      return {
        path: outPath,
        sizeBytes: content.length,
        createdAt: Date.now(),
      };
    },

    async vacuumDatabase(): Promise<DatabaseVacuumResult> {
      const size = JSON.stringify(state).length;
      return {
        beforeBytes: size,
        afterBytes: size,
        reclaimedBytes: 0,
        completedAt: Date.now(),
      };
    },
  };
}

export function isWorkspaceRepository(
  value: WorkspaceRepository | StoreAdapter,
): value is WorkspaceRepository {
  return typeof (value as Partial<WorkspaceRepository>).loadWorkspace === "function";
}

/**
 * Selects the default persistence repository for the runtime:
 * - Native SQLite (`${dataDir}/rustman.db`) when `process.dataDir` and the
 *   embedded `rustman/native` module are available.
 * - Falls back to `StoreAdapter` (NSH `Storage` KV) in headless test runs
 *   where `process.dataDir` is unavailable.
 */
export function createDefaultWorkspaceRepository(): WorkspaceRepository {
  const dataDir = detectProcessDataDir();
  if (dataDir && isNativeSqliteAvailable()) {
    return createSqliteWorkspaceRepository({ dataDir });
  }
  return createLegacyAdapterWorkspaceRepository(createStoreAdapter());
}
