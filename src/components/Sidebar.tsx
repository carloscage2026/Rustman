/**
 * Sidebar — Collections tree, Request History, and Environments manager.
 *
 * Features:
 * - Segmented tabs (Collections / History / Envs) + live contextual search filter
 * - Collections: recursive folders, expand/collapse, new collection/folder/request,
 *   rename/delete via Prompt modal, duplicate request, Export Postman v2.1 JSON
 * - History: method badge, status badge, elapsed ms, relative timestamp, replay click,
 *   individual delete & Clear History
 * - Environments: create/rename/delete/set-active + inline variable editor with
 *   enabled checkbox & secret mask toggle
 *
 * macOS 13.7.8 safety:
 * - Zero `<If>` unmounts for interactive toggles (`<Visible>` and `class="hidden"`).
 * - Flattened tree & dynamic lists rendered via `<List>` (recycled cells) to avoid
 *   NSView teardown crashes when collapsing, filtering, or deleting items.
 * - Single shared anchored `<Overlay>` for row action menus (no `<Scroll>` inside).
 * - No `<Tabs indicatorClass>`, no CSS `transition-*` / `animate-*`.
 */

import { computed, List, Overlay, signal, Text, View } from "nsh";
import type { ViewRef } from "nsh";
import { Button, Checkbox, Input, Tab, Tabs } from "nsh/base";
import { useI18n } from "../i18n";
import { useWorkspace } from "../types/contracts";
import type {
  Collection,
  CollectionFolder,
  CollectionRequestItem,
  EnvVariable,
  Environment,
  HistorySummary,
} from "../types/models";
import {
  createEnvVariable,
  getRequestBadgeLabel,
  hasAnyScript,
  isWebSocketDraft,
} from "../types/models";
import { useTesting } from "../testing";
import { useLoadTests } from "../loadtest";
import { TestingSidebar } from "./testing/TestingSidebar";
import { AppButton, MethodBadge, statusBadgeClasses, TextTooltip, Visible } from "./ui";

/** Scenarios the request menu offers to add a request to. */
const ADD_TO_SCENARIO_SLOTS = [0, 1, 2, 3, 4, 5] as const;

const GLOBALS_TARGET_ID = "__globals__";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "collection";
}

function formatBadgeCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

