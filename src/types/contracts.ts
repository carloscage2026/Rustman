/**
 * Shared module interfaces and WorkspaceContext contract.
 * Frozen Phase-1 contract: UI components consume `useWorkspace()` and never
 * import storage internals directly.
 */

import { context } from "nsh";
import type { VariableMutationsBundle } from "../engine/scriptRunner";
import type { MigrationExecutionResult } from "./migration";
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
  ImportModalMode,
  KeyValueRow,
  MainView,
  PersistedSessionTab,
  PersistedWorkspaceState,
  SessionTabUpdate,
  PromptModalData,
  RequestDraft,
  RequestSubTab,
  RequestTab,
  ResponseSubTab,
  ScopeInspectorTarget,
  ScriptConfig,
  SidebarSection,
  ToastMessage,
  WebSocketConfig,
} from "./models";

export interface StoreAdapter {
  readJson<T>(key: string): Promise<T | null>;
  writeJson<T>(key: string, data: T): Promise<void>;
  remove(key: string): Promise<void>;
  writeTextFile(filename: string, content: string): Promise<string | null>;
  backendName(): DatabaseBackendKind;
}

export type VariableScopeType = "global" | "environment" | "collection";

export interface WorkspaceRepository {
  backendName(): DatabaseBackendKind;
  dbPath(): string | null;
  loadWorkspace(): Promise<PersistedWorkspaceState | null>;
  seedWorkspace(state: PersistedWorkspaceState): Promise<void>;
  replaceWorkspace(state: PersistedWorkspaceState): Promise<void>;

  upsertCollection(collection: Collection, sortOrder: number): Promise<void>;
  upsertCollectionTree(collection: Collection, sortOrder: number): Promise<void>;
  deleteCollection(collectionId: string): Promise<void>;
  upsertFolder(
    collectionId: string,
    parentFolderId: string | null,
    folder: CollectionFolder,
    sortOrder: number,
  ): Promise<void>;
  deleteFolder(folderId: string): Promise<void>;
  upsertRequest(
    collectionId: string,
    folderId: string | null,
    request: CollectionRequestItem,
    sortOrder: number,
  ): Promise<void>;
  deleteRequest(requestId: string): Promise<void>;

  upsertEnvironment(environment: Environment, sortOrder: number): Promise<void>;
  deleteEnvironment(environmentId: string): Promise<void>;
  replaceVariables(
    scopeType: VariableScopeType,
    scopeId: string,
    variables: EnvVariable[],
  ): Promise<void>;

  appendHistory(entry: HistoryEntry, limit: number): Promise<void>;
  /**
   * The raw body stored for request `requestId`, which the workspace load
   * left out of its draft (`BodyConfig.rawOmitted`); `null` when it is gone.
   * A repository without it keeps every body in memory, so its requests
   * never leave one out.
   */
  getRequestRawBody?(requestId: string): Promise<string | null>;
  /** The entry with its request, `null` when there is none with this id. */
  getHistoryEntry(entryId: string): Promise<HistoryEntry | null>;
  deleteHistory(entryId: string): Promise<void>;
  clearHistory(): Promise<void>;
  pruneHistory(limit: number): Promise<number>;

  /** Writes the open tabs; a tab sent without a draft keeps the one stored for it. */
  saveSession(
    tabs: SessionTabUpdate[],
    activeTabId: string | null,
  ): Promise<void>;
  setSetting<T>(key: string, value: T): Promise<void>;
  writeTextFile(filename: string, content: string): Promise<string | null>;

  getDatabaseStatus(): Promise<DatabaseStatus>;
  checkDatabaseIntegrity(): Promise<DatabaseIntegrityReport>;
  backupDatabase(filename?: string): Promise<DatabaseBackupResult>;
  exportWorkspaceJson(filename?: string): Promise<DatabaseBackupResult>;
  vacuumDatabase(): Promise<DatabaseVacuumResult>;
  close?(): Promise<void>;
}

