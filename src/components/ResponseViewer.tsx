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

import { Clipboard, computed, List, Scroll, Text, View } from "nsh";
import { Button, Tab, Tabs } from "nsh/base";
import {
  formatBodyPretty,
  formatByteSize,
  formatDuration,
  formatScriptSourceLabel,
  interpolateString,
  tokenizeJson,
  upsertCookieRows,
} from "../engine";
import { useWorkspace } from "../types/contracts";
import type { JsonToken, JsonTokenType, RequestErrorKind } from "../types/models";
import { createKeyValueRow } from "../types/models";
import { AppButton, EmptyState, StatusBadge, Visible } from "./ui";

const MAX_HIGHLIGHT_TOKENS = 2500;

function jsonTokenColorClass(type: JsonTokenType): string {
  switch (type) {
    case "key":
      return "text-sky-600 dark:text-sky-400 font-medium";
    case "string":
      return "text-emerald-600 dark:text-emerald-400";
    case "number":
      return "text-amber-600 dark:text-amber-400";
    case "boolean":
      return "text-violet-600 dark:text-violet-400 font-medium";
    case "null":
      return "text-rose-600 dark:text-rose-400 italic";
    case "punctuation":
      return "text-muted-foreground";
    case "whitespace":
    default:
      return "text-foreground";
  }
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
  const resp = () => tab().response;
  const err = () => tab().error;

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

  const prettyTokensInfo = computed<{
    tokens: JsonToken[];
    highlightSkipped: boolean;
  }>(() => {
    const r = resp();
    if (!r) return { tokens: [], highlightSkipped: false };
    const pretty = prettyResult();
    if (!pretty.text) {
      return {
        tokens: [{ type: "punctuation", text: "(Empty response body)" }],
        highlightSkipped: false,
      };
    }
    if (pretty.language === "json") {
      const tokenized = tokenizeJson(pretty.text);
      if (tokenized.length <= MAX_HIGHLIGHT_TOKENS) {
        return { tokens: tokenized, highlightSkipped: false };
      }
      return {
        tokens: [{ type: "whitespace", text: pretty.text }],
        highlightSkipped: true,
      };
    }
    return {
      tokens: [{ type: "whitespace", text: pretty.text }],
      highlightSkipped: false,
    };
  });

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
          <Text
            class={
              prettyTokensInfo().highlightSkipped &&
              tab().activeResponseTab === "pretty"
                ? "text-[11px] text-amber-400"
                : "hidden"
            }
          >
            Large payload: plain mode
          </Text>
        </View>

        <View class="flex-row items-center gap-1.5">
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
          class="flex-col flex-1"
        >
          <Visible
            when={ws.responseWordWrap()}
            testID="res-pretty-wrapped"
            class="flex-col flex-1"
          >
            <Scroll bounces={false} class="flex-1 rounded-(--radius) border border-border bg-card">
              <View selectable class="p-3 w-full">
                <Text
                  testID="res-pretty-text"
                  class="font-mono text-xs leading-5 text-foreground"
                >
                  <Each of={prettyTokensInfo().tokens} key="index">
                    {(tok) => (
                      <Text class={jsonTokenColorClass(tok().type)}>
                        {tok().text}
                      </Text>
                    )}
                  </Each>
                </Text>
              </View>
            </Scroll>
          </Visible>

          <Visible
            when={!ws.responseWordWrap()}
            testID="res-pretty-nowrap"
            class="flex-col flex-1"
          >
            <Scroll bounces={false} class="flex-1 rounded-(--radius) border border-border bg-card">
              <Scroll horizontal bounces={false} class="flex-1">
                <View selectable class="p-3">
                  <Text
                    testID="res-pretty-text-nowrap"
                    class="font-mono text-xs leading-5 text-foreground"
                  >
                    <Each of={prettyTokensInfo().tokens} key="index">
                      {(tok) => (
                        <Text class={jsonTokenColorClass(tok().type)}>
                          {tok().text}
                        </Text>
                      )}
                    </Each>
                  </Text>
                </View>
              </Scroll>
            </Scroll>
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
                  {resp()?.bodyText || "(Empty response body)"}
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
                    {resp()?.bodyText || "(Empty response body)"}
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
