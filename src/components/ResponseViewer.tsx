/**
 * ResponseViewer pane for Rustman.
 *
 * CRITICAL NSH 0.8.1 + macOS 13.7.8 constraints obeyed strictly:
 * - Never uses <Editor>, <Select>, <Tabs indicatorClass>, transition-*, animate-*.
 * - Never unmounts views via <If> on interactive toggles: uses <Visible> and `hidden`.
 * - Colorized JSON Pretty viewer uses `tokenizeJson` nested `<Text>` spans inside
 *   `<Scroll><View selectable>` (never `<Text selectable>`).
 * - Uses `<List>` (recycled cells) for Headers and Cookies tables.
 */

import { Clipboard, computed, keymap, List, Scroll, signal, Text, View } from "nsh";
import type { InputRef, ListRef } from "nsh";
import { Button, Tab, Tabs } from "nsh/base";
import {
  buildStructuredDocument,
  collectAncestorFoldIds,
  computeVisibleLines,
  formatBodyPretty,
  formatByteSize,
  formatDuration,
  formatScriptSourceLabel,
  interpolateString,
  searchStructuredDocument,
  upsertCookieRows,
} from "../engine";
import type { BodySearchResult, StructuredDocument } from "../engine";
import { useWorkspace } from "../types/contracts";
import type { RequestErrorKind } from "../types/models";
import { createKeyValueRow } from "../types/models";
import {
  StructuredBodyList,
  StructuredBodySearchBar,
} from "./StructuredBodyViewer";
import { AppButton, EmptyState, StatusBadge, Visible } from "./ui";

interface TabBodyViewState {
  responseStamp: number;
  foldedIds: string[];
  searchOpen: boolean;
  searchQuery: string;
  caseSensitive: boolean;
  activeMatchIndex: number;
}

const EMPTY_DOC: StructuredDocument = {
  language: "json",
  lines: [],
  foldableIds: [],
  lineIndexByFoldId: {},
  maxLineChars: 0,
};

const EMPTY_SEARCH: BodySearchResult = {
  query: "",
  caseSensitive: false,
  matches: [],
  matchesByLine: {},
  truncated: false,
};

function defaultTabBodyViewState(responseStamp: number): TabBodyViewState {
  return {
    responseStamp,
    foldedIds: [],
    searchOpen: false,
    searchQuery: "",
    caseSensitive: false,
    activeMatchIndex: 0,
  };
}

function errorKindLabel(kind: RequestErrorKind | undefined): string {
  switch (kind) {
    case "timeout":
      return "Request Timed Out";
    case "aborted":
      return "Request Cancelled";
    case "invalid_url":
      return "Invalid URL";
    case "network":
      return "Network Error";
    default:
      return "Request Failed";
  }
}