export interface WorkspaceStore {
  // Reactive state accessors
  ready(): boolean;
  storageBackend(): DatabaseBackendKind;
  historyLimit(): number;
  collections(): Collection[];
  /** The history list, without the requests (`openHistoryEntry` reads one). */
  history(): HistorySummary[];
  environments(): Environment[];
  activeEnvId(): string | null;
  activeEnvironment(): Environment | null;
  activeVariables(): Record<string, string>;
  resolvedVariablesForActiveTab(): Record<string, string>;
  globals(): EnvVariable[];
  /** The main area's view; `scopeInspector()` is its target while it shows a scope. */
  mainView(): MainView;
  scopeInspector(): ScopeInspectorTarget | null;
  consoleOpen(): boolean;
  consoleEntries(): ConsoleEntry[];
  consoleUnreadErrors(): number;
  tabs(): RequestTab[];
  activeTabId(): string;
  activeTab(): RequestTab;
  sidebarSection(): SidebarSection;
  sidebarCollapsed(): boolean;
  sidebarWidth(): number;
  sidebarExpandedIds(): string[];
  sidebarSearch(): string;
  responseWordWrap(): boolean;
  importModalOpen(): boolean;
  importModalMode(): ImportModalMode;
  migrationWizardOpen(): boolean;
  databaseModalOpen(): boolean;
  saveModalOpen(): boolean;
  exportModalData(): ExportModalData | null;
  promptModalData(): PromptModalData | null;
  toast(): ToastMessage | null;

  // Tab actions
  newTab(draft?: Partial<RequestDraft>): string;
  newWebSocketTab(draft?: Partial<RequestDraft>): string;
  selectTab(tabId: string): void;
  closeTab(tabId: string): void;
  closeOtherTabs(tabId: string): void;
  duplicateTab(tabId: string): string;
  updateActiveDraft(updater: (draft: RequestDraft) => RequestDraft): void;
  updateActiveWebSocketConfig(patch: Partial<WebSocketConfig>): void;
  setActiveUrl(url: string): void;
  setActiveParams(params: KeyValueRow[]): void;
  setActiveRequestSubTab(tab: RequestSubTab): void;
  setActiveResponseSubTab(tab: ResponseSubTab): void;
  toggleResponseWordWrap(): void;

  // HTTP Execution
  sendActiveRequest(): Promise<void>;
  cancelActiveRequest(): void;
  /**
   * Applies scripts' variable writes to the globals, a collection and an
   * environment, and persists them. Writes to a scope without a target are
   * dropped.
   */
  commitVariableMutations(
    mutations: VariableMutationsBundle,
    target: { collectionId: string | null; environmentId: string | null },
  ): void;

  // WebSocket Execution
  connectActiveWebSocket(): Promise<void>;
  disconnectActiveWebSocket(): Promise<void>;
  sendActiveWebSocketMessage(): Promise<void>;
  clearActiveWebSocketMessages(): void;

  // Collection CRUD & Import/Export
  createCollection(name: string): Collection;
  renameCollection(collectionId: string, name: string): void;
  deleteCollection(collectionId: string): void;
  createFolder(
    collectionId: string,
    parentFolderId: string | null,
    name: string,
  ): CollectionFolder | null;
  renameFolder(collectionId: string, folderId: string, name: string): void;
  deleteFolder(collectionId: string, folderId: string): void;
  addRequestToCollection(
    collectionId: string,
    folderId: string | null,
    draft?: RequestDraft,
  ): CollectionRequestItem | null;
  addWebSocketToCollection(
    collectionId: string,
    folderId: string | null,
    draft?: RequestDraft,
  ): CollectionRequestItem | null;
  saveActiveTabToCollection(
    collectionId: string,
    folderId: string | null,
    name: string,
  ): void;
  saveActiveTab(): void;
  renameCollectionRequest(
    collectionId: string,
    requestId: string,
    name: string,
  ): void;
  deleteCollectionRequest(collectionId: string, requestId: string): void;
  duplicateCollectionRequest(collectionId: string, requestId: string): void;
  /**
   * `draft` with the raw body the workspace load left out of it
   * (`BodyConfig.rawOmitted`), read from storage; `draft` itself when it has
   * its body. Rejects when the body cannot be read.
   */
  completeDraft(draft: RequestDraft): Promise<RequestDraft>;
  /** Opens the saved request in a tab (the one it has, else a new one, with its full body). */
  openCollectionRequest(
    collectionId: string,
    folderId: string | null,
    item: CollectionRequestItem,
  ): Promise<void>;
  importPostmanJson(
    jsonText: string,
  ):
    | { ok: true; collection: Collection; requestCount: number }
    | { ok: false; error: string };
  exportCollectionAsPostman(collectionId: string): Promise<string | null>;
  importCurlToNewTab(
    curlCommand: string,
  ): { ok: true; tabId: string } | { ok: false; error: string };
  exportActiveRequestAsCurl(): string;