function formatShortUrl(url: string, noUrlLabel: string): string {
  const trimmed = url.trim();
  if (!trimmed) return noUrlLabel;
  return trimmed.replace(/^(?:https?|wss?):\/\//i, "");
}

function countFolderRequests(folder: CollectionFolder): number {
  let total = folder.requests.length;
  for (const sub of folder.folders) {
    total += countFolderRequests(sub);
  }
  return total;
}

function countCollectionRequests(col: Collection): number {
  let total = col.requests.length;
  for (const folder of col.folders) {
    total += countFolderRequests(folder);
  }
  return total;
}

function requestMatchesQuery(item: CollectionRequestItem, q: string): boolean {
  const badge = getRequestBadgeLabel(item.draft).toLowerCase();
  return (
    item.name.toLowerCase().includes(q) ||
    item.draft.url.toLowerCase().includes(q) ||
    badge.includes(q) ||
    (isWebSocketDraft(item.draft) && "websocket".includes(q))
  );
}

function folderMatchesQuery(folder: CollectionFolder, q: string): boolean {
  if (folder.name.toLowerCase().includes(q)) return true;
  if (folder.requests.some((r) => requestMatchesQuery(r, q))) return true;
  return folder.folders.some((sub) => folderMatchesQuery(sub, q));
}

function collectionMatchesQuery(col: Collection, q: string): boolean {
  if (col.name.toLowerCase().includes(q)) return true;
  if (col.requests.some((r) => requestMatchesQuery(r, q))) return true;
  return col.folders.some((f) => folderMatchesQuery(f, q));
}

// ---------------------------------------------------------------------------
// Flattened Collection Tree Types
// ---------------------------------------------------------------------------

interface CollectionRow {
  kind: "collection";
  key: string;
  depth: number;
  collection: Collection;
  expanded: boolean;
  requestCount: number;
}

interface FolderRow {
  kind: "folder";
  key: string;
  depth: number;
  collectionId: string;
  folder: CollectionFolder;
  expanded: boolean;
  requestCount: number;
}

interface RequestRow {
  kind: "request";
  key: string;
  depth: number;
  collectionId: string;
  folderId: string | null;
  item: CollectionRequestItem;
}

type CollectionTreeRow = CollectionRow | FolderRow | RequestRow;

type ActionMenuTarget =
  | {
      kind: "collection";
      collection: Collection;
      anchor: ViewRef | null;
    }
  | {
      kind: "folder";
      collectionId: string;
      folder: CollectionFolder;
      anchor: ViewRef | null;
    }
  | {
      kind: "request";
      collectionId: string;
      folderId: string | null;
      item: CollectionRequestItem;
      anchor: ViewRef | null;
    };

function flattenFolder(
  collectionId: string,
  folder: CollectionFolder,
  depth: number,
  q: string,
  parentMatched: boolean,
  expandedIds: ReadonlySet<string>,
  out: CollectionTreeRow[],
): void {
  const selfMatches = !q || parentMatched || folder.name.toLowerCase().includes(q);
  if (!selfMatches && !folderMatchesQuery(folder, q)) return;

  const isExpanded = q.length > 0 ? true : expandedIds.has(folder.id);
  out.push({
    kind: "folder",
    key: `fld:${folder.id}`,
    depth,
    collectionId,
    folder,
    expanded: isExpanded,
    requestCount: countFolderRequests(folder),
  });

  if (!isExpanded) return;

  for (const sub of folder.folders) {
    flattenFolder(
      collectionId,
      sub,
      depth + 1,
      q,
      selfMatches,
      expandedIds,
      out,
    );
  }

  for (const req of folder.requests) {
    if (selfMatches || requestMatchesQuery(req, q)) {
      out.push({
        kind: "request",
        key: `req:${req.id}`,
        depth: depth + 1,
        collectionId,
        folderId: folder.id,
        item: req,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Sidebar Component
// ---------------------------------------------------------------------------

export function Sidebar() {
  const ws = useWorkspace();
  const { t } = useI18n();

  function formatRelativeTimeLocalized(timestamp: number): string {
    const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (diffSec < 5) return t("sidebar.time.justNow");
    if (diffSec < 60) return t("sidebar.time.secondsAgo", { n: diffSec });
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return t("sidebar.time.minutesAgo", { n: diffMin });
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return t("sidebar.time.hoursAgo", { n: diffHr });
    const diffDay = Math.floor(diffHr / 24);
    return t("sidebar.time.daysAgo", { n: diffDay });
  }

  const actionMenu = signal<ActionMenuTarget | null>(null);
  const selectedEnvId = signal<string | null>(null);
  const testing = useTesting();
  const loads = useLoadTests();
  const scenarioChoices = computed(() =>
    [...testing.scenarios()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, ADD_TO_SCENARIO_SLOTS.length),
  );

  const normalizedQuery = computed(() => ws.sidebarSearch().trim().toLowerCase());
  const expandedIdSet = computed<ReadonlySet<string>>(
    () => new Set(ws.sidebarExpandedIds()),
  );

  // -------------------------------------------------------------------------
  // Collections Tree State & Actions
  // -------------------------------------------------------------------------

  const visibleTreeRows = computed<CollectionTreeRow[]>(() => {
    const q = normalizedQuery();
    const expandedIds = expandedIdSet();
    const rows: CollectionTreeRow[] = [];

    for (const col of ws.collections()) {
      const selfMatches = !q || col.name.toLowerCase().includes(q);
      if (!selfMatches && !collectionMatchesQuery(col, q)) continue;

      const isExpanded = q.length > 0 ? true : expandedIds.has(col.id);
      rows.push({
        kind: "collection",
        key: `col:${col.id}`,
        depth: 0,
        collection: col,
        expanded: isExpanded,
        requestCount: countCollectionRequests(col),
      });

      if (!isExpanded) continue;

      for (const folder of col.folders) {
        flattenFolder(
          col.id,
          folder,
          1,
          q,
          selfMatches,
          expandedIds,
          rows,
        );
      }

      for (const req of col.requests) {
        if (selfMatches || requestMatchesQuery(req, q)) {
          rows.push({
            kind: "request",
            key: `req:${req.id}`,
            depth: 1,
            collectionId: col.id,
            folderId: null,
            item: req,
          });
        }
      }
    }

    return rows;
  });

  function toggleExpanded(id: string) {
    ws.toggleSidebarNodeExpanded(id);
  }

  function ensureExpanded(id: string) {
    ws.setSidebarNodeExpanded(id, true);
  }

  function promptNewCollection() {
    ws.openPromptModal({
      title: t("sidebar.collections.newTitle"),
      label: t("sidebar.collections.nameLabel"),
      initialValue: "",
      placeholder: t("sidebar.collections.namePlaceholder"),
      submitLabel: t("common.create"),
      onSubmit: (name) => {
        const col = ws.createCollection(name);
        ws.showToast(
          t("sidebar.createdCollectionName", { name: col.name }),
          "success",
        );
      },
    });
  }

  function createAndOpenRequest(collectionId: string, folderId: string | null) {
    ensureExpanded(collectionId);
    if (folderId) ensureExpanded(folderId);
    const created = ws.addRequestToCollection(collectionId, folderId);
    if (created) {
      ws.openCollectionRequest(collectionId, folderId, created);
      ws.showToast(
        t("sidebar.addedName", { name: created.name }),
        "success",
      );
    }
  }

  function createAndOpenWebSocket(
    collectionId: string,
    folderId: string | null,
  ) {
    ensureExpanded(collectionId);
    if (folderId) ensureExpanded(folderId);
    const created = ws.addWebSocketToCollection(collectionId, folderId);
    if (created) {
      ws.openCollectionRequest(collectionId, folderId, created);
      ws.showToast(
        t("sidebar.addedName", { name: created.name }),
        "success",
      );
    }
  }

  function handleMenuAction(action: string) {
    const target = actionMenu();
    actionMenu.set(null);
    if (!target) return;

    if (target.kind === "collection") {
      const col = target.collection;
      if (action === "new-request") {
        createAndOpenRequest(col.id, null);
      } else if (action === "new-ws") {
        createAndOpenWebSocket(col.id, null);
      } else if (action === "new-folder") {
        ws.openPromptModal({
          title: t("sidebar.collections.newFolderTitle"),
          label: t("sidebar.collections.folderNameIn", { name: col.name }),
          initialValue: "",
          placeholder: t("sidebar.collections.folderPlaceholder"),
          submitLabel: t("sidebar.collections.createFolder"),
          onSubmit: (name) => {
            ensureExpanded(col.id);
            ws.createFolder(col.id, null, name);
            ws.showToast(
              t("sidebar.createdFolderName", { name }),
              "success",
            );
          },
        });
      } else if (action === "rename") {
        ws.openPromptModal({
          title: t("sidebar.collections.renameTitle"),
          label: t("sidebar.collections.nameLabel"),
          initialValue: col.name,
          placeholder: t("sidebar.collections.nameLabel"),
          submitLabel: t("common.rename"),
          onSubmit: (name) => {
            ws.renameCollection(col.id, name);
            ws.showToast(
              t("sidebar.renamedCollectionToName", { name }),
              "success",
            );
          },
        });
      } else if (action === "scripts") {
        ws.openScopeInspector({ kind: "collection", collectionId: col.id });
      } else if (action === "export") {
        // Large bodies are read from storage first, so the export is async.
        void ws.exportCollectionAsPostman(col.id).then(
          (json) => {
            if (!json) {
              ws.showToast(t("sidebar.collectionCouldNotBeExported"), "error");
              return;
            }
            ws.openExportModal({
              title: t("sidebar.exportNamePostmanV21", { name: col.name }),
              format: "postman",
              content: json,
              suggestedFilename: `${sanitizeSlug(col.name)}.postman_collection.json`,
            });
          },
          (err: unknown) => ws.showToast(err instanceof Error ? err.message : String(err), "error"),
        );
      } else if (action === "run") {
        testing.openRunner({ collectionId: col.id, folderId: null });
      } else if (action === "loadtest") {
        const lt = loads.createTest({ kind: "collection", collectionId: col.id, folderId: null }, `${col.name} load test`);
        ws.setSidebarSection("testing");
        loads.openTest(lt.id);
      } else if (action === "delete") {
        ws.deleteCollection(col.id);
        ws.showToast(
          t("sidebar.deletedCollectionName", { name: col.name }),
          "info",
        );
      }
      return;
    }

    if (target.kind === "folder") {
      const { collectionId, folder } = target;
      if (action === "new-request") {
        createAndOpenRequest(collectionId, folder.id);
      } else if (action === "new-ws") {
        createAndOpenWebSocket(collectionId, folder.id);
      } else if (action === "new-folder") {
        ws.openPromptModal({
          title: t("sidebar.collections.newSubfolderTitle"),
          label: t("sidebar.collections.subfolderNameIn", { name: folder.name }),
          initialValue: "",
          placeholder: t("sidebar.collections.subfolderPlaceholder"),
          submitLabel: t("sidebar.collections.createSubfolder"),
          onSubmit: (name) => {
            ensureExpanded(collectionId);
            ensureExpanded(folder.id);
            ws.createFolder(collectionId, folder.id, name);
            ws.showToast(
              t("sidebar.createdFolderName", { name }),
              "success",
            );
          },
        });
      } else if (action === "rename") {
        ws.openPromptModal({
          title: t("sidebar.collections.renameFolderTitle"),
          label: t("sidebar.collections.folderNameLabel"),
          initialValue: folder.name,
          placeholder: t("sidebar.collections.folderNameLabel"),
          submitLabel: t("common.rename"),
          onSubmit: (name) => {
            ws.renameFolder(collectionId, folder.id, name);
            ws.showToast(
              t("sidebar.renamedFolderToName", { name }),
              "success",
            );
          },
        });
      } else if (action === "scripts") {
        ws.openScopeInspector({
          kind: "folder",
          collectionId,
          folderId: folder.id,
        });
      } else if (action === "run") {
        testing.openRunner({ collectionId, folderId: folder.id });
      } else if (action === "loadtest") {
        const lt = loads.createTest({ kind: "collection", collectionId, folderId: folder.id }, `${folder.name} load test`);
        ws.setSidebarSection("testing");
        loads.openTest(lt.id);
      } else if (action === "delete") {
        ws.deleteFolder(collectionId, folder.id);
        ws.showToast(
          t("sidebar.deletedFolderName", { name: folder.name }),
          "info",
        );
      }
      return;
    }

    // Request target
    const { collectionId, folderId, item } = target;
    if (action === "open") {
      ws.openCollectionRequest(collectionId, folderId, item);
    } else if (action === "duplicate") {
      ws.duplicateCollectionRequest(collectionId, item.id);
      ws.showToast(
        t("sidebar.duplicatedName", { name: item.name }),
        "success",
      );
    } else if (action === "rename") {
      ws.openPromptModal({
        title: t("sidebar.collections.renameRequestTitle"),
        label: t("sidebar.collections.requestNameLabel"),
        initialValue: item.name,
        placeholder: t("sidebar.collections.requestNameLabel"),
        submitLabel: t("common.rename"),
        onSubmit: (name) => {
          ws.renameCollectionRequest(collectionId, item.id, name);
          ws.showToast(
            t("sidebar.renamedRequestToName", { name }),
            "success",
          );
        },
      });
    } else if (action === "new-scenario") {
      const scenario = testing.createScenario(item.name);
      testing.addRequestToScenario(scenario.id, { collectionId, requestId: item.id });
      ws.setSidebarSection("testing");
      testing.openScenario(scenario.id);
      ws.showToast(
        t("sidebar.createdScenarioName", { name: scenario.name }),
        "success",
      );
    } else if (action.startsWith("add-to-scenario:")) {
      const scenarioId = action.slice("add-to-scenario:".length);
      const scenario = testing.scenario(scenarioId);
      if (scenario) {
        testing.addRequestToScenario(scenarioId, { collectionId, requestId: item.id });
        ws.showToast(
          t("sidebar.addedNameToName2", { name: item.name, name2: scenario.name }),
          "success",
        );
      }
    } else if (action === "delete") {
      ws.deleteCollectionRequest(collectionId, item.id);
      ws.showToast(
        t("sidebar.deletedName", { name: item.name }),
        "info",
      );
    }
  }

  // -------------------------------------------------------------------------
  // History State
  // -------------------------------------------------------------------------

  const filteredHistory = computed<HistorySummary[]>(() => {
    const q = normalizedQuery();
    const list = ws.history();
    if (!q) return list;
    return list.filter(
      (h) =>
        h.method.toLowerCase().includes(q) ||
        h.url.toLowerCase().includes(q) ||
        h.resolvedUrl.toLowerCase().includes(q) ||
        h.name.toLowerCase().includes(q) ||
        (h.status !== null && String(h.status).includes(q)) ||
        (h.errorMessage !== null && h.errorMessage.toLowerCase().includes(q)),
    );
  });

  /** Opens the entry's request, read from storage, in a new tab. */
  async function openHistory(entry: HistorySummary): Promise<void> {
    if (!(await ws.openHistoryEntry(entry))) {
      ws.showToast(t("sidebar.history.entryMissing"), "error");
    }
  }

  // -------------------------------------------------------------------------
  // Environments State & Actions
  // -------------------------------------------------------------------------

  const filteredEnvs = computed<Environment[]>(() => {
    const q = normalizedQuery();
    const list = ws.environments();
    if (!q) return list;
    return list.filter(
      (env) =>
        env.name.toLowerCase().includes(q) ||
        env.variables.some((v) => v.key.toLowerCase().includes(q)),
    );
  });

  const isEditingGlobals = computed(
    () => selectedEnvId() === GLOBALS_TARGET_ID,
  );

  const selectedEnv = computed<Environment | null>(() => {
    if (isEditingGlobals()) return null;
    const envs = ws.environments();
    const chosenId = selectedEnvId();
    if (chosenId) {
      const found = envs.find((e) => e.id === chosenId);
      if (found) return found;
    }
    return ws.activeEnvironment() ?? envs[0] ?? null;
  });

  const visibleEnvVars = computed<EnvVariable[]>(() => {
    const q = normalizedQuery();
    if (isEditingGlobals()) {
      const list = ws.globals();
      if (!q) return list;
      return list.filter(
        (v) =>
          v.key.toLowerCase().includes(q) ||
          (!v.secret && v.value.toLowerCase().includes(q)),
      );
    }
    const env = selectedEnv();
    if (!env) return [];
    if (!q || env.name.toLowerCase().includes(q)) {
      return env.variables;
    }
    return env.variables.filter(
      (v) =>
        v.key.toLowerCase().includes(q) ||
        (!v.secret && v.value.toLowerCase().includes(q)),
    );
  });

  function promptNewEnvironment() {
    ws.openPromptModal({
      title: t("sidebar.envs.newTitle"),
      label: t("sidebar.envs.nameLabel"),
      initialValue: "",
      placeholder: t("sidebar.envs.namePlaceholder"),
      submitLabel: t("common.create"),
      onSubmit: (name) => {
        const created = ws.createEnvironment(name);
        selectedEnvId.set(created.id);
        ws.showToast(
          t("sidebar.createdEnvironmentName", { name: created.name }),
          "success",
        );
      },
    });
  }

  function promptRenameEnvironment(env: Environment) {
    ws.openPromptModal({
      title: t("sidebar.envs.renameTitle"),
      label: t("sidebar.envs.nameLabel"),
      initialValue: env.name,
      placeholder: t("sidebar.envs.nameLabel"),
      submitLabel: t("common.rename"),
      onSubmit: (name) => {
        ws.renameEnvironment(env.id, name);
        ws.showToast(
          t("sidebar.renamedEnvironmentToName", { name }),
          "success",
        );
      },
    });
  }

  function addVariableToSelectedEnv() {
    if (isEditingGlobals()) {
      ws.setGlobalVariables([
        ...ws.globals(),
        createEnvVariable("", "", true, false),
      ]);
      return;
    }
    const env = selectedEnv();
    if (!env) return;
    const nextVar = createEnvVariable("", "", true, false);
    ws.setEnvironmentVariables(env.id, [...env.variables, nextVar]);
  }

  function updateEnvVar(varId: string, patch: Partial<EnvVariable>) {
    if (isEditingGlobals()) {
      ws.setGlobalVariables(
        ws.globals().map((v) => (v.id === varId ? { ...v, ...patch } : v)),
      );
      return;
    }
    const env = selectedEnv();
    if (!env) return;
    ws.setEnvironmentVariables(
      env.id,
      env.variables.map((v) => (v.id === varId ? { ...v, ...patch } : v)),
    );
  }

  function deleteEnvVar(varId: string) {
    if (isEditingGlobals()) {
      ws.setGlobalVariables(ws.globals().filter((v) => v.id !== varId));
      return;
    }
    const env = selectedEnv();
    if (!env) return;
    ws.setEnvironmentVariables(
      env.id,
      env.variables.filter((v) => v.id !== varId),
    );
  }

  const searchPlaceholder = () => {
    switch (ws.sidebarSection()) {
      case "history":
        return t("sidebar.search.history");
      case "environments":
        return t("sidebar.search.environments");
      case "testing":
        return t("sidebar.search.testing");
      default:
        return t("sidebar.search.collections");
    }
  };

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  return (
    <View
      testID="sidebar"
      class="flex-col flex-1 bg-sidebar border-r border-border"
    >
      {/* Segmented Section Tabs (NO indicatorClass on macOS 13!) */}
      <Tabs
        orientation="horizontal"
        accessibilityLabel={t("sidebar.sectionsLabel")}
        class="flex-row items-center justify-between border-b border-border px-1 pt-1.5 gap-0.5"
      >
        <Tab
          testID="sidebar-tab-collections"
          selected={ws.sidebarSection() === "collections"}
          onPress={() => {
            actionMenu.set(null);
            ws.setSidebarSection("collections");
          }}
          class="min-w-0 shrink overflow-hidden flex-row items-center justify-center gap-1 px-1.5 py-1.5 rounded-t border-b-2 border-transparent selected:border-primary selected:bg-card"
        >
          <Text class="text-[11px] font-medium text-foreground line-clamp-1">
            {t("sidebar.tab.collections")}
          </Text>
        </Tab>
        <Tab
          testID="sidebar-tab-history"
          selected={ws.sidebarSection() === "history"}
          onPress={() => {
            actionMenu.set(null);
            ws.setSidebarSection("history");
          }}
          class="min-w-0 shrink overflow-hidden flex-row items-center justify-center gap-1 px-1.5 py-1.5 rounded-t border-b-2 border-transparent selected:border-primary selected:bg-card"
        >
          <Text class="text-[11px] font-medium text-foreground line-clamp-1">
            {t("sidebar.tab.history")}
          </Text>
          <View
            class={
              ws.history().length > 0
                ? "rounded-full bg-muted px-1 py-0"
                : "hidden"
            }
          >
            <Text class="text-[9px] font-mono text-muted-foreground">
              {formatBadgeCount(ws.history().length)}
            </Text>
          </View>
        </Tab>
        <Tab
          testID="sidebar-tab-environments"
          selected={ws.sidebarSection() === "environments"}
          onPress={() => {
            actionMenu.set(null);
            ws.setSidebarSection("environments");
          }}
          class="min-w-0 shrink overflow-hidden flex-row items-center justify-center gap-1 px-1.5 py-1.5 rounded-t border-b-2 border-transparent selected:border-primary selected:bg-card"
        >
          <Text class="text-[11px] font-medium text-foreground line-clamp-1">
            {t("sidebar.tab.environments")}
          </Text>
          <View
            class={
              ws.environments().length > 0
                ? "rounded-full bg-muted px-1 py-0"
                : "hidden"
            }
          >
            <Text class="text-[9px] font-mono text-muted-foreground">
              {formatBadgeCount(ws.environments().length)}
            </Text>
          </View>
        </Tab>
        <Tab
          testID="sidebar-tab-testing"
          selected={ws.sidebarSection() === "testing"}
          onPress={() => {
            actionMenu.set(null);
            ws.setSidebarSection("testing");
          }}
          class="min-w-0 shrink overflow-hidden flex-row items-center justify-center gap-1 px-1.5 py-1.5 rounded-t border-b-2 border-transparent selected:border-primary selected:bg-card"
        >
          <Text class="text-[11px] font-medium text-foreground line-clamp-1">
            {t("sidebar.tab.testing")}
          </Text>
        </Tab>
      </Tabs>

      {/* Live Search Filter */}
      <View class="flex-row items-center gap-1.5 p-2 border-b border-border">
        <Input
          testID="sidebar-search-input"
          value={ws.sidebarSearch()}
          placeholder={searchPlaceholder()}
          autoCapitalize="none"
          autoCorrect={false}
          onChange={({ value }) => ws.setSidebarSearch(value)}
          class="flex-1 rounded border border-input bg-card px-2 py-1 text-xs text-foreground"
        />
        <Button
          testID="sidebar-search-clear"
          accessibilityLabel={t("sidebar.search.clear")}
          onPress={() => ws.setSidebarSearch("")}
          class={
            ws.sidebarSearch().length > 0
              ? "w-6 h-6 items-center justify-center rounded hover:bg-accent"
              : "hidden"
          }
        >
          <Text class="text-xs text-muted-foreground">×</Text>
        </Button>
      </View>

      {/* =================================================================== */}
      {/* PANEL 1: COLLECTIONS                                                */}
      {/* =================================================================== */}
      <Visible
        when={ws.sidebarSection() === "collections"}
        testID="sidebar-panel-collections"
        class="flex-col flex-1"
      >
        <View class="flex-row items-center justify-between px-2.5 py-1.5 border-b border-border/60">
          <Text class="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t("sidebar.collections.title")}
          </Text>
          <View class="flex-row items-center gap-1">
            <AppButton
              testID="sidebar-new-collection-btn"
              label={t("common.new")}
              variant="secondary"
              size="xs"
              onPress={promptNewCollection}
            />
          </View>
        </View>

        {/* Empty state (always mounted, toggled via hidden) */}
        <View
          testID="collections-empty-state"
          class={
            visibleTreeRows().length === 0
              ? "flex-1 items-center justify-center p-5 gap-2"
              : "hidden"
          }
        >
          <Text class="text-xs font-semibold text-foreground text-center">
            {normalizedQuery()
              ? t("sidebar.collections.emptyMatching")
              : t("sidebar.collections.empty")}
          </Text>
          <Text class="text-[11px] text-muted-foreground text-center">
            {normalizedQuery()
              ? t("sidebar.collections.emptyMatchingHint")
              : t("sidebar.collections.emptyHint")}
          </Text>
          <View class={normalizedQuery() ? "hidden" : "flex-row items-center gap-1.5 pt-1"}>
            <AppButton
              label={t("sidebar.collections.createBtn")}
              variant="primary"
              size="xs"
              onPress={promptNewCollection}
            />
            <AppButton
              label={t("sidebar.migrateFromPostman")}
              variant="secondary"
              size="xs"
              onPress={() => ws.openMigrationWizard()}
            />
          </View>
        </View>

        {/* Recycled List of Flattened Recursive Tree Rows */}
        <List
          testID="collections-list"
          bounces={false}
          each={visibleTreeRows()}
          keyExtractor={(r) => r.key}
          class={visibleTreeRows().length > 0 ? "flex-1" : "hidden"}
          contentClass="p-1.5 gap-0.5"
        >
          {(row, index) => {
            let colMenuRef: ViewRef | null = null;
            let fldMenuRef: ViewRef | null = null;
            let reqMenuRef: ViewRef | null = null;

            const colRow = () =>
              row().kind === "collection" ? (row() as CollectionRow) : null;
            const fldRow = () =>
              row().kind === "folder" ? (row() as FolderRow) : null;
            const reqRow = () =>
              row().kind === "request" ? (row() as RequestRow) : null;

            const isActiveRequest = () => {
              const r = reqRow();
              return r ? ws.activeTab().savedRequestId === r.item.id : false;
            };

            return (
              <View class="flex-col">
                {/* Branch 1: Collection Row */}
                <View
                  class={
                    colRow()
                      ? "flex-row items-center rounded px-1.5 py-1 hover:bg-sidebar-accent gap-1"
                      : "hidden"
                  }
                >
                  <Button
                    testID={colRow() ? `col-toggle-${index()}` : undefined}
                    accessibilityLabel={`Toggle collection ${colRow()?.collection.name ?? ""}`}
                    onPress={() => {
                      const r = colRow();
                      if (r) toggleExpanded(r.collection.id);
                    }}
                    class="flex-row items-center gap-1.5 flex-1 py-0.5"
                  >
                    <Text class="text-[10px] text-muted-foreground w-3 text-center">
                      {colRow()?.expanded ? "▾" : "▸"}
                    </Text>
                    <Text class="text-xs font-semibold text-foreground flex-1 line-clamp-1">
                      {colRow()?.collection.name ?? ""}
                    </Text>
                    <View
                      class={
                        hasAnyScript(colRow()?.collection.scripts)
                          ? "rounded bg-emerald-500/15 px-1"
                          : "hidden"
                      }
                    >
                      <Text class="text-[9px] font-mono font-bold text-emerald-400">
                        S
                      </Text>
                    </View>
                    <View
                      class={
                        (colRow()?.collection.variables?.length ?? 0) > 0
                          ? "rounded bg-amber-500/15 px-1"
                          : "hidden"
                      }
                    >
                      <Text class="text-[9px] font-mono font-bold text-amber-400">
                        V
                      </Text>
                    </View>
                    <View class="rounded bg-muted px-1.5 py-0.5">
                      <Text class="text-[10px] font-mono text-muted-foreground">
                        {String(colRow()?.requestCount ?? 0)}
                      </Text>
                    </View>
                  </Button>

                  <Button
                    testID={colRow() ? `col-quick-add-${index()}` : undefined}
                    accessibilityLabel={`Add request to ${colRow()?.collection.name ?? ""}`}
                    tooltip={<TextTooltip text={t("sidebar.collections.addRequest")} />}
                    onPress={() => {
                      const r = colRow();
                      if (r) createAndOpenRequest(r.collection.id, null);
                    }}
                    class="w-5 h-5 items-center justify-center rounded hover:bg-accent"
                  >
                    <Text class="text-xs font-bold text-muted-foreground">+</Text>
                  </Button>

                  <View ref={(node) => { colMenuRef = node; }}>
                    <Button
                      testID={colRow() ? `col-menu-${index()}` : undefined}
                      accessibilityLabel={`Collection actions for ${colRow()?.collection.name ?? ""}`}
                      tooltip={<TextTooltip text={t("sidebar.collections.collectionActions")} />}
                      onPress={() => {
                        const r = colRow();
                        if (!r) return;
                        actionMenu.set({
                          kind: "collection",
                          collection: r.collection,
                          anchor: colMenuRef,
                        });
                      }}
                      class="w-5 h-5 items-center justify-center rounded hover:bg-accent"
                    >
                      <Text class="text-xs text-muted-foreground">⋯</Text>
                    </Button>
                  </View>
                </View>

                {/* Branch 2: Recursive Folder Row */}
                <View
                  style={{
                    paddingLeft: 6 + Math.min(fldRow()?.depth ?? 0, 5) * 12,
                  }}
                  class={
                    fldRow()
                      ? "flex-row items-center rounded pr-1.5 py-1 hover:bg-sidebar-accent gap-1"
                      : "hidden"
                  }
                >
                  <Button
                    testID={fldRow() ? `fld-toggle-${index()}` : undefined}
                    accessibilityLabel={`Toggle folder ${fldRow()?.folder.name ?? ""}`}
                    onPress={() => {
                      const r = fldRow();
                      if (r) toggleExpanded(r.folder.id);
                    }}
                    class="flex-row items-center gap-1.5 flex-1 py-0.5"
                  >
                    <Text class="text-[10px] text-muted-foreground w-3 text-center">
                      {fldRow()?.expanded ? "▾" : "▸"}
                    </Text>
                    <Text class="text-[10px] font-mono text-amber-400">▣</Text>
                    <Text class="text-xs font-medium text-sidebar-foreground flex-1 line-clamp-1">
                      {fldRow()?.folder.name ?? ""}
                    </Text>
                    <View
                      class={
                        hasAnyScript(fldRow()?.folder.scripts)
                          ? "rounded bg-emerald-500/15 px-1"
                          : "hidden"
                      }
                    >
                      <Text class="text-[9px] font-mono font-bold text-emerald-400">
                        S
                      </Text>
                    </View>
                    <Text class="text-[10px] font-mono text-muted-foreground">
                      {String(fldRow()?.requestCount ?? 0)}
                    </Text>
                  </Button>

                  <View ref={(node) => { fldMenuRef = node; }}>
                    <Button
                      testID={fldRow() ? `fld-menu-${index()}` : undefined}
                      accessibilityLabel={`Folder actions for ${fldRow()?.folder.name ?? ""}`}
                      tooltip={<TextTooltip text={t("sidebar.collections.folderActions")} />}
                      onPress={() => {
                        const r = fldRow();
                        if (!r) return;
                        actionMenu.set({
                          kind: "folder",
                          collectionId: r.collectionId,
                          folder: r.folder,
                          anchor: fldMenuRef,
                        });
                      }}
                      class="w-5 h-5 items-center justify-center rounded hover:bg-accent"
                    >
                      <Text class="text-xs text-muted-foreground">⋯</Text>
                    </Button>
                  </View>
                </View>

                {/* Branch 3: Request Item Row */}
                <View
                  style={{
                    paddingLeft: 6 + Math.min(reqRow()?.depth ?? 0, 5) * 12,
                  }}
                  class={
                    reqRow()
                      ? `flex-row items-center rounded pr-1.5 py-1 gap-1 ${
                          isActiveRequest()
                            ? "bg-sidebar-accent border-l-2 border-primary"
                            : "hover:bg-sidebar-accent/70"
                        }`
                      : "hidden"
                  }
                >
                  <Button
                    testID={reqRow() ? `req-item-${index()}` : undefined}
                    accessibilityLabel={`Open request ${reqRow()?.item.name ?? ""}`}
                    onPress={() => {
                      const r = reqRow();
                      if (r) {
                        ws.openCollectionRequest(
                          r.collectionId,
                          r.folderId,
                          r.item,
                        );
                      }
                    }}
                    class="flex-row items-center gap-1.5 flex-1 py-0.5"
                  >
                    <MethodBadge
                      method={
                        reqRow()
                          ? getRequestBadgeLabel(reqRow()!.item.draft)
                          : "GET"
                      }
                      compact
                    />
                    <Text class="text-xs text-sidebar-foreground flex-1 line-clamp-1">
                      {reqRow()?.item.name ?? ""}
                    </Text>
                  </Button>

                  <View ref={(node) => { reqMenuRef = node; }}>
                    <Button
                      testID={reqRow() ? `req-menu-${index()}` : undefined}
                      accessibilityLabel={`Request actions for ${reqRow()?.item.name ?? ""}`}
                      tooltip={<TextTooltip text={t("sidebar.collections.requestActions")} />}
                      onPress={() => {
                        const r = reqRow();
                        if (!r) return;
                        actionMenu.set({
                          kind: "request",
                          collectionId: r.collectionId,
                          folderId: r.folderId,
                          item: r.item,
                          anchor: reqMenuRef,
                        });
                      }}
                      class="w-5 h-5 items-center justify-center rounded hover:bg-accent"
                    >
                      <Text class="text-xs text-muted-foreground">⋯</Text>
                    </Button>
                  </View>
                </View>
              </View>
            );
          }}
        </List>

        {/* Single shared macOS-13-safe Action Menu Overlay (NO <Scroll>, NO <If>) */}
        <Overlay
          anchor={actionMenu()?.anchor ?? null}
          placement="bottom"
          align="end"
          offset={4}
          margin={8}
          // Hidden while closed: let right clicks reach context menus (see DropdownMenu).
          closing={!actionMenu()}
          onPressOutside={() => {
            if (actionMenu()) actionMenu.set(null);
          }}
          onCancel={() => {
            if (actionMenu()) actionMenu.set(null);
          }}
          class={
            actionMenu()
              ? "min-w-[176px] rounded-(--radius) border border-border bg-popover p-1"
              : "hidden"
          }
        >
          <View testID="sidebar-action-menu" class="flex-col">
            {/* Collection actions */}
            <View
              class={
                actionMenu()?.kind === "collection" ? "flex-col" : "hidden"
              }
            >
              <Button
                testID="col-action-new-request"
                onPress={() => handleMenuAction("new-request")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("sidebar.newRequest")}
                </Text>
              </Button>
              <Button
                testID="col-action-new-ws"
                onPress={() => handleMenuAction("new-ws")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-teal-400 font-medium">
                  {t("sidebar.newWebsocket")}
                </Text>
              </Button>
              <Button
                testID="col-action-new-folder"
                onPress={() => handleMenuAction("new-folder")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("sidebar.collections.newFolderTitle")}
                </Text>
              </Button>
              <Button
                testID="col-action-scripts"
                onPress={() => handleMenuAction("scripts")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("sidebar.scriptsVariables")}
                </Text>
              </Button>
              <Button
                testID="col-action-run"
                onPress={() => handleMenuAction("run")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-emerald-400 font-medium">
                  {t("sidebar.menu.runCollection")}
                </Text>
              </Button>
              <Button
                testID="col-action-loadtest"
                onPress={() => handleMenuAction("loadtest")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("sidebar.menu.loadTest")}
                </Text>
              </Button>
              <Button
                testID="col-action-rename"
                onPress={() => handleMenuAction("rename")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("sidebar.collections.renameTitle")}
                </Text>
              </Button>
              <Button
                testID="col-action-export"
                onPress={() => handleMenuAction("export")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("sidebar.exportPostmanV21")}
                </Text>
              </Button>
              <View class="h-px bg-border my-1" />
              <Button
                testID="col-action-delete"
                onPress={() => handleMenuAction("delete")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-destructive/20"
              >
                <Text class="text-xs text-rose-400 font-medium">
                  {t("sidebar.deleteCollection")}
                </Text>
              </Button>
            </View>

            {/* Folder actions */}
            <View
              class={actionMenu()?.kind === "folder" ? "flex-col" : "hidden"}
            >
              <Button
                testID="fld-action-new-request"
                onPress={() => handleMenuAction("new-request")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("sidebar.newRequest")}
                </Text>
              </Button>
              <Button
                testID="fld-action-new-ws"
                onPress={() => handleMenuAction("new-ws")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-teal-400 font-medium">
                  {t("sidebar.newWebsocket")}
                </Text>
              </Button>
              <Button
                testID="fld-action-new-folder"
                onPress={() => handleMenuAction("new-folder")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("sidebar.collections.newSubfolderTitle")}
                </Text>
              </Button>
              <Button
                testID="fld-action-scripts"
                onPress={() => handleMenuAction("scripts")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("sidebar.scripts")}
                </Text>
              </Button>
              <Button
                testID="fld-action-run"
                onPress={() => handleMenuAction("run")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-emerald-400 font-medium">
                  {t("sidebar.menu.runFolder")}
                </Text>
              </Button>
              <Button
                testID="fld-action-loadtest"
                onPress={() => handleMenuAction("loadtest")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("sidebar.menu.loadTest")}
                </Text>
              </Button>
              <Button
                testID="fld-action-rename"
                onPress={() => handleMenuAction("rename")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("sidebar.collections.renameFolderTitle")}
                </Text>
              </Button>
              <View class="h-px bg-border my-1" />
              <Button
                testID="fld-action-delete"
                onPress={() => handleMenuAction("delete")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-destructive/20"
              >
                <Text class="text-xs text-rose-400 font-medium">
                  {t("sidebar.deleteFolder")}
                </Text>
              </Button>
            </View>

            {/* Request actions */}
            <View
              class={actionMenu()?.kind === "request" ? "flex-col" : "hidden"}
            >
              <Button
                testID="req-action-open"
                onPress={() => handleMenuAction("open")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("sidebar.menu.openInTab")}
                </Text>
              </Button>
              <Button
                testID="req-action-duplicate"
                onPress={() => handleMenuAction("duplicate")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("common.duplicate")}
                </Text>
              </Button>
              <Button
                testID="req-action-rename"
                onPress={() => handleMenuAction("rename")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-popover-foreground">
                  {t("sidebar.collections.renameRequestTitle")}
                </Text>
              </Button>
              <View class="h-px bg-border my-1" />
              <Text class="px-2.5 pt-0.5 text-[10px] font-semibold uppercase text-muted-foreground">
                {t("sidebar.menu.addToScenario")}
              </Text>
              {ADD_TO_SCENARIO_SLOTS.map((slot) => (
                <Button
                  testID={`req-action-add-to-scenario-${slot}`}
                  onPress={() => {
                    const target = scenarioChoices()[slot];
                    if (target) handleMenuAction(`add-to-scenario:${target.id}`);
                  }}
                  class={
                    scenarioChoices()[slot]
                      ? "flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
                      : "hidden"
                  }
                >
                  <Text class="text-xs text-popover-foreground">
                    {scenarioChoices()[slot]?.name ?? ""}
                  </Text>
                </Button>
              ))}
              <Button
                testID="req-action-new-scenario"
                onPress={() => handleMenuAction("new-scenario")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-accent"
              >
                <Text class="text-xs text-primary">
                  {t("sidebar.newScenarioWithThisRequest")}
                </Text>
              </Button>
              <View class="h-px bg-border my-1" />
              <Button
                testID="req-action-delete"
                onPress={() => handleMenuAction("delete")}
                class="flex-row items-center rounded px-2.5 py-1.5 hover:bg-destructive/20"
              >
                <Text class="text-xs text-rose-400 font-medium">
                  {t("sidebar.deleteRequest")}
                </Text>
              </Button>
            </View>
          </View>
        </Overlay>
      </Visible>

      {/* =================================================================== */}
      {/* PANEL 4: TESTS (scenarios, data files, recent runs)                 */}
      {/* =================================================================== */}
      <Visible
        when={ws.sidebarSection() === "testing"}
        testID="sidebar-panel-testing"
        class="flex-col flex-1"
      >
        <TestingSidebar />
      </Visible>

      {/* =================================================================== */}
      {/* PANEL 2: HISTORY                                                    */}
      {/* =================================================================== */}
      <Visible
        when={ws.sidebarSection() === "history"}
        testID="sidebar-panel-history"
        class="flex-col flex-1"
      >
        <View class="flex-row items-center justify-between px-2.5 py-1.5 border-b border-border/60">
          <Text class="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
            {`${t("sidebar.history.title")} (${ws.history().length})`}
          </Text>
          <AppButton
            testID="history-clear-btn"
            label={t("sidebar.history.clear")}
            variant="danger"
            size="xs"
            disabled={ws.history().length === 0}
            onPress={() => {
              ws.clearHistory();
              ws.showToast(t("sidebar.historyCleared"), "info");
            }}
          />
        </View>

        <View
          testID="history-empty-state"
          class={
            filteredHistory().length === 0
              ? "flex-1 items-center justify-center p-5 gap-1.5"
              : "hidden"
          }
        >
          <Text class="text-xs font-semibold text-foreground text-center">
            {ws.history().length === 0
              ? t("sidebar.history.empty")
              : t("sidebar.history.emptyMatching")}
          </Text>
          <Text class="text-[11px] text-muted-foreground text-center">
            {ws.history().length === 0
              ? t("sidebar.sendARequestToRecordIt")
              : t("sidebar.tryADifferentFilterQuery")}
          </Text>
        </View>

        <List
          testID="history-list"
          bounces={false}
          each={filteredHistory()}
          keyExtractor={(h) => h.id}
          class={filteredHistory().length > 0 ? "flex-1" : "hidden"}
          contentClass="p-1.5 gap-1"
        >
          {(entry, index) => {
            const statusClasses = () => {
              const s = entry().status;
              if (s === null) {
                return {
                  bg: "bg-rose-500/15 border-rose-500/40",
                  text: "text-rose-400",
                };
              }
              return statusBadgeClasses(s);
            };

            return (
              <View class="flex-row items-center rounded border border-border/60 bg-card/60 hover:bg-sidebar-accent pr-1">
                <Button
                  testID={`history-item-${index()}`}
                  accessibilityLabel={`Replay ${entry().method} ${entry().url}`}
                  onPress={() => void openHistory(entry())}
                  class="flex-col flex-1 px-2 py-1.5 gap-1"
                >
                  <View class="flex-row items-center justify-between gap-1.5">
                    <View class="flex-row items-center gap-1.5">
                      <MethodBadge method={entry().method} compact />
                      <View
                        class={`rounded border px-1 py-0.5 ${statusClasses().bg}`}
                      >
                        <Text
                          class={`font-mono text-[10px] font-semibold ${statusClasses().text}`}
                        >
                          {entry().status !== null
                            ? String(entry().status)
                            : "ERR"}
                        </Text>
                      </View>
                      <Text class="text-[10px] font-mono text-muted-foreground">
                        {`${entry().elapsedMs}ms`}
                      </Text>
                    </View>
                    <Text class="text-[10px] text-muted-foreground">
                      {formatRelativeTimeLocalized(entry().timestamp)}
                    </Text>
                  </View>
                  <Text class="text-[11px] font-mono text-sidebar-foreground line-clamp-1">
                    {formatShortUrl(entry().url, t("common.noUrl"))}
                  </Text>
                </Button>

                <Button
                  testID={`history-del-${index()}`}
                  accessibilityLabel={t("sidebar.deleteHistoryItem")}
                  tooltip={<TextTooltip text={t("sidebar.removeFromHistory")} />}
                  onPress={() => ws.deleteHistoryEntry(entry().id)}
                  class="w-6 h-6 items-center justify-center rounded hover:bg-destructive/20"
                >
                  <Text class="text-xs text-muted-foreground">×</Text>
                </Button>
              </View>
            );
          }}
        </List>
      </Visible>

      {/* =================================================================== */}
      {/* PANEL 3: ENVIRONMENTS                                               */}
      {/* =================================================================== */}
      <Visible
        when={ws.sidebarSection() === "environments"}
        testID="sidebar-panel-environments"
        class="flex-col flex-1"
      >
        {/* Top sub-panel: Environment List */}
        <View class="flex-col flex-[2] min-h-[120px] border-b border-border">
          <View class="flex-row items-center justify-between px-2.5 py-1.5 border-b border-border/60">
            <Text class="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
              {t("sidebar.envs.title")}
            </Text>
            <AppButton
              testID="env-new-btn"
              label={t("common.new")}
              variant="secondary"
              size="xs"
              onPress={promptNewEnvironment}
            />
          </View>

          {/* Pinned Globals selector */}
          <View class="px-1.5 pt-1.5">
            <Button
              testID="env-select-globals"
              accessibilityLabel={t("sidebar.editGlobalVariables")}
              onPress={() => selectedEnvId.set(GLOBALS_TARGET_ID)}
              class={`flex-row items-center justify-between rounded border px-2 py-1.5 ${
                isEditingGlobals()
                  ? "bg-card border-primary/50"
                  : "bg-card/50 border-border/60 hover:bg-sidebar-accent"
              }`}
            >
              <View class="flex-row items-center gap-1.5">
                <Text class="text-[10px] font-mono font-bold text-sky-400">
                  G
                </Text>
                <Text class="text-xs font-semibold text-foreground">
                  {t("sidebar.envs.globals")}
                </Text>
              </View>
              <Text class="text-[10px] font-mono text-muted-foreground">
                {String(ws.globals().length)}
              </Text>
            </Button>
          </View>

          <View
            testID="env-empty-state"
            class={
              filteredEnvs().length === 0
                ? "flex-1 items-center justify-center p-4 gap-1.5"
                : "hidden"
            }
          >
            <Text class="text-xs font-semibold text-foreground text-center">
              {ws.environments().length === 0
                ? t("sidebar.noEnvironments")
                : t("sidebar.noMatchingEnvironments")}
            </Text>
            <View class={ws.environments().length === 0 ? "pt-1" : "hidden"}>
              <AppButton
                label={t("sidebar.createEnvironment")}
                variant="primary"
                size="xs"
                onPress={promptNewEnvironment}
              />
            </View>
          </View>

          <List
            testID="env-list"
            bounces={false}
            each={filteredEnvs()}
            keyExtractor={(e) => e.id}
            class={filteredEnvs().length > 0 ? "flex-1" : "hidden"}
            contentClass="p-1.5 gap-1"
          >
            {(env, index) => {
              const isActive = () => ws.activeEnvId() === env().id;
              const isSelected = () => selectedEnv()?.id === env().id;

              return (
                <View
                  class={`flex-row items-center rounded border px-1.5 py-1 gap-1 ${
                    isSelected()
                      ? "bg-card border-primary/50"
                      : "bg-card/40 border-border/50 hover:bg-sidebar-accent"
                  }`}
                >
                  <Button
                    testID={`env-select-${index()}`}
                    accessibilityLabel={`Edit environment ${env().name}`}
                    onPress={() => selectedEnvId.set(env().id)}
                    class="flex-row items-center gap-1.5 flex-1 py-0.5"
                  >
                    <View
                      class={
                        isActive()
                          ? "w-2 h-2 rounded-full bg-emerald-400"
                          : "w-2 h-2 rounded-full bg-muted-foreground/30"
                      }
                    />
                    <Text class="text-xs font-medium text-foreground flex-1 line-clamp-1">
                      {env().name}
                    </Text>
                    <Text class="text-[10px] font-mono text-muted-foreground">
                      {String(env().variables.length)}
                    </Text>
                  </Button>

                  <Button
                    testID={`env-activate-${index()}`}
                    accessibilityLabel={
                      isActive()
                        ? `Deactivate ${env().name}`
                        : `Activate ${env().name}`
                    }
                    onPress={() => {
                      const nextId = isActive() ? null : env().id;
                      ws.setActiveEnvId(nextId);
                      selectedEnvId.set(env().id);
                      ws.showToast(
                        nextId
                          ? t("sidebar.activatedName", { name: env().name })
                          : t("sidebar.deactivatedEnvironment"),
                        "info",
                      );
                    }}
                    class={`rounded px-1.5 py-0.5 border ${
                      isActive()
                        ? "bg-emerald-500/20 border-emerald-500/50"
                        : "bg-secondary border-border hover:bg-accent"
                    }`}
                  >
                    <Text
                      class={`text-[10px] font-semibold ${
                        isActive() ? "text-emerald-400" : "text-muted-foreground"
                      }`}
                    >
                      {isActive() ? t("sidebar.envs.active") : t("sidebar.use")}
                    </Text>
                  </Button>

                  <Button
                    testID={`env-rename-${index()}`}
                    accessibilityLabel={`Rename ${env().name}`}
                    tooltip={<TextTooltip text={t("sidebar.envs.renameTitle")} />}
                    onPress={() => promptRenameEnvironment(env())}
                    class="w-5 h-5 items-center justify-center rounded hover:bg-accent"
                  >
                    <Text class="text-[11px] text-muted-foreground">✎</Text>
                  </Button>

                  <Button
                    testID={`env-delete-${index()}`}
                    accessibilityLabel={`Delete ${env().name}`}
                    tooltip={<TextTooltip text={t("sidebar.deleteEnvironment")} />}
                    onPress={() => {
                      const deletedName = env().name;
                      ws.deleteEnvironment(env().id);
                      ws.showToast(
                        t("sidebar.deletedDeletedname", { deletedName }),
                        "info",
                      );
                    }}
                    class="w-5 h-5 items-center justify-center rounded hover:bg-destructive/20"
                  >
                    <Text class="text-xs text-muted-foreground">×</Text>
                  </Button>
                </View>
              );
            }}
          </List>
        </View>

        {/* Bottom sub-panel: Inline Variable Editor */}
        <View class="flex-col flex-[3] min-h-[180px]">
          <View class="flex-row items-center justify-between px-2.5 py-1.5 border-b border-border/60 bg-card/30">
            <View class="flex-row items-center gap-1.5 flex-1">
              <Text class="text-[11px] font-semibold text-foreground line-clamp-1">
                {isEditingGlobals()
                  ? t("sidebar.envs.globalVariables")
                  : selectedEnv()
                    ? t("sidebar.nameVariables", { name: selectedEnv()!.name })
                    : t("sidebar.envs.variablesTitle")}
              </Text>
            </View>
            <AppButton
              testID="env-add-var-btn"
              label={t("sidebar.var")}
              variant="secondary"
              size="xs"
              disabled={!isEditingGlobals() && !selectedEnv()}
              onPress={addVariableToSelectedEnv}
            />
          </View>

          <View
            testID="env-vars-empty-state"
            class={
              (!isEditingGlobals() && !selectedEnv()) ||
              visibleEnvVars().length === 0
                ? "flex-1 items-center justify-center p-4 gap-1"
                : "hidden"
            }
          >
            <Text class="text-xs text-muted-foreground text-center">
              {!isEditingGlobals() && !selectedEnv()
                ? t("sidebar.selectOrCreateAnEnvironmentTo")
                : t("sidebar.noVariablesYetClickVarTo")}
            </Text>
          </View>

          <List
            testID="env-vars-list"
            bounces={false}
            each={visibleEnvVars()}
            keyExtractor={(v) => v.id}
            class={
              (isEditingGlobals() || Boolean(selectedEnv())) &&
              visibleEnvVars().length > 0
                ? "flex-1"
                : "hidden"
            }
            contentClass="p-1.5 gap-1.5"
          >
            {(variable, index) => (
              <View class="flex-col rounded border border-border/70 bg-card/70 p-1.5 gap-1">
                {/* Line 1: Enabled checkbox + Key input + Secret toggle + Delete */}
                <View class="flex-row items-center gap-1.5">
                  <Checkbox
                    testID={`env-var-check-${index()}`}
                    checked={variable().enabled}
                    onChange={({ checked }) =>
                      updateEnvVar(variable().id, { enabled: checked })
                    }
                    accessibilityLabel={`Toggle variable ${variable().key || "unnamed"}`}
                    indicatorClass="w-4 h-4 rounded border border-input bg-background items-center justify-center checked:bg-primary checked:border-primary"
                    indicator={
                      <Text
                        class={
                          variable().enabled
                            ? "text-[10px] font-bold text-primary-foreground"
                            : "text-[10px] opacity-0"
                        }
                      >
                        ✓
                      </Text>
                    }
                  />
                  <Input
                    testID={`env-var-key-${index()}`}
                    value={variable().key}
                    placeholder={t("sidebar.text")}
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={({ value }) =>
                      updateEnvVar(variable().id, { key: value })
                    }
                    class="flex-1 rounded border border-input bg-background px-1.5 py-0.5 text-[11px] font-mono font-semibold text-amber-400"
                  />
                  <Button
                    testID={`env-var-secret-${index()}`}
                    accessibilityLabel={
                      variable().secret
                        ? t("sidebar.unmaskSecretValue")
                        : t("sidebar.maskAsSecret")
                    }
                    tooltip={
                      <TextTooltip
                        text={
                          variable().secret
                            ? t("sidebar.secretMaskedClickToShow")
                            : t("sidebar.plaintextClickToMask")
                        }
                      />
                    }
                    onPress={() =>
                      updateEnvVar(variable().id, {
                        secret: !variable().secret,
                      })
                    }
                    class={`rounded border px-1.5 py-0.5 ${
                      variable().secret
                        ? "bg-amber-500/20 border-amber-500/50"
                        : "bg-secondary border-border hover:bg-accent"
                    }`}
                  >
                    <Text
                      class={`text-[10px] font-mono font-semibold ${
                        variable().secret
                          ? "text-amber-400"
                          : "text-muted-foreground"
                      }`}
                    >
                      {variable().secret ? "•••" : "abc"}
                    </Text>
                  </Button>
                  <Button
                    testID={`env-var-del-${index()}`}
                    accessibilityLabel={t("sidebar.deleteVariable")}
                    tooltip={<TextTooltip text={t("sidebar.deleteVariable")} />}
                    onPress={() => deleteEnvVar(variable().id)}
                    class="w-5 h-5 items-center justify-center rounded hover:bg-destructive/20"
                  >
                    <Text class="text-xs text-muted-foreground">×</Text>
                  </Button>
                </View>

                {/* Line 2: Value input (masked when secret === true) */}
                <Input
                  testID={`env-var-value-${index()}`}
                  value={variable().value}
                  masked={variable().secret}
                  placeholder={t("common.value")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  onChange={({ value }) =>
                    updateEnvVar(variable().id, { value })
                  }
                  class="rounded border border-input bg-background px-1.5 py-0.5 text-[11px] font-mono text-foreground"
                />
              </View>
            )}
          </List>
        </View>
      </Visible>
    </View>
  );
}
