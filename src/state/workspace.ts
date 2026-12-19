import { batch, computed, signal } from "nsh";
import {
  applyQueryParamsToUrl,
  buildVariableMap,
  executeHttpRequest,
  generateCurlCommand,
  parseCurlCommand,
  parseQueryParamsFromUrl,
} from "../engine";
import { createStoreAdapter } from "../storage/adapter";
import {
  exportPostmanCollectionV21,
  importPostmanCollectionV21,
} from "../storage/postman";
import { createSeedCollections, createSeedEnvironments } from "../storage/seed";
import type { StoreAdapter, WorkspaceStore } from "../types/contracts";
import type {
  Collection,
  CollectionFolder,
  CollectionRequestItem,
  EnvVariable,
  Environment,
  ExportModalData,
  HistoryEntry,
  ImportModalMode,
  KeyValueRow,
  PromptModalData,
  RequestDraft,
  RequestSubTab,
  RequestTab,
  ResponseSubTab,
  SidebarSection,
  ToastMessage,
} from "../types/models";
import {
  cloneRequestDraft,
  createBlankRequestDraft,
  createId,
  createRequestTab,
} from "../types/models";

/**
 * Creates the reactive WorkspaceStore.
 * Stub baseline — full persistence, folder tree CRUD, history capping, and
 * edge-case handling owned by `storage-builder`.
 */