  // History actions
  /** Opens the entry's request in a new tab; false when storage no longer has it. */
  openHistoryEntry(entry: HistorySummary): Promise<boolean>;
  deleteHistoryEntry(entryId: string): void;
  clearHistory(): void;
  setHistoryLimit(limit: number): Promise<number>;

  // Environment & Global actions
  setActiveEnvId(envId: string | null): void;
  createEnvironment(name: string): Environment;
  renameEnvironment(envId: string, name: string): void;
  deleteEnvironment(envId: string): void;
  setEnvironmentVariables(envId: string, variables: EnvVariable[]): void;
  setGlobalVariables(variables: EnvVariable[]): void;

  // Collection / Folder Scripts, Variables & Scope Inspector
  updateCollectionScripts(collectionId: string, scripts: ScriptConfig): void;
  /** Auth that requests and folders set to `inherit` use. */
  updateCollectionAuth(collectionId: string, auth: AuthConfig): void;
  updateFolderAuth(collectionId: string, folderId: string, auth: AuthConfig): void;
  setCollectionVariables(collectionId: string, variables: EnvVariable[]): void;
  updateFolderScripts(
    collectionId: string,
    folderId: string,
    scripts: ScriptConfig,
  ): void;
  openScopeInspector(target: ScopeInspectorTarget): void;
  closeScopeInspector(): void;
  openMainView(view: MainView): void;
  /** Shows the active request again. */
  showRequestView(): void;

  // Console Drawer actions
  toggleConsole(): void;
  setConsoleOpen(open: boolean): void;
  appendConsoleEntry(entry: ConsoleEntry): void;
  clearConsole(): void;

  // Sidebar / Modal / Toast actions
  setSidebarSection(section: SidebarSection): void;
  toggleSidebarCollapsed(): void;
  setSidebarCollapsed(collapsed: boolean): void;
  setSidebarWidth(width: number): void;
  toggleSidebarNodeExpanded(nodeId: string): void;
  setSidebarNodeExpanded(nodeId: string, expanded: boolean): void;
  setSidebarSearch(query: string): void;
  openImportModal(mode?: ImportModalMode): void;
  closeImportModal(): void;
  openMigrationWizard(): void;
  closeMigrationWizard(): void;
  applyMigrationResult(result: MigrationExecutionResult): void;
  openDatabaseModal(): void;
  closeDatabaseModal(): void;
  getDatabaseStatus(): Promise<DatabaseStatus>;
  checkDatabaseIntegrity(): Promise<DatabaseIntegrityReport>;
  backupDatabase(): Promise<DatabaseBackupResult>;
  exportWorkspaceDatabaseJson(): Promise<DatabaseBackupResult>;
  vacuumDatabase(): Promise<DatabaseVacuumResult>;
  flushPersistence(): Promise<void>;
  openSaveModal(): void;
  closeSaveModal(): void;
  openExportModal(data: ExportModalData): void;
  closeExportModal(): void;
  openPromptModal(data: PromptModalData): void;
  closePromptModal(): void;
  showToast(text: string, kind?: "info" | "success" | "error"): void;
  dismissToast(): void;
  saveToDataFile(filename: string, content: string): Promise<string | null>;
}

export const WorkspaceContext = context<WorkspaceStore | null>(null);

export function useWorkspace(): WorkspaceStore {
  const store = WorkspaceContext();
  if (!store) {
    throw new Error("useWorkspace() must be called inside WorkspaceContext.Provider");
  }
  return store;
}