export function ResponseViewer() {
  const ws = useWorkspace();
  const tab = () => ws.activeTab();
  // `activeTab()` is a new object on every draft edit; memoizing the response
  // keeps the pretty-print / structured-document work from re-running unless
  // the response itself changed.
  const resp = computed(() => tab().response);
  const err = computed(() => tab().error);

  const hasResponse = computed(
    () => !tab().loading && !err() && Boolean(resp()),
  );

  const activeRequestPreview = computed(() => {
    const d = tab().draft;
    const resolved = interpolateString(d.url, ws.resolvedVariablesForActiveTab(), {
      resolveDynamic: false,
    });
    return `${d.method} ${resolved || "(no URL)"}`;
  });

  const testResults = computed(() => tab().testResults ?? []);
  const scriptErrors = computed(() => tab().scriptErrors ?? []);
  const passedTestsCount = computed(
    () => testResults().filter((t) => t.passed).length,
  );
  const failedTestsCount = computed(
    () => testResults().filter((t) => !t.passed).length,
  );
  const testsBadgeText = computed(() => {
    const total = testResults().length;
    const errCount = scriptErrors().length;
    if (total === 0 && errCount === 0) return "";
    if (total === 0 && errCount > 0) return `${errCount}!`;
    if (errCount > 0) return `${passedTestsCount()}/${total}·!`;
    return `${passedTestsCount()}/${total}`;
  });
  const testsBadgeIsError = computed(
    () => failedTestsCount() > 0 || scriptErrors().length > 0,
  );

  const prettyResult = computed(() => {
    const r = resp();
    if (!r) return { text: "", language: "text" as const };
    return formatBodyPretty(r.bodyText, r.contentType);
  });

  const isStructuredPretty = computed(() => {
    const r = resp();
    if (!r) return false;
    const pretty = prettyResult();
    return (
      pretty.text.trim().length > 0 &&
      (pretty.language === "json" || pretty.language === "xml")
    );
  });

  const structuredDoc = computed<StructuredDocument>(() => {
    if (!isStructuredPretty()) return EMPTY_DOC;
    const pretty = prettyResult();
    if (pretty.language === "json") {
      return buildStructuredDocument("json", pretty.text);
    }
    if (pretty.language === "xml") {
      return buildStructuredDocument("xml", resp()?.bodyText ?? pretty.text);
    }
    return EMPTY_DOC;
  });

  const viewStateByTab = signal<Record<string, TabBodyViewState>>({});
  let searchInputRef: InputRef | null = null;
  let wrappedListRef: ListRef | null = null;
  let nowrapListRef: ListRef | null = null;

  const activeViewState = computed<TabBodyViewState>(() => {
    const tabId = tab().id;
    const stamp = resp()?.timestamp ?? 0;
    const saved = viewStateByTab()[tabId];
    if (!saved) return defaultTabBodyViewState(stamp);
    if (saved.responseStamp !== stamp) {
      return {
        ...saved,
        responseStamp: stamp,
        foldedIds: [],
        activeMatchIndex: 0,
      };
    }
    return saved;
  });

  function updateActiveViewState(
    updater: (prev: TabBodyViewState) => TabBodyViewState,
  ): void {
    const tabId = tab().id;
    const current = activeViewState();
    const next = updater(current);
    viewStateByTab.update((map) => ({ ...map, [tabId]: next }));
  }

  const foldedIdSet = computed<ReadonlySet<string>>(
    () => new Set(activeViewState().foldedIds),
  );

  const searchResult = computed<BodySearchResult>(() => {
    const doc = structuredDoc();
    const vs = activeViewState();
    if (!isStructuredPretty() || !vs.searchQuery) return EMPTY_SEARCH;
    return searchStructuredDocument(doc, vs.searchQuery, vs.caseSensitive);
  });

  const clampedActiveMatchIndex = computed<number>(() => {
    const total = searchResult().matches.length;
    if (total === 0) return 0;
    const raw = activeViewState().activeMatchIndex;
    return Math.max(0, Math.min(raw, total - 1));
  });

  const activeMatchLineIndex = computed<number>(() => {
    const matches = searchResult().matches;
    if (matches.length === 0) return -1;
    return matches[clampedActiveMatchIndex()]?.lineIndex ?? -1;
  });

  const visibleStructuredRows = computed(() => {
    if (!isStructuredPretty()) return [];
    return computeVisibleLines(structuredDoc(), foldedIdSet(), searchResult());
  });

  const hasFoldableNodes = computed(
    () => isStructuredPretty() && structuredDoc().foldableIds.length > 0,
  );

  const canShowStructuredTools = computed(
    () => isStructuredPretty() && tab().activeResponseTab === "pretty",
  );

  function scrollToStructuredLine(lineIndex: number): void {
    if (lineIndex < 0) return;
    setTimeout(() => {
      const rows = visibleStructuredRows();
      const rowIdx = rows.findIndex((r) => r.lineIndex === lineIndex);
      if (rowIdx < 0) return;
      const list = ws.responseWordWrap() ? wrappedListRef : nowrapListRef;
      list?.scrollToIndex({ index: rowIdx, animated: false, viewPosition: 0.5 });
    }, 0);
  }

  function revealMatchAndScroll(matchIdx: number, result: BodySearchResult): void {
    const total = result.matches.length;
    if (total === 0) return;
    const wrappedIdx = ((matchIdx % total) + total) % total;
    const targetMatch = result.matches[wrappedIdx];
    const doc = structuredDoc();
    const ancestors = collectAncestorFoldIds(doc, targetMatch.lineIndex);
    const ancestorSet = new Set(ancestors);

    updateActiveViewState((prev) => ({
      ...prev,
      activeMatchIndex: wrappedIdx,
      foldedIds:
        ancestors.length > 0
          ? prev.foldedIds.filter((id) => !ancestorSet.has(id))
          : prev.foldedIds,
    }));

    scrollToStructuredLine(targetMatch.lineIndex);
  }

  function handleToggleFold(foldId: string): void {
    updateActiveViewState((prev) => {
      const exists = prev.foldedIds.includes(foldId);
      return {
        ...prev,
        foldedIds: exists
          ? prev.foldedIds.filter((id) => id !== foldId)
          : [...prev.foldedIds, foldId],
      };
    });
  }

  function handleFoldAll(): void {
    const allIds = structuredDoc().foldableIds;
    if (allIds.length === 0) return;
    updateActiveViewState((prev) => ({ ...prev, foldedIds: [...allIds] }));
  }

  function handleUnfoldAll(): void {
    updateActiveViewState((prev) => ({ ...prev, foldedIds: [] }));
  }

  function handleOpenSearch(): void {
    updateActiveViewState((prev) => ({ ...prev, searchOpen: true }));
    setTimeout(() => {
      searchInputRef?.focus();
    }, 0);
  }

  function handleToggleSearch(): void {
    if (activeViewState().searchOpen) {
      updateActiveViewState((prev) => ({ ...prev, searchOpen: false }));
    } else {
      handleOpenSearch();
    }
  }

  function handleSearchQueryChange(value: string): void {
    const doc = structuredDoc();
    const caseSensitive = activeViewState().caseSensitive;
    const nextResult = value
      ? searchStructuredDocument(doc, value, caseSensitive)
      : EMPTY_SEARCH;

    if (nextResult.matches.length > 0) {
      const firstLine = nextResult.matches[0].lineIndex;
      const ancestors = collectAncestorFoldIds(doc, firstLine);
      const ancestorSet = new Set(ancestors);
      updateActiveViewState((prev) => ({
        ...prev,
        searchQuery: value,
        activeMatchIndex: 0,
        foldedIds:
          ancestors.length > 0
            ? prev.foldedIds.filter((id) => !ancestorSet.has(id))
            : prev.foldedIds,
      }));
      scrollToStructuredLine(firstLine);
    } else {
      updateActiveViewState((prev) => ({
        ...prev,
        searchQuery: value,
        activeMatchIndex: 0,
      }));
    }
  }

  function handleToggleCaseSensitive(): void {
    const doc = structuredDoc();
    const nextCase = !activeViewState().caseSensitive;
    const query = activeViewState().searchQuery;
    const nextResult = query
      ? searchStructuredDocument(doc, query, nextCase)
      : EMPTY_SEARCH;

    if (nextResult.matches.length > 0) {
      const firstLine = nextResult.matches[0].lineIndex;
      const ancestors = collectAncestorFoldIds(doc, firstLine);
      const ancestorSet = new Set(ancestors);
      updateActiveViewState((prev) => ({
        ...prev,
        caseSensitive: nextCase,
        activeMatchIndex: 0,
        foldedIds:
          ancestors.length > 0
            ? prev.foldedIds.filter((id) => !ancestorSet.has(id))
            : prev.foldedIds,
      }));
      scrollToStructuredLine(firstLine);
    } else {
      updateActiveViewState((prev) => ({
        ...prev,
        caseSensitive: nextCase,
        activeMatchIndex: 0,
      }));
    }
  }

  function handleNextMatch(): void {
    const res = searchResult();
    if (res.matches.length === 0) return;
    revealMatchAndScroll(clampedActiveMatchIndex() + 1, res);
  }

  function handlePrevMatch(): void {
    const res = searchResult();
    if (res.matches.length === 0) return;
    revealMatchAndScroll(clampedActiveMatchIndex() - 1, res);
  }

  function handleCloseSearch(): void {
    updateActiveViewState((prev) => ({
      ...prev,
      searchOpen: false,
      searchQuery: "",
      activeMatchIndex: 0,
    }));
  }

  // Response body search keyboard shortcuts
  keymap.bind(
    {
      "mod+f": () => {
        if (hasResponse() && canShowStructuredTools()) {
          handleOpenSearch();
        }
      },
      "mod+g": () => {
        if (
          hasResponse() &&
          canShowStructuredTools() &&
          activeViewState().searchOpen
        ) {
          handleNextMatch();
        }
      },
      "mod+shift+g": () => {
        if (
          hasResponse() &&
          canShowStructuredTools() &&
          activeViewState().searchOpen
        ) {
          handlePrevMatch();
        }
      },
    },
    { when: "always" },
  );

  const plainPrettyText = computed(() => {
    const pretty = prettyResult();
    return pretty.text || "(Empty response body)";
  });

  // Hidden panes stay mounted; only the visible one carries the (possibly
  // huge) body text, so tab switches don't push it into every hidden view.
  const rawBodyText = computed(
    () => resp()?.bodyText || "(Empty response body)",
  );
  const bodyPaneText = (
    pane: "pretty" | "raw",
    wrapped: boolean,
    text: () => string,
  ): string => {
    if (!hasResponse() || tab().activeResponseTab !== pane) return "";
    if (ws.responseWordWrap() !== wrapped) return "";
    if (pane === "pretty" && isStructuredPretty()) return "";
    return text();
  };

  const headersList = computed(() => resp()?.headers ?? []);
  const cookiesList = computed(() => resp()?.cookies ?? []);

  const shortContentType = computed(() => {
    const ct = resp()?.contentType ?? "";
    return ct.split(";")[0]?.trim() || "";
  });

  const isBodyTab = computed(
    () =>
      tab().activeResponseTab === "pretty" ||
      tab().activeResponseTab === "raw",
  );

  async function handleCopyBody() {
    const r = resp();
    if (!r) return;
    const text =
      tab().activeResponseTab === "pretty" ? prettyResult().text : r.bodyText;
    try {
      await Clipboard.writeText(text);
      ws.showToast("Response body copied to clipboard", "success");
    } catch {
      ws.showToast("Failed to copy response body", "error");
    }
  }

  async function handleCopyHeaders() {
    const list = headersList();
    if (list.length === 0) {
      ws.showToast("No headers to copy", "info");
      return;
    }
    const text = list.map((h) => `${h.name}: ${h.value}`).join("\n");
    try {
      await Clipboard.writeText(text);
      ws.showToast(`Copied ${list.length} headers to clipboard`, "success");
    } catch {
      ws.showToast("Failed to copy headers", "error");
    }
  }

  async function handleCopySingleHeader(name: string, value: string) {
    try {
      await Clipboard.writeText(`${name}: ${value}`);
      ws.showToast(`Copied ${name}`, "success");
    } catch {
      ws.showToast("Failed to copy header", "error");
    }
  }

  function handleApplyCookiesToRequest() {
    const list = cookiesList();
    if (list.length === 0) {
      ws.showToast("No response cookies to apply", "info");
      return;
    }
    const incoming = list
      .filter((c) => c.name.trim().length > 0)
      .map((c) => createKeyValueRow(c.name, c.value, true));
    if (incoming.length === 0) {
      ws.showToast("No valid response cookies to apply", "info");
      return;
    }
    ws.updateActiveDraft((d) => ({
      ...d,
      cookies: upsertCookieRows(d.cookies, incoming),
    }));
    ws.showToast(
      `Applied ${incoming.length} cookie${incoming.length === 1 ? "" : "s"} to request`,
      "success",
    );
  }

  return (
    <View
      testID="response-viewer"
      class="flex-col flex-1 bg-background border-t border-border px-3 pt-2 pb-2.5 gap-2"
    >
      {/* Top Bar: Tabs (when response present) / Label + Status / Latency / Size */}
      <View class="flex-row items-center justify-between border-b border-border gap-2">
        <View class="flex-row items-center">
          {/* Static label when empty/loading/error */}
          <View class={!hasResponse() ? "pb-2" : "hidden"}>
            <Text class="text-xs font-semibold text-muted-foreground uppercase">
              Response
            </Text>
          </View>

          {/* Response Sub-Tabs (persistent, hidden when no response) */}
          <View class={hasResponse() ? "flex-row items-center" : "hidden"}>
            <Tabs
              orientation="horizontal"
              accessibilityLabel="Response views"
              class="flex-row items-center gap-4"
            >
              <Tab
                testID="res-tab-pretty"
                selected={tab().activeResponseTab === "pretty"}
                onPress={() => ws.setActiveResponseSubTab("pretty")}
                class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
              >
                <Text
                  class={`text-xs font-medium ${
                    tab().activeResponseTab === "pretty"
                      ? "text-foreground"
                      : "text-muted-foreground"
                  }`}
                >
                  Pretty
                </Text>
              </Tab>

              <Tab
                testID="res-tab-raw"
                selected={tab().activeResponseTab === "raw"}
                onPress={() => ws.setActiveResponseSubTab("raw")}
                class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
              >
                <Text
                  class={`text-xs font-medium ${
                    tab().activeResponseTab === "raw"
                      ? "text-foreground"
                      : "text-muted-foreground"
                  }`}
                >
                  Raw
                </Text>
              </Tab>

              <Tab
                testID="res-tab-headers"
                selected={tab().activeResponseTab === "headers"}
                onPress={() => ws.setActiveResponseSubTab("headers")}
                class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
              >
                <Text
                  class={`text-xs font-medium ${
                    tab().activeResponseTab === "headers"
                      ? "text-foreground"
                      : "text-muted-foreground"
                  }`}
                >
                  Headers
                </Text>
                <View
                  testID="res-tab-headers-badge"
                  class={
                    headersList().length > 0
                      ? "rounded-full bg-secondary px-1.5 py-0.5"
                      : "hidden"
                  }
                >
                  <Text class="text-[10px] font-mono text-muted-foreground">
                    {String(headersList().length)}
                  </Text>
                </View>
              </Tab>

              <Tab
                testID="res-tab-cookies"
                selected={tab().activeResponseTab === "cookies"}
                onPress={() => ws.setActiveResponseSubTab("cookies")}
                class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
              >
                <Text
                  class={`text-xs font-medium ${
                    tab().activeResponseTab === "cookies"
                      ? "text-foreground"
                      : "text-muted-foreground"
                  }`}
                >
                  Cookies
                </Text>
                <View
                  testID="res-tab-cookies-badge"
                  class={
                    cookiesList().length > 0
                      ? "rounded-full bg-secondary px-1.5 py-0.5"
                      : "hidden"
                  }
                >
                  <Text class="text-[10px] font-mono text-muted-foreground">
                    {String(cookiesList().length)}
                  </Text>
                </View>
              </Tab>

              <Tab
                testID="res-tab-tests"
                selected={tab().activeResponseTab === "tests"}
                onPress={() => ws.setActiveResponseSubTab("tests")}
                class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
              >
                <Text
                  class={`text-xs font-medium ${
                    tab().activeResponseTab === "tests"
                      ? "text-foreground"
                      : "text-muted-foreground"
                  }`}
                >
                  Test Results
                </Text>
                <View
                  testID="res-tab-tests-badge"
                  class={
                    testsBadgeText()
                      ? `rounded-full px-1.5 py-0.5 ${
                          testsBadgeIsError()
                            ? "bg-rose-500/20"
                            : "bg-emerald-500/20"
                        }`
                      : "hidden"
                  }
                >
                  <Text
                    class={`text-[10px] font-mono font-semibold ${
                      testsBadgeIsError()
                        ? "text-rose-400"
                        : "text-emerald-400"
                    }`}
                  >
                    {testsBadgeText()}
                  </Text>
                </View>
              </Tab>
            </Tabs>
          </View>
        </View>

        {/* Status + Latency + Size Metadata Badges */}
        <View
          testID="res-meta-bar"
          class={hasResponse() ? "flex-row items-center gap-1.5 pb-1.5" : "hidden"}
        >
          <View
            testID="res-meta-redirected"
            class={
              resp()?.redirected
                ? "rounded border border-sky-500/30 bg-sky-500/15 px-1.5 py-0.5"
                : "hidden"
            }
          >
            <Text class="font-mono text-[10px] font-semibold text-sky-400">
              Redirected
            </Text>
          </View>

          <StatusBadge
            status={resp()?.status ?? 0}
            statusText={resp()?.statusText ?? ""}
          />

          <View
            testID="res-meta-time"
            class="flex-row items-center rounded border border-border bg-muted/60 px-2 py-0.5"
          >
            <Text class="font-mono text-[11px] text-foreground">
              {formatDuration(resp()?.elapsedMs ?? 0)}
            </Text>
          </View>

          <View
            testID="res-meta-size"
            class="flex-row items-center rounded border border-border bg-muted/60 px-2 py-0.5"
          >
            <Text class="font-mono text-[11px] text-foreground">
              {formatByteSize(resp()?.sizeBytes ?? 0)}
            </Text>
          </View>
        </View>
      </View>

      {/* Secondary Action Toolbar (when response present) */}
      <View
        class={
          hasResponse()
            ? "flex-row items-center justify-between gap-2"
            : "hidden"
        }
      >
        <View class="flex-row items-center gap-2">
          <View class="rounded border border-border bg-muted/50 px-1.5 py-0.5">
            <Text
              testID="res-lang-badge"
              class="font-mono text-[10px] font-semibold text-muted-foreground uppercase"
            >
              {prettyResult().language}
            </Text>
          </View>
          <Text
            class={
              shortContentType()
                ? "text-[11px] font-mono text-muted-foreground max-w-[240px] line-clamp-1"
                : "hidden"
            }
          >
            {shortContentType()}
          </Text>
          <Text
            testID="res-final-url"
            class={
              resp()?.redirected && resp()?.finalUrl
                ? "text-[11px] font-mono text-sky-400 max-w-[260px] line-clamp-1"
                : "hidden"
            }
          >
            {`→ ${resp()?.finalUrl ?? ""}`}
          </Text>
        </View>

        <View class="flex-row items-center gap-1.5">
          <View
            class={
              canShowStructuredTools()
                ? "flex-row items-center gap-1.5"
                : "hidden"
            }
          >
            <View
              class={
                hasFoldableNodes() ? "flex-row items-center gap-1" : "hidden"
              }
            >
              <AppButton
                testID="res-fold-all-btn"
                label="Fold All"
                variant="ghost"
                size="xs"
                onPress={handleFoldAll}
              />
              <AppButton
                testID="res-unfold-all-btn"
                label="Unfold All"
                variant="ghost"
                size="xs"
                disabled={activeViewState().foldedIds.length === 0}
                onPress={handleUnfoldAll}
              />
            </View>
            <AppButton
              testID="res-search-toggle-btn"
              label={
                activeViewState().searchOpen && activeViewState().searchQuery
                  ? `Search (${searchResult().matches.length})`
                  : "Search"
              }
              variant="ghost"
              size="xs"
              selected={activeViewState().searchOpen}
              onPress={handleToggleSearch}
            />
          </View>

          <View class={isBodyTab() ? "flex-row items-center gap-1.5" : "hidden"}>
            <AppButton
              testID="res-wordwrap-btn"
              label={ws.responseWordWrap() ? "Wrap: On" : "Wrap: Off"}
              variant="ghost"
              size="xs"
              selected={ws.responseWordWrap()}
              onPress={() => ws.toggleResponseWordWrap()}
            />
            <AppButton
              testID="res-copy-body-btn"
              label="Copy Body"
              variant="secondary"
              size="xs"
              onPress={() => void handleCopyBody()}
            />
          </View>

          <View
            class={
              tab().activeResponseTab === "headers"
                ? "flex-row items-center"
                : "hidden"
            }
          >
            <AppButton
              testID="res-copy-headers-btn"
              label="Copy Headers"
              variant="secondary"
              size="xs"
              onPress={() => void handleCopyHeaders()}
            />
          </View>

          <View
            class={
              tab().activeResponseTab === "cookies" && cookiesList().length > 0
                ? "flex-row items-center"
                : "hidden"
            }
          >
            <AppButton
              testID="res-apply-cookies-btn"
              label="Use in Request"
              variant="secondary"
              size="xs"
              onPress={handleApplyCookiesToRequest}
            />
          </View>
        </View>
      </View>

      {/* State 1: Loading */}
      <Visible when={tab().loading} testID="res-state-loading">
        <EmptyState
          title="Sending request…"
          subtitle={activeRequestPreview()}
          action={
            <AppButton
              testID="res-cancel-btn"
              label="Cancel Request"
              variant="danger"
              size="sm"
              onPress={() => ws.cancelActiveRequest()}
            />
          }
        />
      </Visible>

      {/* State 2: Error */}
      <Visible
        when={!tab().loading && Boolean(err())}
        testID="res-state-error"
        class="flex-1 items-center justify-center p-4"
      >
        <View class="flex-col w-full max-w-[540px] rounded-(--radius) border border-destructive/40 bg-destructive/10 p-4 gap-2">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs font-bold text-rose-400 uppercase">
              {errorKindLabel(err()?.kind)}
            </Text>
            <Text class="text-[11px] font-mono text-muted-foreground">
              {formatDuration(err()?.elapsedMs ?? 0)}
            </Text>
          </View>
          <View selectable>
            <Text
              testID="res-error-message"
              class="text-xs font-mono text-foreground"
            >
              {err()?.message ?? ""}
            </Text>
          </View>
          <View
            class={
              scriptErrors().length > 0
                ? "flex-col gap-1 rounded border border-amber-500/40 bg-amber-500/10 p-2"
                : "hidden"
            }
          >
            <Text class="text-[10px] font-semibold uppercase text-amber-400">
              {`${scriptErrors().length} script error${scriptErrors().length === 1 ? "" : "s"} occurred`}
            </Text>
            <Text class="text-[11px] font-mono text-foreground">
              {scriptErrors()[0]?.message ?? ""}
            </Text>
          </View>
          <View class="flex-row items-center gap-2 pt-1">
            <AppButton
              testID="res-retry-btn"
              label="Retry Request"
              variant="primary"
              size="xs"
              onPress={() => void ws.sendActiveRequest()}
            />
            <View class={scriptErrors().length > 0 ? "" : "hidden"}>
              <AppButton
                testID="res-error-open-console-btn"
                label="Open Console"
                variant="secondary"
                size="xs"
                onPress={() => ws.setConsoleOpen(true)}
              />
            </View>
          </View>
        </View>
      </Visible>

      {/* State 3: Empty */}
      <Visible
        when={!tab().loading && !err() && !resp()}
        testID="res-state-empty"
      >
        <EmptyState
          title="Ready to send"
          subtitle="Enter a URL above and click Send (or press Cmd+Enter) to inspect the response."
          action={
            <View class="flex-row items-center gap-3">
              <View class="rounded border border-border bg-muted/50 px-2 py-0.5">
                <Text class="text-[11px] font-mono text-muted-foreground">
                  Cmd+Enter Send
                </Text>
              </View>
              <View class="rounded border border-border bg-muted/50 px-2 py-0.5">
                <Text class="text-[11px] font-mono text-muted-foreground">
                  Cmd+S Save
                </Text>
              </View>
              <View class="rounded border border-border bg-muted/50 px-2 py-0.5">
                <Text class="text-[11px] font-mono text-muted-foreground">
                  Cmd+T New Tab
                </Text>
              </View>
            </View>
          }
        />
      </Visible>

      {/* State 4: Response Content (4 persistent sub-tab panels) */}
      <Visible
        when={hasResponse()}
        testID="res-state-content"
        class="flex-col flex-1"
      >
        {/* 4a. PRETTY */}
        <Visible
          when={tab().activeResponseTab === "pretty"}
          testID="res-pane-pretty"
          class="flex-col flex-1 gap-1.5"
        >
          <StructuredBodySearchBar
            open={isStructuredPretty() && activeViewState().searchOpen}
            query={activeViewState().searchQuery}
            caseSensitive={activeViewState().caseSensitive}
            matchCount={searchResult().matches.length}
            activeMatchIndex={clampedActiveMatchIndex()}
            truncated={searchResult().truncated}
            onQueryChange={handleSearchQueryChange}
            onToggleCaseSensitive={handleToggleCaseSensitive}
            onPrevMatch={handlePrevMatch}
            onNextMatch={handleNextMatch}
            onClose={handleCloseSearch}
            inputRef={(node) => {
              searchInputRef = node;
            }}
          />

          <Visible
            when={ws.responseWordWrap()}
            testID="res-pretty-wrapped"
            class="flex-col flex-1"
          >
            <Visible when={isStructuredPretty()} class="flex-col flex-1">
              <StructuredBodyList
                doc={structuredDoc()}
                visibleRows={
                  ws.responseWordWrap() ? visibleStructuredRows() : []
                }
                searchResult={searchResult()}
                activeMatchIndex={clampedActiveMatchIndex()}
                activeMatchLineIndex={activeMatchLineIndex()}
                wordWrap={true}
                testID="res-structured-list-wrapped"
                onToggleFold={handleToggleFold}
                listRef={(node) => {
                  wrappedListRef = node;
                }}
              />
            </Visible>

            <Visible when={!isStructuredPretty()} class="flex-col flex-1">
              <Scroll
                bounces={false}
                class="flex-1 rounded-(--radius) border border-border bg-card"
              >
                <View selectable class="p-3 w-full">
                  <Text
                    testID="res-pretty-text"
                    class="font-mono text-xs leading-5 text-foreground"
                  >
                    {bodyPaneText("pretty", true, plainPrettyText)}
                  </Text>
                </View>
              </Scroll>
            </Visible>
          </Visible>

          <Visible
            when={!ws.responseWordWrap()}
            testID="res-pretty-nowrap"
            class="flex-col flex-1"
          >
            <Visible when={isStructuredPretty()} class="flex-col flex-1">
              <StructuredBodyList
                doc={structuredDoc()}
                visibleRows={
                  !ws.responseWordWrap() ? visibleStructuredRows() : []
                }
                searchResult={searchResult()}
                activeMatchIndex={clampedActiveMatchIndex()}
                activeMatchLineIndex={activeMatchLineIndex()}
                wordWrap={false}
                testID="res-structured-list-nowrap"
                onToggleFold={handleToggleFold}
                listRef={(node) => {
                  nowrapListRef = node;
                }}
              />
            </Visible>

            <Visible when={!isStructuredPretty()} class="flex-col flex-1">
              <Scroll
                bounces={false}
                class="flex-1 rounded-(--radius) border border-border bg-card"
              >
                <Scroll horizontal bounces={false} class="flex-1">
                  <View selectable class="p-3">
                    <Text
                      testID="res-pretty-text-nowrap"
                      class="font-mono text-xs leading-5 text-foreground"
                    >
                      {bodyPaneText("pretty", false, plainPrettyText)}
                    </Text>
                  </View>
                </Scroll>
              </Scroll>
            </Visible>
          </Visible>
        </Visible>

        {/* 4b. RAW */}
        <Visible
          when={tab().activeResponseTab === "raw"}
          testID="res-pane-raw"
          class="flex-col flex-1"
        >
          <Visible
            when={ws.responseWordWrap()}
            testID="res-raw-wrapped"
            class="flex-col flex-1"
          >
            <Scroll bounces={false} class="flex-1 rounded-(--radius) border border-border bg-card">
              <View selectable class="p-3 w-full">
                <Text
                  testID="res-raw-text"
                  class="font-mono text-xs leading-5 text-foreground"
                >
                  {bodyPaneText("raw", true, rawBodyText)}
                </Text>
              </View>
            </Scroll>
          </Visible>

          <Visible
            when={!ws.responseWordWrap()}
            testID="res-raw-nowrap"
            class="flex-col flex-1"
          >
            <Scroll bounces={false} class="flex-1 rounded-(--radius) border border-border bg-card">
              <Scroll horizontal bounces={false} class="flex-1">
                <View selectable class="p-3">
                  <Text
                    testID="res-raw-text-nowrap"
                    class="font-mono text-xs leading-5 text-foreground"
                  >
                    {bodyPaneText("raw", false, rawBodyText)}
                  </Text>
                </View>
              </Scroll>
            </Scroll>
          </Visible>
        </Visible>

        {/* 4c. HEADERS */}
        <Visible
          when={tab().activeResponseTab === "headers"}
          testID="res-pane-headers"
          class="flex-col flex-1 rounded-(--radius) border border-border bg-card"
        >
          <View class="flex-row items-center border-b border-border bg-muted/40 px-3 py-1.5 gap-3">
            <Text class="w-[220px] text-[11px] font-semibold text-muted-foreground uppercase">
              Header
            </Text>
            <Text class="flex-1 text-[11px] font-semibold text-muted-foreground uppercase">
              Value
            </Text>
            <View class="w-12" />
          </View>

          <View class={headersList().length === 0 ? "p-4" : "hidden"}>
            <Text class="text-xs text-muted-foreground">
              No response headers returned.
            </Text>
          </View>

          <List
            testID="res-headers-list"
            bounces={false}
            class={headersList().length > 0 ? "flex-1" : "hidden"}
            each={headersList()}
            keyExtractor={(h, i) => `${h.name}-${i}`}
          >
            {(header, index) => (
              <View
                class={`flex-row items-center border-b border-border/50 px-3 py-1.5 gap-3 ${
                  index() % 2 === 1 ? "bg-muted/20" : ""
                }`}
              >
                <View selectable class="flex-row flex-1 items-start gap-3">
                  <Text
                    class="w-[220px] font-mono text-xs font-medium text-sky-600 dark:text-sky-400 line-clamp-1"
                  >
                    {header().name}
                  </Text>
                  <Text class="flex-1 font-mono text-xs text-foreground">
                    {header().value}
                  </Text>
                </View>
                <Button
                  testID={`res-header-copy-${index()}`}
                  accessibilityLabel={`Copy ${header().name}`}
                  onPress={() =>
                    void handleCopySingleHeader(header().name, header().value)
                  }
                  class="w-12 py-0.5 items-center justify-center rounded hover:bg-accent"
                >
                  <Text class="text-[10px] font-medium text-muted-foreground">
                    Copy
                  </Text>
                </Button>
              </View>
            )}
          </List>
        </Visible>

        {/* 4d. COOKIES */}
        <Visible
          when={tab().activeResponseTab === "cookies"}
          testID="res-pane-cookies"
          class="flex-col flex-1 rounded-(--radius) border border-border bg-card"
        >
          <View class="flex-row items-center border-b border-border bg-muted/40 px-3 py-1.5 gap-2">
            <Text class="w-[140px] text-[11px] font-semibold text-muted-foreground uppercase">
              Name
            </Text>
            <Text class="flex-1 text-[11px] font-semibold text-muted-foreground uppercase">
              Value
            </Text>
            <Text class="w-[110px] text-[11px] font-semibold text-muted-foreground uppercase">
              Domain / Path
            </Text>
            <Text class="w-[195px] text-[11px] font-semibold text-muted-foreground uppercase">
              Expires / Max-Age
            </Text>
            <Text class="w-[180px] text-[11px] font-semibold text-muted-foreground uppercase">
              Flags
            </Text>
          </View>

          <View class={cookiesList().length === 0 ? "p-4" : "hidden"}>
            <Text class="text-xs text-muted-foreground">
              No Set-Cookie headers were returned by this response.
            </Text>
          </View>

          <List
            testID="res-cookies-list"
            bounces={false}
            class={cookiesList().length > 0 ? "flex-1" : "hidden"}
            each={cookiesList()}
            keyExtractor={(c, i) => `${c.name}-${i}`}
          >
            {(cookie, index) => {
              const scope = () => {
                const parts: string[] = [];
                if (cookie().domain) parts.push(cookie().domain!);
                if (cookie().path) parts.push(cookie().path!);
                return parts.join("") || "—";
              };
              const expiry = () =>
                cookie().expires ||
                (cookie().maxAge ? `Max-Age=${cookie().maxAge}` : "Session");
              const flags = () => {
                const f: string[] = [];
                if (cookie().httpOnly) f.push("HttpOnly");
                if (cookie().secure) f.push("Secure");
                if (cookie().sameSite) f.push(`SameSite=${cookie().sameSite}`);
                return f.join(", ") || "—";
              };
              return (
                <View
                  selectable
                  class={`flex-row items-start border-b border-border/50 px-3 py-1.5 gap-2 ${
                    index() % 2 === 1 ? "bg-muted/20" : ""
                  }`}
                >
                  <Text
                    class="w-[140px] font-mono text-xs font-medium text-sky-600 dark:text-sky-400 line-clamp-1"
                  >
                    {cookie().name}
                  </Text>
                  <Text class="flex-1 font-mono text-xs text-foreground">
                    {cookie().value}
                  </Text>
                  <Text
                    class="w-[110px] font-mono text-[11px] text-muted-foreground line-clamp-1"
                  >
                    {scope()}
                  </Text>
                  <Text
                    class="w-[195px] font-mono text-[11px] text-muted-foreground"
                  >
                    {expiry()}
                  </Text>
                  <Text
                    class="w-[180px] font-mono text-[11px] text-emerald-600 dark:text-emerald-400"
                  >
                    {flags()}
                  </Text>
                </View>
              );
            }}
          </List>
        </Visible>

        {/* 4e. TEST RESULTS */}
        <Visible
          when={tab().activeResponseTab === "tests"}
          testID="res-pane-tests"
          class="flex-col flex-1 gap-2"
        >
          {/* Summary Bar */}
          <View class="flex-row items-center justify-between rounded-(--radius) border border-border bg-muted/40 px-3 py-1.5 gap-2">
            <View class="flex-row items-center gap-3">
              <Text
                testID="res-tests-summary"
                class="text-xs font-semibold text-foreground"
              >
                {testResults().length === 0
                  ? "No assertions run"
                  : `${passedTestsCount()}/${testResults().length} passed`}
              </Text>
              <Text
                class={
                  failedTestsCount() > 0
                    ? "text-[11px] font-mono font-semibold text-rose-400"
                    : "hidden"
                }
              >
                {`${failedTestsCount()} failed`}
              </Text>
              <Text
                class={
                  scriptErrors().length > 0
                    ? "text-[11px] font-mono font-semibold text-amber-400"
                    : "hidden"
                }
              >
                {`${scriptErrors().length} script error${scriptErrors().length === 1 ? "" : "s"}`}
              </Text>
            </View>
            <AppButton
              testID="res-tests-open-console-btn"
              label="Open Console"
              variant="ghost"
              size="xs"
              onPress={() => ws.setConsoleOpen(true)}
            />
          </View>

          {/* Script Errors Section */}
          <View
            testID="res-script-errors-box"
            class={
              scriptErrors().length > 0
                ? "flex-col gap-1.5 rounded-(--radius) border border-destructive/40 bg-destructive/10 p-2.5"
                : "hidden"
            }
          >
            <Text class="text-[10px] font-bold uppercase text-rose-400">
              Script Errors
            </Text>
            <List
              bounces={false}
              each={scriptErrors()}
              keyExtractor={(se) => se.id}
              class="max-h-[110px]"
              contentClass="gap-1"
            >
              {(se) => (
                <View selectable class="flex-col gap-0.5">
                  <Text class="text-[10px] font-mono text-rose-300">
                    {formatScriptSourceLabel(se().source)}
                  </Text>
                  <Text class="text-xs font-mono text-foreground">
                    {se().message}
                  </Text>
                </View>
              )}
            </List>
          </View>

          {/* Empty State */}
          <View
            testID="res-tests-empty"
            class={
              testResults().length === 0 && scriptErrors().length === 0
                ? "flex-1 items-center justify-center rounded-(--radius) border border-border bg-card p-6 gap-1.5"
                : "hidden"
            }
          >
            <Text class="text-xs font-semibold text-foreground">
              No test results yet
            </Text>
            <Text class="text-[11px] text-muted-foreground text-center">
              Add pm.test() assertions in the request, folder, or collection Scripts tab.
            </Text>
          </View>

          {/* Assertions List */}
          <List
            testID="res-tests-list"
            bounces={false}
            each={testResults()}
            keyExtractor={(t) => t.id}
            class={testResults().length > 0 ? "flex-1 rounded-(--radius) border border-border bg-card" : "hidden"}
          >
            {(result, index) => (
              <View
                testID={`res-test-row-${index()}`}
                class={`flex-col border-b border-border/50 px-3 py-2 gap-1 ${
                  index() % 2 === 1 ? "bg-muted/15" : ""
                }`}
              >
                <View class="flex-row items-center gap-2">
                  <View
                    class={`rounded border px-1.5 py-0.5 ${
                      result().passed
                        ? "bg-emerald-500/15 border-emerald-500/40"
                        : "bg-rose-500/15 border-rose-500/40"
                    }`}
                  >
                    <Text
                      class={`font-mono text-[10px] font-bold ${
                        result().passed ? "text-emerald-400" : "text-rose-400"
                      }`}
                    >
                      {result().passed ? "PASS" : "FAIL"}
                    </Text>
                  </View>
                  <Text class="flex-1 text-xs font-medium text-foreground">
                    {result().name}
                  </Text>
                  <Text class="text-[10px] font-mono text-muted-foreground">
                    {result().source.scope === "request"
                      ? "Request"
                      : `${result().source.scope === "collection" ? "Collection" : "Folder"}: ${result().source.name}`}
                  </Text>
                  <Text class="text-[10px] font-mono text-muted-foreground">
                    {formatDuration(result().durationMs)}
                  </Text>
                </View>
                <View
                  selectable
                  class={result().error ? "pl-12" : "hidden"}
                >
                  <Text class="text-[11px] font-mono text-rose-400">
                    {result().error ?? ""}
                  </Text>
                </View>
              </View>
            )}
          </List>
        </Visible>
      </Visible>
    </View>
  );
}
