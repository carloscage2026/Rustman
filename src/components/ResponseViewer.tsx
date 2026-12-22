/**
 * ResponseViewer pane for Rustman.
 *
 * CRITICAL NSH 0.8.1 + macOS 13.7.8 constraints obeyed strictly:
 * - Never uses <Editor>, <Select>, <Tabs indicatorClass>, transition-*, animate-*.
 * - Never unmounts views via <If> on interactive toggles: uses <Visible> and `hidden`.
 * - Pretty and Raw bodies are Rust-side `BodyDocument`s (formatted off the
 *   engine thread) shown by the virtualized `BodyDocumentViewer`; only the
 *   pane on screen is given rows.
 * - Uses `<List>` (recycled cells) for Headers and Cookies tables.
 */

import { Clipboard, computed, keymap, List, signal, Text, View } from "nsh";
import type { InputRef, ListRef } from "nsh";
import { Button, Tab, Tabs } from "nsh/base";
import {
  detectBodyLanguage,
  formatByteSize,
  formatDuration,
  interpolateString,
  upsertCookieRows,
} from "../engine";
import { useI18n } from "../i18n";
import { useWorkspace } from "../types/contracts";
import type { HttpTimingBreakdown, RequestErrorKind } from "../types/models";
import { createKeyValueRow } from "../types/models";
import { BodyDocumentViewer } from "./BodyDocumentViewer";
import { useBodyDocument } from "./bodyDocuments";
import type { BodyDocumentSource } from "./bodyDocuments";
import { StructuredBodySearchBar } from "./StructuredBodyViewer";
import { TestResultsPanel, countTestOutcomes } from "./TestResultsPanel";
import { AppButton, EmptyState, StatusBadge, Visible } from "./ui";

/** Above this size the Pretty view is not built: Raw only, plus save to file. */
export const MAX_PRETTY_BODY_BYTES = 10 * 1024 * 1024;

const EMPTY_LINE_SET: ReadonlySet<number> = new Set();

interface TabBodyViewState {
  responseStamp: number;
  /** Fold start line indices of the Pretty document. */
  foldedLines: number[];
  searchOpen: boolean;
  searchQuery: string;
  caseSensitive: boolean;
  activeMatchIndex: number;
}

function defaultTabBodyViewState(responseStamp: number): TabBodyViewState {
  return {
    responseStamp,
    foldedLines: [],
    searchOpen: false,
    searchQuery: "",
    caseSensitive: false,
    activeMatchIndex: 0,
  };
}

function phase(ms: number | null, reused: boolean): string {
  if (ms !== null) return formatDuration(ms);
  return reused ? "reused" : "—";
}

const TIMING_FIELDS: {
  key: string;
  label: string;
  value: (t: HttpTimingBreakdown | null, sizeBytes: number) => string;
}[] = [
  { key: "dns", label: "DNS", value: (t) => (t ? phase(t.dnsMs, t.reusedConnection) : "") },
  {
    key: "connect",
    label: "Connect",
    value: (t) => (t ? phase(t.connectMs, t.reusedConnection) : ""),
  },
  { key: "ttfb", label: "Waiting", value: (t) => (t ? formatDuration(t.ttfbMs) : "") },
  { key: "download", label: "Download", value: (t) => (t ? formatDuration(t.downloadMs) : "") },
  { key: "protocol", label: "Protocol", value: (t) => t?.httpVersion ?? "" },
  {
    key: "received",
    label: "Received",
    value: (t, sizeBytes) =>
      t
        ? t.wireBytes !== sizeBytes
          ? `${formatByteSize(t.wireBytes)} → ${formatByteSize(sizeBytes)}`
          : formatByteSize(t.wireBytes)
        : "",
  },
  {
    key: "redirects",
    label: "Redirects",
    value: (t) => (t ? String(t.redirects.length) : ""),
  },
];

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
    case "skipped":
      return "Request Skipped";
    default:
      return "Request Failed";
  }
}

function responseFilename(contentType: string, timestamp: number): string {
  const ct = contentType.toLowerCase();
  const ext = ct.includes("json")
    ? "json"
    : ct.includes("xml")
      ? "xml"
      : ct.includes("html")
        ? "html"
        : "txt";
  return `response-${timestamp}.${ext}`;
}