export function createWorkspaceStore(
  adapter: StoreAdapter = createStoreAdapter(),
): WorkspaceStore {
  const seedCols = createSeedCollections();
  const seedEnvs = createSeedEnvironments();
  const firstTab = createRequestTab(
    seedCols[0]?.requests[0]?.draft ?? {
      name: "New Request",
      method: "GET",
      url: "https://jsonplaceholder.typicode.com/posts/1",
    },
    seedCols[0]?.requests[0]
      ? {
          collectionId: seedCols[0].id,
          folderId: null,
          savedRequestId: seedCols[0].requests[0].id,
        }
      : undefined,
  );

  const ready = signal(true);
  const collections = signal<Collection[]>(seedCols);
  const history = signal<HistoryEntry[]>([]);
  const environments = signal<Environment[]>(seedEnvs);
  const activeEnvId = signal<string | null>(seedEnvs[0]?.id ?? null);
  const tabs = signal<RequestTab[]>([firstTab]);
  const activeTabId = signal<string>(firstTab.id);

  const sidebarSection = signal<SidebarSection>("collections");
  const sidebarSearch = signal("");
  const responseWordWrap = signal(true);
  const importModalOpen = signal(false);
  const importModalMode = signal<ImportModalMode>("curl");
  const saveModalOpen = signal(false);
  const exportModalData = signal<ExportModalData | null>(null);
  const promptModalData = signal<PromptModalData | null>(null);
  const toast = signal<ToastMessage | null>(null);

  const controllers = new Map<string, AbortController>();
  let toastTimer: number | undefined;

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

  function showToast(text: string, kind: "info" | "success" | "error" = "info"): void {
    if (toastTimer !== undefined) clearTimeout(toastTimer);
    toast.set({ id: createId("toast"), text, kind });
    toastTimer = setTimeout(() => {
      toast.set(null);
      toastTimer = undefined;
    }, 3200);
  }

  function updateTabById(tabId: string, fn: (tab: RequestTab) => RequestTab): void {
    tabs.update((list) => list.map((t) => (t.id === tabId ? fn(t) : t)));
  }

  function updateActiveDraft(updater: (draft: RequestDraft) => RequestDraft): void {
    const id = activeTab().id;
    updateTabById(id, (tab) => ({
      ...tab,
      dirty: true,
      draft: updater(tab.draft),
    }));
  }

  const store: WorkspaceStore = {
    ready,
    collections,
    history,
    environments,
    activeEnvId,
    activeEnvironment,
    activeVariables,
    tabs,
    activeTabId,
    activeTab,
    sidebarSection,
    sidebarSearch,
    responseWordWrap,
    importModalOpen,
    importModalMode,
    saveModalOpen,
    exportModalData,
    promptModalData,
    toast,

    newTab(draft?: Partial<RequestDraft>): string {
      const t = createRequestTab(draft);
      batch(() => {
        tabs.update((list) => [...list, t]);
        activeTabId.set(t.id);
      });
      return t.id;
    },

    selectTab(tabId: string): void {
      if (tabs().some((t) => t.id === tabId)) {
        activeTabId.set(tabId);
      }
    },

    closeTab(tabId: string): void {
      const ctrl = controllers.get(tabId);
      if (ctrl) {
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
        source ? { ...cloneRequestDraft(source.draft), name: `${source.draft.name} Copy` } : undefined,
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

    async sendActiveRequest(): Promise<void> {
      const tab = activeTab();
      const tabId = tab.id;
      const existingCtrl = controllers.get(tabId);
      if (existingCtrl) existingCtrl.abort();

      const ctrl = new AbortController();
      controllers.set(tabId, ctrl);
      const draftSnapshot = cloneRequestDraft(tab.draft);
      const vars = activeVariables();

      updateTabById(tabId, (t) => ({
        ...t,
        loading: true,
        loadingStartedAt: Date.now(),
        error: null,
      }));

      const result = await executeHttpRequest(draftSnapshot, {
        variables: vars,
        signal: ctrl.signal,
      });

      if (controllers.get(tabId) === ctrl) {
        controllers.delete(tabId);
      }

      batch(() => {
        if (result.ok) {
          updateTabById(tabId, (t) => ({
            ...t,
            loading: false,
            loadingStartedAt: null,
            response: result.response,
            error: null,
          }));
          history.update((prev) => [
            {
              id: createId("hist"),
              timestamp: Date.now(),
              method: draftSnapshot.method,
              url: draftSnapshot.url,
              resolvedUrl: result.resolvedUrl,
              status: result.response.status,
              statusText: result.response.statusText,
              elapsedMs: result.response.elapsedMs,
              sizeBytes: result.response.sizeBytes,
              errorMessage: null,
              draft: cloneRequestDraft(draftSnapshot, true),
            },
            ...prev.slice(0, 199),
          ]);
        } else {
          updateTabById(tabId, (t) => ({
            ...t,
            loading: false,
            loadingStartedAt: null,
            error: result.error,
          }));
        }
      });
    },

    cancelActiveRequest(): void {
      const tabId = activeTab().id;
      const ctrl = controllers.get(tabId);
      if (ctrl) {
        ctrl.abort();
        controllers.delete(tabId);
      }
    },

    createCollection(name: string): Collection {
      const now = Date.now();
      const col: Collection = {
        id: createId("col"),
        name: name.trim() || "New Collection",
        folders: [],
        requests: [],
        createdAt: now,
        updatedAt: now,
      };
      collections.update((list) => [...list, col]);
      return col;
    },

    renameCollection(collectionId: string, name: string): void {
      collections.update((list) =>
        list.map((c) =>
          c.id === collectionId
            ? { ...c, name: name.trim() || c.name, updatedAt: Date.now() }
            : c,
        ),
      );
    },

    deleteCollection(collectionId: string): void {
      collections.update((list) => list.filter((c) => c.id !== collectionId));
    },

    createFolder(
      collectionId: string,
      _parentFolderId: string | null,
      name: string,
    ): CollectionFolder | null {
      const folder: CollectionFolder = {
        id: createId("fld"),
        name: name.trim() || "New Folder",
        folders: [],
        requests: [],
      };
      collections.update((list) =>
        list.map((c) =>
          c.id === collectionId
            ? { ...c, folders: [...c.folders, folder], updatedAt: Date.now() }
            : c,
        ),
      );
      return folder;
    },

    renameFolder(_collectionId: string, _folderId: string, _name: string): void {},
    deleteFolder(_collectionId: string, _folderId: string): void {},

    addRequestToCollection(
      collectionId: string,
      _folderId: string | null,
      draft?: RequestDraft,
    ): CollectionRequestItem | null {
      const d = draft ? cloneRequestDraft(draft, true) : createBlankRequestDraft();
      const item: CollectionRequestItem = {
        id: createId("req"),
        name: d.name,
        draft: d,
        updatedAt: Date.now(),
      };
      collections.update((list) =>
        list.map((c) =>
          c.id === collectionId
            ? { ...c, requests: [...c.requests, item], updatedAt: Date.now() }
            : c,
        ),
      );
      return item;
    },

    saveActiveTabToCollection(
      collectionId: string,
      folderId: string | null,
      name: string,
    ): void {
      const tab = activeTab();
      const savedDraft = { ...cloneRequestDraft(tab.draft, true), name: name.trim() || tab.draft.name };
      const item = store.addRequestToCollection(collectionId, folderId, savedDraft);
      if (item) {
        updateTabById(tab.id, (t) => ({
          ...t,
          collectionId,
          folderId,
          savedRequestId: item.id,
          dirty: false,
          draft: { ...t.draft, name: item.name },
        }));
        showToast(`Saved "${item.name}"`, "success");
      }
    },

    saveActiveTab(): void {
      const tab = activeTab();
      if (!tab.collectionId || !tab.savedRequestId) {
        saveModalOpen.set(true);
        return;
      }
      updateTabById(tab.id, (t) => ({ ...t, dirty: false }));
      showToast(`Saved "${tab.draft.name}"`, "success");
    },

    renameCollectionRequest(_collectionId: string, _requestId: string, _name: string): void {},
    deleteCollectionRequest(_collectionId: string, _requestId: string): void {},
    duplicateCollectionRequest(_collectionId: string, _requestId: string): void {},

    openCollectionRequest(
      collectionId: string,
      folderId: string | null,
      item: CollectionRequestItem,
    ): void {
      const existing = tabs().find((t) => t.savedRequestId === item.id);
      if (existing) {
        activeTabId.set(existing.id);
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
      });
    },

    importPostmanJson(jsonText: string) {
      try {
        const { collection, requestCount } = importPostmanCollectionV21(jsonText);
        collections.update((list) => [...list, collection]);
        return { ok: true as const, collection, requestCount };
      } catch (err) {
        return {
          ok: false as const,
          error: err instanceof Error ? err.message : "Failed to import Postman JSON",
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
      return generateCurlCommand(activeTab().draft, activeVariables());
    },

    openHistoryEntry(entry: HistoryEntry): void {
      store.newTab(cloneRequestDraft(entry.draft));
    },

    deleteHistoryEntry(entryId: string): void {
      history.update((list) => list.filter((h) => h.id !== entryId));
    },

    clearHistory(): void {
      history.set([]);
    },

    setActiveEnvId(envId: string | null): void {
      activeEnvId.set(envId);
    },

    createEnvironment(name: string): Environment {
      const env: Environment = {
        id: createId("env"),
        name: name.trim() || "New Environment",
        variables: [],
        updatedAt: Date.now(),
      };
      environments.update((list) => [...list, env]);
      return env;
    },

    renameEnvironment(envId: string, name: string): void {
      environments.update((list) =>
        list.map((e) =>
          e.id === envId
            ? { ...e, name: name.trim() || e.name, updatedAt: Date.now() }
            : e,
        ),
      );
    },

    deleteEnvironment(envId: string): void {
      environments.update((list) => list.filter((e) => e.id !== envId));
      if (activeEnvId() === envId) {
        activeEnvId.set(null);
      }
    },

    setEnvironmentVariables(envId: string, variables: EnvVariable[]): void {
      environments.update((list) =>
        list.map((e) =>
          e.id === envId ? { ...e, variables, updatedAt: Date.now() } : e,
        ),
      );
    },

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

    async saveToDataFile(filename: string, content: string): Promise<string | null> {
      return adapter.writeTextFile(filename, content);
    },
  };

  return store;
}