export function ResponseViewer() {
  const ws = useWorkspace();
  const { t } = useI18n();
  const tab = () => ws.activeTab();

  const timingLabel = (key: string): string => {
    switch (key) {
      case "dns":
        return "DNS";
      case "connect":
        return t("response.connect");
      case "ttfb":
        return t("response.waiting");
      case "download":
        return t("response.download");
      case "protocol":
        return t("response.protocol");
      case "received":
        return t("response.received");
      case "redirects":
        return t("response.redirects");
      default:
        return key;
    }
  };

  const localizedErrorKind = (kind: RequestErrorKind | undefined): string => {
    switch (kind) {
      case "timeout":
        return t("response.requestTimedOut");
      case "aborted":
        return t("response.requestCancelled");
      case "invalid_url":
        return t("response.invalidUrl");
      case "network":
        return t("response.networkError");
      case "skipped":
        return t("response.requestSkipped");
      default:
        return t("response.requestFailed");
    }
  };
  // `activeTab()` is a new object on every draft edit; memoizing the response
  // keeps the body documents and derived state from re-running unless the
  // response itself changed.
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

  const timings = computed(() => resp()?.timings ?? null);
  const timingOpen = signal(false);

  const testResults = computed(() => tab().testResults ?? []);
  const scriptErrors = computed(() => tab().scriptErrors ?? []);
  const testCounts = computed(() => countTestOutcomes(testResults()));
  const passedTestsCount = computed(() => testCounts().passed);
  const failedTestsCount = computed(() => testCounts().failed);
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

  // -------------------------------------------------------------------------
  // Body documents (formatted and indexed in Rust, off the engine thread)
  // -------------------------------------------------------------------------

  const bodyLanguage = computed(() => {
    const r = resp();
    return r ? detectBodyLanguage(r.bodyText, r.contentType) : "text";
  });

  const isTooLargeForPretty = computed(
    () => (resp()?.sizeBytes ?? 0) > MAX_PRETTY_BODY_BYTES,
  );

  const isStructuredLanguage = computed(() => {
    const lang = bodyLanguage();
    return lang === "json" || lang === "xml";
  });

  const prettyDocState = useBodyDocument((): BodyDocumentSource | null => {
    const r = resp();
    if (!r || !hasResponse() || !isStructuredLanguage() || isTooLargeForPretty()) {
      return null;
    }
    if (r.bodyText.length === 0) return null;
    return { owner: r, text: r.bodyText, language: bodyLanguage() as "json" | "xml" };
  });

  // Raw text, and Pretty for bodies that have no structured form.
  const plainDocState = useBodyDocument((): BodyDocumentSource | null => {
    const r = resp();
    if (!r || !hasResponse()) return null;
    return { owner: r, text: r.bodyText || "(Empty response body)", language: "text" };
  });

  const prettyDoc = prettyDocState.doc;
  const plainDoc = plainDocState.doc;

  /** Pretty view shows a structured (foldable, searchable) document. */
  const isStructuredPretty = computed(
    () => prettyDoc() !== null && prettyDoc()!.language !== "text",
  );
  const isPrettyFormatting = computed(
    () => isStructuredLanguage() && !isTooLargeForPretty() && prettyDocState.loading(),
  );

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
        foldedLines: [],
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

  const foldedLines = computed(() => activeViewState().foldedLines);
  const foldedLineSet = computed<ReadonlySet<number>>(
    () => new Set(foldedLines()),
  );

  const searchKey = computed(() => {
    const vs = activeViewState();
    return vs.searchQuery ? `${vs.caseSensitive ? "1" : "0"}${vs.searchQuery}` : "";
  });

  // Runs the search inside the Rust document; `version` tells the rows to
  // read their matches again.
  let searchRuns = 0;
  const searchState = computed(() => {
    const doc = prettyDoc();
    const key = searchKey();
    searchRuns += 1;
    if (!doc || !isStructuredPretty()) {
      return { count: 0, truncated: false, active: false, version: searchRuns };
    }
    if (!key) {
      doc.clearSearch();
      return { count: 0, truncated: false, active: false, version: searchRuns };
    }
    const count = doc.search(key.slice(1), key[0] === "1");
    return {
      count,
      truncated: doc.searchTruncated,
      active: true,
      version: searchRuns,
    };
  });

  const clampedActiveMatchIndex = computed<number>(() => {
    const total = searchState().count;
    if (total === 0) return 0;
    const raw = activeViewState().activeMatchIndex;
    return Math.max(0, Math.min(raw, total - 1));
  });

  const activeMatchLineIndex = computed<number>(() => {
    const st = searchState();
    const doc = prettyDoc();
    if (!doc || st.count === 0) return -1;
    return doc.matchLine(clampedActiveMatchIndex());
  });

  const prettyVisibleLines = computed<number[]>(() => {
    const doc = prettyDoc();
    if (!doc || !isStructuredPretty()) return [];
    return doc.visibleLines(foldedLines());
  });

  const plainVisibleLines = computed<number[]>(() => {
    const doc = plainDoc();
    if (!doc) return [];
    return doc.visibleLines([]);
  });

  const foldableLines = computed<number[]>(() => {
    const doc = prettyDoc();
    return doc && isStructuredPretty() ? doc.foldableLines() : [];
  });

  const hasFoldableNodes = computed(() => foldableLines().length > 0);

  const canShowStructuredTools = computed(
    () => isStructuredPretty() && tab().activeResponseTab === "pretty",
  );

  /** Which document the Pretty pane lists. */
  const prettyPaneMode = computed<"structured" | "plain" | "formatting" | "tooLarge">(() => {
    if (isStructuredLanguage() && isTooLargeForPretty()) return "tooLarge";
    if (isStructuredPretty()) return "structured";
    if (isPrettyFormatting()) return "formatting";
    return "plain";
  });

  function listFor(wrapped: boolean): ListRef | null {
    return wrapped ? wrappedListRef : nowrapListRef;
  }

  function scrollToStructuredLine(lineIndex: number): void {
    if (lineIndex < 0) return;
    setTimeout(() => {
      const rowIdx = prettyVisibleLines().indexOf(lineIndex);
      if (rowIdx < 0) return;
      listFor(ws.responseWordWrap())?.scrollToIndex({
        index: rowIdx,
        animated: false,
        viewPosition: 0.5,
      });
    }, 0);
  }

  function unfoldAncestors(prev: number[], lineIndex: number): number[] {
    const doc = prettyDoc();
    if (!doc || prev.length === 0) return prev;
    const ancestors = new Set(doc.ancestors(lineIndex));
    return ancestors.size > 0 ? prev.filter((l) => !ancestors.has(l)) : prev;
  }

  function revealMatch(matchIdx: number): void {
    const total = searchState().count;
    const doc = prettyDoc();
    if (total === 0 || !doc) return;
    const wrappedIdx = ((matchIdx % total) + total) % total;
    const line = doc.matchLine(wrappedIdx);
    updateActiveViewState((prev) => ({
      ...prev,
      activeMatchIndex: wrappedIdx,
      foldedLines: unfoldAncestors(prev.foldedLines, line),
    }));
    scrollToStructuredLine(line);
  }

  function handleToggleFold(line: number): void {
    updateActiveViewState((prev) => {
      const exists = prev.foldedLines.includes(line);
      return {
        ...prev,
        foldedLines: exists
          ? prev.foldedLines.filter((l) => l !== line)
          : [...prev.foldedLines, line],
      };
    });
  }

  function handleFoldAll(): void {
    const all = foldableLines();
    if (all.length === 0) return;
    updateActiveViewState((prev) => ({ ...prev, foldedLines: [...all] }));
  }

  function handleUnfoldAll(): void {
    updateActiveViewState((prev) => ({ ...prev, foldedLines: [] }));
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

  /** After the query or case changes: select the first match and reveal it. */
  function applySearchChange(patch: Partial<TabBodyViewState>): void {
    updateActiveViewState((prev) => ({ ...prev, ...patch, activeMatchIndex: 0 }));
    if (searchState().count > 0) {
      revealMatch(0);
    }
  }

  function handleSearchQueryChange(value: string): void {
    applySearchChange({ searchQuery: value });
  }

  function handleToggleCaseSensitive(): void {
    applySearchChange({ caseSensitive: !activeViewState().caseSensitive });
  }

  function handleNextMatch(): void {
    if (searchState().count === 0) return;
    revealMatch(clampedActiveMatchIndex() + 1);
  }

  function handlePrevMatch(): void {
    if (searchState().count === 0) return;
    revealMatch(clampedActiveMatchIndex() - 1);
  }

  function handleCloseSearch(): void {
    updateActiveViewState((prev) => ({
      ...prev,
      searchOpen: false,
      searchQuery: "",
      activeMatchIndex: 0,
    }));
  }

  async function handleSaveBodyToFile() {
    const r = resp();
    if (!r) return;
    try {
      const path = await ws.saveToDataFile(
        responseFilename(r.contentType, r.timestamp),
        r.bodyText,
      );
      if (path) {
        ws.showToast(`Saved response body to ${path}`, "success");
      } else {
        ws.showToast("Saving files is not available here", "error");
      }
    } catch (e) {
      ws.showToast(
        `Failed to save response body: ${e instanceof Error ? e.message : String(e)}`,
        "error",
      );
    }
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

  /** Lines a body pane lists: empty unless that pane is the one on screen. */
  const paneLines = (
    pane: "pretty" | "raw",
    wrapped: boolean,
    structured: boolean,
  ): number[] => {
    if (!hasResponse() || tab().activeResponseTab !== pane) return [];
    if (ws.responseWordWrap() !== wrapped) return [];
    if (pane === "raw") return plainVisibleLines();
    if (structured) {
      return prettyPaneMode() === "structured" ? prettyVisibleLines() : [];
    }
    return prettyPaneMode() === "plain" ? plainVisibleLines() : [];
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
    const pretty = prettyDoc();
    const text =
      tab().activeResponseTab === "pretty" && pretty && isStructuredPretty()
        ? pretty.text()
        : r.bodyText;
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
              {t("response.response")}
            </Text>
          </View>

          {/* Response Sub-Tabs (persistent, hidden when no response) */}
          <View class={hasResponse() ? "flex-row items-center" : "hidden"}>
            <Tabs
              orientation="horizontal"
              accessibilityLabel={t("response.responseViews")}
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
                  {t("response.pretty")}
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
                  {t("response.raw")}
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
                  {t("response.headers")}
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
                  {t("response.testResults")}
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
              {t("response.redirected")}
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

          <AppButton
            testID="res-meta-timing-btn"
            label={timingOpen() ? t("response.hideTiming") : t("response.timing")}
            variant="ghost"
            size="xs"
            class={timings() ? "" : "hidden"}
            onPress={() => timingOpen.update((open) => !open)}
          />
        </View>

      </View>

      {/* Timing breakdown of Rustman's HTTP engine */}
      <View
        testID="res-timing-breakdown"
        class={
          hasResponse() && timings() && timingOpen()
            ? "flex-row flex-wrap items-center gap-1.5 py-1.5"
            : "hidden"
        }
      >
        {TIMING_FIELDS.map((field) => (
          <View class="flex-row items-center gap-1 rounded border border-border bg-muted/40 px-2 py-0.5">
            <Text class="text-[10px] uppercase text-muted-foreground">
              {timingLabel(field.key)}
            </Text>
            <Text
              testID={`res-timing-${field.key}`}
              class="font-mono text-[11px] text-foreground"
            >
              {field.value(timings(), resp()?.sizeBytes ?? 0)}
            </Text>
          </View>
        ))}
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
              {bodyLanguage()}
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
                label={t("response.foldAll")}
                variant="ghost"
                size="xs"
                onPress={handleFoldAll}
              />
              <AppButton
                testID="res-unfold-all-btn"
                label={t("response.unfoldAll")}
                variant="ghost"
                size="xs"
                disabled={activeViewState().foldedLines.length === 0}
                onPress={handleUnfoldAll}
              />
            </View>
            <AppButton
              testID="res-search-toggle-btn"
              label={
                activeViewState().searchOpen && activeViewState().searchQuery
                  ? t("response.searchV0", { v0: searchState().count })
                  : t("response.search")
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
              label={ws.responseWordWrap() ? t("response.wrapOn") : t("response.wrapOff")}
              variant="ghost"
              size="xs"
              selected={ws.responseWordWrap()}
              onPress={() => ws.toggleResponseWordWrap()}
            />
            <AppButton
              testID="res-copy-body-btn"
              label={t("response.copyBody")}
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
              label={t("response.copyHeaders")}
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
              label={t("response.useInRequest")}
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
          title={t("response.sendingRequest")}
          subtitle={activeRequestPreview()}
          action={
            <AppButton
              testID="res-cancel-btn"
              label={t("response.cancelRequest")}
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
              {localizedErrorKind(err()?.kind)}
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
              {t(scriptErrors().length === 1 ? "response.scriptErrorOne" : "response.scriptErrorMany", { count: scriptErrors().length })}
            </Text>
            <Text class="text-[11px] font-mono text-foreground">
              {scriptErrors()[0]?.message ?? ""}
            </Text>
          </View>
          <View class="flex-row items-center gap-2 pt-1">
            <AppButton
              testID="res-retry-btn"
              label={t("response.retryRequest")}
              variant="primary"
              size="xs"
              onPress={() => void ws.sendActiveRequest()}
            />
            <View class={scriptErrors().length > 0 ? "" : "hidden"}>
              <AppButton
                testID="res-error-open-console-btn"
                label={t("response.openConsole")}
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
          title={t("response.readyToSend")}
          subtitle={t("response.enterAUrlAboveAndClick")}
          action={
            <View class="flex-row items-center gap-3">
              <View class="rounded border border-border bg-muted/50 px-2 py-0.5">
                <Text class="text-[11px] font-mono text-muted-foreground">
                  {t("response.cmdEnterSend")}
                </Text>
              </View>
              <View class="rounded border border-border bg-muted/50 px-2 py-0.5">
                <Text class="text-[11px] font-mono text-muted-foreground">
                  {t("response.cmdSSave")}
                </Text>
              </View>
              <View class="rounded border border-border bg-muted/50 px-2 py-0.5">
                <Text class="text-[11px] font-mono text-muted-foreground">
                  {t("response.cmdTNewTab")}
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
            matchCount={searchState().count}
            activeMatchIndex={clampedActiveMatchIndex()}
            truncated={searchState().truncated}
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
            when={prettyPaneMode() === "tooLarge"}
            testID="res-pretty-too-large"
            class="flex-1 items-center justify-center p-4"
          >
            <View class="flex-col max-w-[520px] items-center gap-2 rounded-(--radius) border border-border bg-muted/30 p-4">
              <Text class="text-xs font-semibold text-foreground text-center">
                {t("response.thisResponseIsSizeTooLarge", { size: formatByteSize(resp()?.sizeBytes ?? 0) })}
              </Text>
              <Text class="text-[11px] text-muted-foreground text-center">
                {t("response.prettyViewIsLimitedToSize", { size: formatByteSize(MAX_PRETTY_BODY_BYTES) })}
              </Text>
              <View class="flex-row items-center gap-2 pt-1">
                <AppButton
                  testID="res-too-large-raw-btn"
                  label={t("response.viewRaw")}
                  variant="secondary"
                  size="xs"
                  onPress={() => ws.setActiveResponseSubTab("raw")}
                />
                <AppButton
                  testID="res-too-large-save-btn"
                  label={t("response.saveToFile")}
                  variant="primary"
                  size="xs"
                  onPress={() => void handleSaveBodyToFile()}
                />
              </View>
            </View>
          </Visible>

          <Visible
            when={prettyPaneMode() === "formatting"}
            testID="res-pretty-formatting"
            class="flex-1 items-center justify-center p-4"
          >
            <Text class="text-xs text-muted-foreground">
              {t("response.formattingSize", { size: formatByteSize(resp()?.sizeBytes ?? 0) })}
            </Text>
          </Visible>

          <Visible
            when={ws.responseWordWrap() && prettyPaneMode() !== "tooLarge" && prettyPaneMode() !== "formatting"}
            testID="res-pretty-wrapped"
            class="flex-col flex-1"
          >
            <Visible
              when={prettyPaneMode() === "structured"}
              class="flex-col flex-1"
            >
              <BodyDocumentViewer
                doc={prettyDoc()}
                highlight={bodyLanguage() === "xml" ? "xml" : "json"}
                visibleLines={paneLines("pretty", true, true)}
                foldedLines={foldedLineSet()}
                searchVersion={searchState().version}
                searchActive={searchState().active}
                activeMatchIndex={clampedActiveMatchIndex()}
                activeMatchLine={activeMatchLineIndex()}
                wordWrap={true}
                testID="res-structured-list-wrapped"
                onToggleFold={handleToggleFold}
                listRef={(node) => {
                  wrappedListRef = node;
                }}
              />
            </Visible>

            <Visible
              when={prettyPaneMode() === "plain"}
              class="flex-col flex-1"
            >
              <BodyDocumentViewer
                doc={plainDoc()}
                highlight="text"
                visibleLines={paneLines("pretty", true, false)}
                foldedLines={EMPTY_LINE_SET}
                searchVersion={0}
                searchActive={false}
                activeMatchIndex={0}
                activeMatchLine={-1}
                wordWrap={true}
                testID="res-pretty-text"
              />
            </Visible>
          </Visible>

          <Visible
            when={!ws.responseWordWrap() && prettyPaneMode() !== "tooLarge" && prettyPaneMode() !== "formatting"}
            testID="res-pretty-nowrap"
            class="flex-col flex-1"
          >
            <Visible
              when={prettyPaneMode() === "structured"}
              class="flex-col flex-1"
            >
              <BodyDocumentViewer
                doc={prettyDoc()}
                highlight={bodyLanguage() === "xml" ? "xml" : "json"}
                visibleLines={paneLines("pretty", false, true)}
                foldedLines={foldedLineSet()}
                searchVersion={searchState().version}
                searchActive={searchState().active}
                activeMatchIndex={clampedActiveMatchIndex()}
                activeMatchLine={activeMatchLineIndex()}
                wordWrap={false}
                testID="res-structured-list-nowrap"
                onToggleFold={handleToggleFold}
                listRef={(node) => {
                  nowrapListRef = node;
                }}
              />
            </Visible>

            <Visible
              when={prettyPaneMode() === "plain"}
              class="flex-col flex-1"
            >
              <BodyDocumentViewer
                doc={plainDoc()}
                highlight="text"
                visibleLines={paneLines("pretty", false, false)}
                foldedLines={EMPTY_LINE_SET}
                searchVersion={0}
                searchActive={false}
                activeMatchIndex={0}
                activeMatchLine={-1}
                wordWrap={false}
                testID="res-pretty-text-nowrap"
              />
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
            <BodyDocumentViewer
              doc={plainDoc()}
              highlight="text"
              visibleLines={paneLines("raw", true, false)}
              foldedLines={EMPTY_LINE_SET}
              searchVersion={0}
              searchActive={false}
              activeMatchIndex={0}
              activeMatchLine={-1}
              wordWrap={true}
              testID="res-raw-text"
            />
          </Visible>

          <Visible
            when={!ws.responseWordWrap()}
            testID="res-raw-nowrap"
            class="flex-col flex-1"
          >
            <BodyDocumentViewer
              doc={plainDoc()}
              highlight="text"
              visibleLines={paneLines("raw", false, false)}
              foldedLines={EMPTY_LINE_SET}
              searchVersion={0}
              searchActive={false}
              activeMatchIndex={0}
              activeMatchLine={-1}
              wordWrap={false}
              testID="res-raw-text-nowrap"
            />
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
              {t("response.header")}
            </Text>
            <Text class="flex-1 text-[11px] font-semibold text-muted-foreground uppercase">
              {t("common.value")}
            </Text>
            <View class="w-12" />
          </View>

          <View class={headersList().length === 0 ? "p-4" : "hidden"}>
            <Text class="text-xs text-muted-foreground">
              {t("response.noResponseHeadersReturned")}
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
                    {t("common.copy")}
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
              {t("common.name")}
            </Text>
            <Text class="flex-1 text-[11px] font-semibold text-muted-foreground uppercase">
              {t("common.value")}
            </Text>
            <Text class="w-[110px] text-[11px] font-semibold text-muted-foreground uppercase">
              {t("response.domainPath")}
            </Text>
            <Text class="w-[195px] text-[11px] font-semibold text-muted-foreground uppercase">
              {t("response.expires")}
            </Text>
            <Text class="w-[180px] text-[11px] font-semibold text-muted-foreground uppercase">
              {t("response.flags")}
            </Text>
          </View>

          <View class={cookiesList().length === 0 ? "p-4" : "hidden"}>
            <Text class="text-xs text-muted-foreground">
              {t("response.noHeadersWereReturnedByThis")}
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
          <TestResultsPanel
            testResults={testResults()}
            scriptErrors={scriptErrors()}
            onOpenConsole={() => ws.setConsoleOpen(true)}
          />
        </Visible>
      </Visible>
    </View>
  );
}
