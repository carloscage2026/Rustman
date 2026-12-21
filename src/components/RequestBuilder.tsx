/**
 * RequestBuilder pane for Rustman.
 *
 * CRITICAL NSH 0.8.1 + macOS 13.7.8 constraints obeyed strictly:
 * - Never destructures props; reads signals inside JSX / computed / closures.
 * - Never uses <Editor>, <Select>, <Tabs indicatorClass>, transition-*, animate-*.
 * - Never unmounts views via <If> on interactive toggles: uses <Visible>,
 *   `class={cond ? "..." : "hidden"}`, single persistent buttons, and <DropdownMenu>.
 */

import { computed, effect, List, Picker, Scroll, signal, Text, View } from "nsh";
import { Button, Checkbox, Input, Switch, Tab, Tabs } from "nsh/base";
import { BodyFormat } from "rustman/native";
import {
  findUnresolvedVariables,
  formatByteSize,
  formatJsonPretty,
  interpolateString,
  minifyJson,
  parseCookieHeaderString,
  serializeCookiesToHeader,
  upsertCookieRows,
} from "../engine";
import { resolveRequestScopeChain } from "../engine/collectionTree";
import { syncPathVariables } from "../engine/url";
import { useWorkspace } from "../types/contracts";
import type {
  ApiKeyLocation,
  AuthType,
  BodyConfig,
  BodyMode,
  FormDataFieldType,
  FormDataRow,
  HttpMethod,
  KeyValueRow,
  RawBodyLanguage,
} from "../types/models";
import {
  createFormDataRow,
  createKeyValueRow,
  ensureScripts,
  hasAnyScript,
  HTTP_METHODS,
} from "../types/models";
import { BodyDocumentViewer } from "./BodyDocumentViewer";
import { useBodyDocument } from "./bodyDocuments";
import type { BodyDocumentSource } from "./bodyDocuments";
import { AssertionsEditor } from "./AssertionsEditor";
import { ScriptEditorPanel } from "./ScriptEditorPanel";
import {
  AppButton,
  DropdownMenu,
  KeyValueTable,
  methodTextColorClass,
  Visible,
} from "./ui";
import type { DropdownOption } from "./ui";

const METHOD_OPTIONS: readonly DropdownOption[] = HTTP_METHODS.map((m) => ({
  value: m,
  label: m,
  labelClass: `font-mono font-bold ${methodTextColorClass(m)}`,
}));

const AUTH_TYPE_OPTIONS: readonly DropdownOption[] = [
  { value: "none", label: "No Auth" },
  { value: "bearer", label: "Bearer Token" },
  { value: "basic", label: "Basic Auth" },
  { value: "apikey", label: "API Key" },
];

const API_KEY_IN_OPTIONS: readonly DropdownOption[] = [
  { value: "header", label: "Header" },
  { value: "query", label: "Query Params" },
];

const RAW_LANG_OPTIONS: readonly DropdownOption[] = [
  { value: "json", label: "JSON" },
  { value: "text", label: "Text" },
  { value: "xml", label: "XML" },
  { value: "html", label: "HTML" },
];

const BODY_MODES: ReadonlyArray<{ value: BodyMode; label: string }> = [
  { value: "none", label: "None" },
  { value: "raw", label: "Raw" },
  { value: "urlencoded", label: "x-www-form-urlencoded" },
  { value: "formdata", label: "form-data" },
];

/** Raw bodies longer than this are previewed read-only instead of edited. */
export const LARGE_RAW_BODY_EDIT_CHARS = 200_000;

const EMPTY_LINE_SET: ReadonlySet<number> = new Set();

const TIMEOUT_PRESETS: ReadonlyArray<{ label: string; ms: number }> = [
  { label: "5s", ms: 5000 },
  { label: "15s", ms: 15000 },
  { label: "30s", ms: 30000 },
  { label: "60s", ms: 60000 },
  { label: "No Limit", ms: 0 },
];

function slugifyFilename(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "request";
}

function upsertHeaderRows(
  rows: KeyValueRow[],
  entries: ReadonlyArray<readonly [string, string]>,
): KeyValueRow[] {
  const next = rows.map((r) => ({ ...r }));
  for (const [key, value] of entries) {
    const lower = key.toLowerCase();
    const existingIdx = next.findIndex(
      (r) => r.key.trim().toLowerCase() === lower,
    );
    if (existingIdx >= 0) {
      next[existingIdx] = { ...next[existingIdx], key, value, enabled: true };
    } else {
      next.push(createKeyValueRow(key, value, true));
    }
  }
  return next;
}

export function RequestBuilder() {
  const ws = useWorkspace();
  const maskSecrets = signal(true);
  const bodyJsonError = signal("");
  const rawCookieInput = signal("");

  const tab = () => ws.activeTab();
  const draft = () => tab().draft;

  const checksCount = computed(
    () =>
      (draft().assertions ?? []).filter((a) => a.enabled).length +
      (draft().extractors ?? []).filter((e) => e.enabled).length,
  );

  const pathVariableRows = computed(
    () => syncPathVariables(draft().url, draft().pathVariables) ?? [],
  );

  function setPathVariable(key: string, patch: { value?: string; description?: string }): void {
    ws.updateActiveDraft((d) => ({
      ...d,
      pathVariables: (syncPathVariables(d.url, d.pathVariables) ?? []).map((row) =>
        row.key === key ? { ...row, ...patch } : row,
      ),
    }));
  }

  // Clear stale JSON syntax banner & cookie paste box when switching active tab
  effect(() => {
    ws.activeTabId();
    bodyJsonError.set("");
    rawCookieInput.set("");
  });

  // Live variable resolution for URL preview (Globals < Collection < Env + dynamic $vars)
  const hasUrlVars = computed(() => draft().url.includes("{{"));
  const resolvedUrl = computed(() =>
    interpolateString(draft().url, ws.resolvedVariablesForActiveTab(), {
      resolveDynamic: false,
    }),
  );
  const unresolvedUrlVars = computed(() =>
    findUnresolvedVariables(draft().url, ws.resolvedVariablesForActiveTab()),
  );

  // Sub-tab indicator badges
  const enabledParamsCount = computed(
    () =>
      draft().params.filter(
        (r) => r.enabled && (r.key.trim() !== "" || r.value.trim() !== ""),
      ).length,
  );

  const enabledHeadersCount = computed(
    () =>
      draft().headers.filter(
        (r) => r.enabled && (r.key.trim() !== "" || r.value.trim() !== ""),
      ).length,
  );

  const enabledCookiesCount = computed(
    () =>
      (draft().cookies ?? []).filter(
        (r) => r.enabled && r.key.trim() !== "",
      ).length,
  );

  const serializedCookiePreview = computed(() =>
    serializeCookiesToHeader(draft().cookies ?? []),
  );

  const authBadgeText = computed(() => {
    switch (draft().auth.type) {
      case "bearer":
        return "Bearer";
      case "basic":
        return "Basic";
      case "apikey":
        return "Key";
      default:
        return "";
    }
  });

  const bodyBadgeText = computed(() => {
    const body = draft().body;
    if (body.mode === "none") return "";
    if (body.mode === "raw") return body.rawLanguage.toUpperCase();
    if (body.mode === "urlencoded") {
      const n = body.urlencoded.filter(
        (r) => r.enabled && r.key.trim() !== "",
      ).length;
      return n > 0 ? `URL·${n}` : "URL";
    }
    const n = body.formdata.filter(
      (r) => r.enabled && r.key.trim() !== "",
    ).length;
    return n > 0 ? `Form·${n}` : "Form";
  });

  const hasCustomSettings = computed(
    () =>
      draft().settings.timeoutMs !== 30000 || !draft().settings.followRedirects,
  );

  const scriptBadgeText = computed(() => {
    const s = ensureScripts(draft().scripts);
    const hasPre = s.preRequest.trim().length > 0;
    const hasPost = s.postResponse.trim().length > 0;
    if (hasPre && hasPost) return "Pre·Post";
    if (hasPre) return "Pre";
    if (hasPost) return "Post";
    return "";
  });

  const inheritedScopes = computed(() => {
    const t = tab();
    const chain = resolveRequestScopeChain(
      ws.collections(),
      t.collectionId,
      t.folderId,
      t.savedRequestId,
    );
    const items: {
      kind: "collection" | "folder";
      label: string;
      collectionId: string;
      folderId?: string;
    }[] = [];
    if (chain.collection && hasAnyScript(chain.collection.scripts)) {
      items.push({
        kind: "collection",
        label: chain.collection.name,
        collectionId: chain.collection.id,
      });
    }
    if (chain.collection) {
      for (const fld of chain.ancestorFolders) {
        if (hasAnyScript(fld.scripts)) {
          items.push({
            kind: "folder",
            label: fld.name,
            collectionId: chain.collection.id,
            folderId: fld.id,
          });
        }
      }
    }
    return items;
  });

  const autoHeaderHint = computed(() => {
    const hints: string[] = [];
    const auth = draft().auth;
    if (auth.type === "bearer" || auth.type === "basic") {
      hints.push("Authorization");
    } else if (auth.type === "apikey" && auth.apiKeyIn === "header") {
      hints.push(auth.apiKeyName.trim() || "X-API-Key");
    }
    if (enabledCookiesCount() > 0) {
      hints.push("Cookie");
    }
    const method = draft().method;
    const body = draft().body;
    if (method !== "GET" && method !== "HEAD" && body.mode !== "none") {
      hints.push("Content-Type");
    }
    return hints.length > 0 ? `Auto: ${hints.join(", ")}` : "";
  });

  const rawBodyPlaceholder = computed(() => {
    switch (draft().body.rawLanguage) {
      case "json":
        return '{\n  "key": "value"\n}';
      case "xml":
        return '<?xml version="1.0" encoding="UTF-8"?>\n<root></root>';
      case "html":
        return "<!doctype html>\n<html><body></body></html>";
      default:
        return "Enter raw text body…";
    }
  });

  // Hidden panels stay mounted, so large texts are only pushed into the native
  // multiline editors while their panel is visible (avoids main-thread stalls
  // when opening or switching to tabs with big bodies or scripts).
  const isRawBodyEditorVisible = computed(
    () => tab().activeRequestTab === "body" && draft().body.mode === "raw",
  );
  const isScriptEditorVisible = computed(
    () => tab().activeRequestTab === "scripts",
  );

  // Large raw bodies are shown read-only in the virtualized viewer: a native
  // multiline input holding them stalls the main thread on every update.
  const editLargeBodyTabIds = signal<ReadonlySet<string>>(new Set());
  const isLargeRawBody = computed(
    () => draft().body.raw.length > LARGE_RAW_BODY_EDIT_CHARS,
  );
  const showLargeBodyPreview = computed(
    () => isLargeRawBody() && !editLargeBodyTabIds().has(tab().id),
  );
  const largeBodyDocState = useBodyDocument((): BodyDocumentSource | null => {
    if (!isRawBodyEditorVisible() || !showLargeBodyPreview()) return null;
    const body = draft().body;
    return { owner: body, text: body.raw, language: "text" };
  });
  const largeBodyLines = computed(() => {
    const doc = largeBodyDocState.doc();
    return doc && isRawBodyEditorVisible() && showLargeBodyPreview()
      ? doc.visibleLines([])
      : [];
  });
  const largeBodyHighlight = computed(() => {
    const lang = draft().body.rawLanguage;
    return lang === "json" ? "json" : lang === "xml" || lang === "html" ? "xml" : "text";
  });
  const bodyFormatBusy = signal(false);
  const rawBodyEditorValue = computed(() =>
    isRawBodyEditorVisible() && !showLargeBodyPreview() ? draft().body.raw : "",
  );

  const showGetHeadBodyWarning = computed(
    () =>
      (draft().method === "GET" || draft().method === "HEAD") &&
      draft().body.mode !== "none",
  );

  function updateBody(patch: Partial<BodyConfig>) {
    ws.updateActiveDraft((d) => ({
      ...d,
      body: { ...d.body, ...patch },
    }));
  }

  function applyHeaderPreset(
    label: string,
    entries: ReadonlyArray<readonly [string, string]>,
  ) {
    ws.updateActiveDraft((d) => ({
      ...d,
      headers: upsertHeaderRows(d.headers, entries),
    }));
    ws.showToast(`Applied ${label} header preset`, "info");
  }

  function handleParseRawCookies() {
    const raw = rawCookieInput().trim();
    if (!raw) {
      ws.showToast("Enter or paste a Cookie header string first", "info");
      return;
    }
    const parsed = parseCookieHeaderString(raw, true);
    if (parsed.length === 0) {
      ws.showToast("No valid cookies found (expected name=value; ...)", "error");
      return;
    }
    ws.updateActiveDraft((d) => ({
      ...d,
      cookies: upsertCookieRows(d.cookies, parsed),
    }));
    rawCookieInput.set("");
    ws.showToast(
      `Parsed ${parsed.length} cookie${parsed.length === 1 ? "" : "s"}`,
      "success",
    );
  }

  function handleClearAllCookies() {
    ws.updateActiveDraft((d) => ({ ...d, cookies: [] }));
    ws.showToast("Cleared request cookies", "info");
  }

  async function formatRawJson(mode: "beautify" | "minify") {
    const raw = draft().body.raw;
    if (!raw.trim()) {
      bodyJsonError.set("");
      ws.showToast("Request body is empty", "info");
      return;
    }
    const tabId = tab().id;
    let result: { ok: true; text: string } | { ok: false; error: string };
    if (raw.length <= LARGE_RAW_BODY_EDIT_CHARS) {
      const res = mode === "beautify" ? formatJsonPretty(raw, 2) : minifyJson(raw);
      result = res.ok
        ? { ok: true, text: "formatted" in res ? res.formatted : res.minified }
        : { ok: false, error: res.error };
    } else {
      // Large bodies are formatted natively, off the engine thread.
      bodyFormatBusy.set(true);
      try {
        const text =
          mode === "beautify"
            ? await BodyFormat.prettyJson(raw)
            : await BodyFormat.minifyJson(raw);
        result = { ok: true, text };
      } catch (e) {
        result = { ok: false, error: e instanceof Error ? e.message : String(e) };
      } finally {
        bodyFormatBusy.set(false);
      }
      if (tab().id !== tabId || draft().body.raw !== raw) return;
    }
    if (result.ok) {
      bodyJsonError.set("");
      updateBody({ raw: result.text });
      ws.showToast(mode === "beautify" ? "JSON formatted" : "JSON minified", "success");
    } else {
      bodyJsonError.set(`JSON Error: ${result.error}`);
      ws.showToast("Invalid JSON body", "error");
    }
  }

  function handleBeautifyJson() {
    void formatRawJson("beautify");
  }

  function handleMinifyJson() {
    void formatRawJson("minify");
  }

  async function handleLoadBodyFromFile() {
    const tabId = tab().id;
    try {
      const picked = await Picker.pickFiles({ multiple: false });
      const first = picked[0];
      if (!first) return;
      if (first.status === "tooLarge" || !first.file) {
        ws.showToast(`File "${first.name}" is too large to load`, "error");
        return;
      }
      const text = await first.file.text();
      if (tab().id !== tabId) return;
      bodyJsonError.set("");
      updateBody({ mode: "raw", raw: text });
      ws.showToast(
        `Loaded ${first.name} (${formatByteSize(text.length)})`,
        "success",
      );
    } catch (err) {
      ws.showToast(
        err instanceof Error ? err.message : "Failed to load file",
        "error",
      );
    }
  }

  function handleEditLargeBody() {
    const id = tab().id;
    editLargeBodyTabIds.update((prev) => new Set([...prev, id]));
  }

  function handleExportCurl() {
    const content = ws.exportActiveRequestAsCurl();
    const slug = slugifyFilename(draft().name || "request");
    ws.openExportModal({
      title: "Export Request as cURL",
      format: "curl",
      content,
      suggestedFilename: `${slug}.sh`,
    });
  }

  function addFormDataRow(type: FormDataFieldType) {
    updateBody({
      formdata: [...draft().body.formdata, createFormDataRow("", "", type, true)],
    });
  }

  function updateFormDataRow(id: string, patch: Partial<FormDataRow>) {
    updateBody({
      formdata: draft().body.formdata.map((r) =>
        r.id === id ? { ...r, ...patch } : r,
      ),
    });
  }

  function removeFormDataRow(id: string) {
    updateBody({
      formdata: draft().body.formdata.filter((r) => r.id !== id),
    });
  }

  async function pickFormDataFile(rowId: string) {
    try {
      const picked = await Picker.pickFiles({ multiple: false });
      const first = picked[0];
      if (!first) return;
      if (first.status === "tooLarge" || !first.file) {
        ws.showToast(`File "${first.name}" exceeds size limit`, "error");
        return;
      }
      ws.updateActiveDraft((d) => ({
        ...d,
        body: {
          ...d.body,
          formdata: d.body.formdata.map((r) =>
            r.id === rowId
              ? {
                  ...r,
                  type: "file",
                  fileName: first.name,
                  file: first.file,
                  value: first.name,
                }
              : r,
          ),
        },
      }));
      ws.showToast(`Attached ${first.name}`, "success");
    } catch (err) {
      ws.showToast(
        err instanceof Error ? err.message : "Failed to pick file",
        "error",
      );
    }
  }

  return (
    <View
      testID="request-builder"
      class="flex-col flex-1 bg-background px-3 pt-2.5 pb-2 gap-2"
    >
      {/* Primary Method + URL + Send/Cancel + Save + cURL Bar */}
      <View class="flex-row items-center gap-1.5">
        <DropdownMenu
          triggerTestID="request-method-select"
          optionTestIDPrefix="request-method-opt"
          options={METHOD_OPTIONS}
          value={draft().method}
          onChange={(m) =>
            ws.updateActiveDraft((d) => ({ ...d, method: m as HttpMethod }))
          }
          triggerClass="w-[100px]"
        />
        <Input
          testID="request-url-input"
          value={draft().url}
          placeholder="https://api.example.com/v1/resource"
          autoCapitalize="none"
          autoCorrect={false}
          submitBehavior="submit"
          onChange={({ value }) => ws.setActiveUrl(value)}
          onSubmit={() => {
            void ws.sendActiveRequest();
          }}
          class="flex-1 rounded-(--radius) border border-input bg-card px-2.5 py-1.5 text-xs font-mono text-foreground"
        />
        {/* Single persistent Send/Cancel button (macOS-13-safe: never unmounts) */}
        <AppButton
          testID="request-send-btn"
          label={tab().loading ? "Cancel" : "Send"}
          variant={tab().loading ? "danger" : "primary"}
          size="md"
          onPress={() => {
            if (tab().loading) {
              ws.cancelActiveRequest();
            } else {
              void ws.sendActiveRequest();
            }
          }}
        />
        <AppButton
          testID="request-save-btn"
          label="Save"
          variant="secondary"
          size="md"
          onPress={() => ws.saveActiveTab()}
        />
        <AppButton
          testID="request-export-curl-btn"
          label="cURL"
          variant="ghost"
          size="md"
          accessibilityLabel="Export request as cURL"
          onPress={handleExportCurl}
        />
      </View>

      {/* Live Variable-Resolved URL Preview Strip */}
      <View
        testID="request-resolved-bar"
        class={
          hasUrlVars()
            ? "flex-row items-center gap-2 rounded border border-border/70 bg-muted/40 px-2.5 py-1"
            : "hidden"
        }
      >
        <View
          class={`rounded px-1.5 py-0.5 ${
            unresolvedUrlVars().length > 0
              ? "bg-amber-500/15 border border-amber-500/30"
              : "bg-emerald-500/15 border border-emerald-500/30"
          }`}
        >
          <Text
            testID="request-resolved-status"
            class={`text-[10px] font-semibold ${
              unresolvedUrlVars().length > 0
                ? "text-amber-400"
                : "text-emerald-400"
            }`}
          >
            {unresolvedUrlVars().length > 0
              ? `Unresolved: ${unresolvedUrlVars().join(", ")}`
              : "Resolved"}
          </Text>
        </View>
        <Text
          testID="request-resolved-url"
          class="flex-1 text-[11px] font-mono text-muted-foreground line-clamp-1"
        >
          {resolvedUrl()}
        </Text>
      </View>

      {/* Request Sub-Tabs + Inline Request Name */}
      <View class="flex-row items-center justify-between border-b border-border gap-2">
        <Tabs
          orientation="horizontal"
          accessibilityLabel="Request sections"
          class="flex-row items-center gap-4"
        >
          <Tab
            testID="req-tab-params"
            selected={tab().activeRequestTab === "params"}
            onPress={() => ws.setActiveRequestSubTab("params")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                tab().activeRequestTab === "params"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Params
            </Text>
            <View
              testID="req-tab-params-badge"
              class={
                enabledParamsCount() > 0
                  ? "rounded-full bg-primary/15 px-1.5 py-0.5"
                  : "hidden"
              }
            >
              <Text class="text-[10px] font-mono font-semibold text-primary">
                {String(enabledParamsCount())}
              </Text>
            </View>
          </Tab>

          <Tab
            testID="req-tab-auth"
            selected={tab().activeRequestTab === "auth"}
            onPress={() => ws.setActiveRequestSubTab("auth")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                tab().activeRequestTab === "auth"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Auth
            </Text>
            <View
              testID="req-tab-auth-badge"
              class={
                authBadgeText()
                  ? "rounded-full bg-emerald-500/15 px-1.5 py-0.5"
                  : "hidden"
              }
            >
              <Text class="text-[10px] font-mono font-semibold text-emerald-400">
                {authBadgeText()}
              </Text>
            </View>
          </Tab>

          <Tab
            testID="req-tab-headers"
            selected={tab().activeRequestTab === "headers"}
            onPress={() => ws.setActiveRequestSubTab("headers")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                tab().activeRequestTab === "headers"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Headers
            </Text>
            <View
              testID="req-tab-headers-badge"
              class={
                enabledHeadersCount() > 0
                  ? "rounded-full bg-primary/15 px-1.5 py-0.5"
                  : "hidden"
              }
            >
              <Text class="text-[10px] font-mono font-semibold text-primary">
                {String(enabledHeadersCount())}
              </Text>
            </View>
          </Tab>

          <Tab
            testID="req-tab-cookies"
            selected={tab().activeRequestTab === "cookies"}
            onPress={() => ws.setActiveRequestSubTab("cookies")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                tab().activeRequestTab === "cookies"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Cookies
            </Text>
            <View
              testID="req-tab-cookies-badge"
              class={
                enabledCookiesCount() > 0
                  ? "rounded-full bg-primary/15 px-1.5 py-0.5"
                  : "hidden"
              }
            >
              <Text class="text-[10px] font-mono font-semibold text-primary">
                {String(enabledCookiesCount())}
              </Text>
            </View>
          </Tab>

          <Tab
            testID="req-tab-body"
            selected={tab().activeRequestTab === "body"}
            onPress={() => ws.setActiveRequestSubTab("body")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                tab().activeRequestTab === "body"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Body
            </Text>
            <View
              testID="req-tab-body-badge"
              class={
                bodyBadgeText()
                  ? "rounded-full bg-primary/15 px-1.5 py-0.5"
                  : "hidden"
              }
            >
              <Text class="text-[10px] font-mono font-semibold text-primary">
                {bodyBadgeText()}
              </Text>
            </View>
          </Tab>

          <Tab
            testID="req-tab-scripts"
            selected={tab().activeRequestTab === "scripts"}
            onPress={() => ws.setActiveRequestSubTab("scripts")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                tab().activeRequestTab === "scripts"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Scripts
            </Text>
            <View
              testID="req-tab-scripts-badge"
              class={
                scriptBadgeText()
                  ? "rounded-full bg-emerald-500/15 px-1.5 py-0.5"
                  : "hidden"
              }
            >
              <Text class="text-[10px] font-mono font-semibold text-emerald-400">
                {scriptBadgeText()}
              </Text>
            </View>
          </Tab>

          <Tab
            testID="req-tab-assertions"
            selected={tab().activeRequestTab === "assertions"}
            onPress={() => ws.setActiveRequestSubTab("assertions")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                tab().activeRequestTab === "assertions"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Assertions
            </Text>
            <View
              testID="req-tab-assertions-badge"
              class={checksCount() > 0 ? "rounded-full bg-sky-500/15 px-1.5 py-0.5" : "hidden"}
            >
              <Text class="text-[10px] font-mono font-semibold text-sky-400">
                {String(checksCount())}
              </Text>
            </View>
          </Tab>

          <Tab
            testID="req-tab-settings"
            selected={tab().activeRequestTab === "settings"}
            onPress={() => ws.setActiveRequestSubTab("settings")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                tab().activeRequestTab === "settings"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Settings
            </Text>
            <Text
              class={
                hasCustomSettings()
                  ? "text-xs font-bold text-primary"
                  : "hidden"
              }
            >
              •
            </Text>
          </Tab>
        </Tabs>

        <Input
          testID="request-name-input"
          value={draft().name}
          placeholder="Untitled Request"
          onChange={({ value }) =>
            ws.updateActiveDraft((d) => ({ ...d, name: value }))
          }
          class="w-[176px] mb-1 rounded border border-transparent hover:border-border focus:border-input bg-transparent px-2 py-0.5 text-[11px] font-medium text-muted-foreground focus:text-foreground text-right"
        />
      </View>

      {/* Active Sub-Tab Body (all 5 panels stay mounted via Visible) */}
      <View class="flex-col flex-1">
        {/* 1. PARAMS */}
        <Visible when={tab().activeRequestTab === "params"} testID="req-pane-params">
          <View
            testID="path-vars-section"
            class={pathVariableRows().length > 0 ? "flex-col gap-1.5 pb-2 mb-1 border-b border-border" : "hidden"}
          >
            <Text class="text-[11px] font-semibold uppercase text-muted-foreground">
              Path Variables
            </Text>
            <List
              bounces={false}
              estimatedItemSize={30}
              each={pathVariableRows()}
              keyExtractor={(r) => r.key}
              style={{ height: Math.min(pathVariableRows().length, 4) * 34 }}
              contentClass="gap-1"
            >
              {(row, index) => (
                <View class="flex-row items-center gap-2 px-1">
                  <Text class="w-[160px] text-xs font-mono font-semibold text-amber-400">
                    {`:${row().key}`}
                  </Text>
                  <Input
                    testID={`path-var-value-${index()}`}
                    value={row().value}
                    placeholder="Value (supports {{variables}})"
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={({ value }) => setPathVariable(row().key, { value })}
                    class="flex-1 rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
                  />
                  <Input
                    testID={`path-var-desc-${index()}`}
                    value={row().description ?? ""}
                    placeholder="Description"
                    onChange={({ value }) => setPathVariable(row().key, { description: value })}
                    class="w-[200px] rounded border border-input bg-card px-2 py-1 text-xs text-muted-foreground"
                  />
                </View>
              )}
            </List>
          </View>
          <KeyValueTable
            rows={draft().params}
            onChange={(rows) => ws.setActiveParams(rows)}
            keyPlaceholder="Parameter"
            valuePlaceholder="Value"
            addLabel="+ Add Param"
            testIDPrefix="params"
            emptyHint="Query parameters sync automatically with the URL bar above."
          />
        </Visible>

        {/* 2. AUTH */}
        <Visible
          when={tab().activeRequestTab === "auth"}
          testID="req-pane-auth"
          class="flex-col flex-1 gap-2.5"
        >
          <View class="flex-row items-center justify-between gap-2 border-b border-border pb-2">
            <View class="flex-row items-center gap-2.5">
              <Text class="text-xs font-medium text-muted-foreground">
                Auth Type
              </Text>
              <DropdownMenu
                triggerTestID="auth-type-select"
                optionTestIDPrefix="auth-type-opt"
                options={AUTH_TYPE_OPTIONS}
                value={draft().auth.type}
                onChange={(val) =>
                  ws.updateActiveDraft((d) => ({
                    ...d,
                    auth: { ...d.auth, type: val as AuthType },
                  }))
                }
                triggerClass="w-[156px]"
              />
            </View>
            <View class={draft().auth.type !== "none" ? "" : "hidden"}>
              <AppButton
                testID="auth-secret-toggle"
                label={maskSecrets() ? "Show Secret" : "Hide Secret"}
                variant="ghost"
                size="xs"
                onPress={() => maskSecrets.update((v) => !v)}
              />
            </View>
          </View>

          <Scroll bounces={false} class="flex-1">
            <View class="flex-col gap-3 pb-2">
              <Visible
                when={draft().auth.type === "none"}
                testID="auth-pane-none"
                class="flex-col rounded border border-border/70 bg-muted/30 p-3 gap-1"
              >
                <Text class="text-xs font-medium text-foreground">
                  No Authorization Configured
                </Text>
                <Text class="text-[11px] text-muted-foreground">
                  Select Bearer Token, Basic Auth, or API Key above to attach credentials automatically.
                </Text>
              </Visible>

              <Visible
                when={draft().auth.type === "bearer"}
                testID="auth-pane-bearer"
                class="flex-col gap-2 max-w-[560px]"
              >
                <View class="flex-col gap-1">
                  <Text class="text-[11px] font-semibold text-muted-foreground uppercase">
                    Token
                  </Text>
                  <Input
                    testID="auth-bearer-token"
                    value={draft().auth.bearerToken}
                    masked={maskSecrets()}
                    placeholder="Enter bearer token or {{accessToken}}"
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={({ value }) =>
                      ws.updateActiveDraft((d) => ({
                        ...d,
                        auth: { ...d.auth, bearerToken: value },
                      }))
                    }
                    class="rounded border border-input bg-card px-2.5 py-1.5 text-xs font-mono text-foreground"
                  />
                </View>
                <Text class="text-[11px] text-muted-foreground">
                  Injected as Authorization: Bearer &lt;token&gt; header. Supports {"{{variable}}"} interpolation.
                </Text>
              </Visible>

              <Visible
                when={draft().auth.type === "basic"}
                testID="auth-pane-basic"
                class="flex-col gap-2.5 max-w-[560px]"
              >
                <View class="flex-row items-center gap-3">
                  <View class="flex-col flex-1 gap-1">
                    <Text class="text-[11px] font-semibold text-muted-foreground uppercase">
                      Username
                    </Text>
                    <Input
                      testID="auth-basic-username"
                      value={draft().auth.basicUsername}
                      placeholder="Username"
                      autoCapitalize="none"
                      autoCorrect={false}
                      onChange={({ value }) =>
                        ws.updateActiveDraft((d) => ({
                          ...d,
                          auth: { ...d.auth, basicUsername: value },
                        }))
                      }
                      class="rounded border border-input bg-card px-2.5 py-1.5 text-xs font-mono text-foreground"
                    />
                  </View>
                  <View class="flex-col flex-1 gap-1">
                    <Text class="text-[11px] font-semibold text-muted-foreground uppercase">
                      Password
                    </Text>
                    <Input
                      testID="auth-basic-password"
                      value={draft().auth.basicPassword}
                      masked={maskSecrets()}
                      placeholder="Password"
                      autoCapitalize="none"
                      autoCorrect={false}
                      onChange={({ value }) =>
                        ws.updateActiveDraft((d) => ({
                          ...d,
                          auth: { ...d.auth, basicPassword: value },
                        }))
                      }
                      class="rounded border border-input bg-card px-2.5 py-1.5 text-xs font-mono text-foreground"
                    />
                  </View>
                </View>
                <Text class="text-[11px] text-muted-foreground">
                  Encoded as UTF-8 safe Authorization: Basic &lt;base64&gt; header on send.
                </Text>
              </Visible>

              <Visible
                when={draft().auth.type === "apikey"}
                testID="auth-pane-apikey"
                class="flex-col gap-2.5 max-w-[600px]"
              >
                <View class="flex-row items-center gap-2.5">
                  <View class="flex-col flex-1 gap-1">
                    <Text class="text-[11px] font-semibold text-muted-foreground uppercase">
                      Key Name
                    </Text>
                    <Input
                      testID="auth-apikey-name"
                      value={draft().auth.apiKeyName}
                      placeholder="X-API-Key"
                      autoCapitalize="none"
                      autoCorrect={false}
                      onChange={({ value }) =>
                        ws.updateActiveDraft((d) => ({
                          ...d,
                          auth: { ...d.auth, apiKeyName: value },
                        }))
                      }
                      class="rounded border border-input bg-card px-2.5 py-1.5 text-xs font-mono text-foreground"
                    />
                  </View>
                  <View class="flex-col flex-1 gap-1">
                    <Text class="text-[11px] font-semibold text-muted-foreground uppercase">
                      Value
                    </Text>
                    <Input
                      testID="auth-apikey-value"
                      value={draft().auth.apiKeyValue}
                      masked={maskSecrets()}
                      placeholder="Enter API key or {{apiKey}}"
                      autoCapitalize="none"
                      autoCorrect={false}
                      onChange={({ value }) =>
                        ws.updateActiveDraft((d) => ({
                          ...d,
                          auth: { ...d.auth, apiKeyValue: value },
                        }))
                      }
                      class="rounded border border-input bg-card px-2.5 py-1.5 text-xs font-mono text-foreground"
                    />
                  </View>
                  <View class="flex-col gap-1">
                    <Text class="text-[11px] font-semibold text-muted-foreground uppercase">
                      Add To
                    </Text>
                    <DropdownMenu
                      triggerTestID="auth-apikey-in-select"
                      optionTestIDPrefix="auth-apikey-in-opt"
                      options={API_KEY_IN_OPTIONS}
                      value={draft().auth.apiKeyIn}
                      onChange={(val) =>
                        ws.updateActiveDraft((d) => ({
                          ...d,
                          auth: { ...d.auth, apiKeyIn: val as ApiKeyLocation },
                        }))
                      }
                      triggerClass="w-[132px]"
                      align="end"
                    />
                  </View>
                </View>
              </Visible>
            </View>
          </Scroll>
        </Visible>

        {/* 3. HEADERS */}
        <Visible
          when={tab().activeRequestTab === "headers"}
          testID="req-pane-headers"
          class="flex-col flex-1 gap-1.5"
        >
          <View class="flex-row items-center justify-between gap-2 pb-1">
            <View class="flex-row items-center gap-1.5">
              <Text class="text-[11px] text-muted-foreground">Presets:</Text>
              <AppButton
                testID="header-preset-json"
                label="JSON"
                variant="ghost"
                size="xs"
                onPress={() =>
                  applyHeaderPreset("JSON", [
                    ["Content-Type", "application/json"],
                    ["Accept", "application/json"],
                  ])
                }
              />
              <AppButton
                testID="header-preset-accept"
                label="Accept */*"
                variant="ghost"
                size="xs"
                onPress={() =>
                  applyHeaderPreset("Accept", [["Accept", "*/*"]])
                }
              />
              <AppButton
                testID="header-preset-nocache"
                label="No-Cache"
                variant="ghost"
                size="xs"
                onPress={() =>
                  applyHeaderPreset("No-Cache", [["Cache-Control", "no-cache"]])
                }
              />
              <AppButton
                testID="header-preset-ua"
                label="User-Agent"
                variant="ghost"
                size="xs"
                onPress={() =>
                  applyHeaderPreset("User-Agent", [
                    ["User-Agent", "Rustman/1.0"],
                  ])
                }
              />
            </View>
            <Text
              testID="headers-auto-hint"
              class={
                autoHeaderHint()
                  ? "text-[11px] font-mono text-muted-foreground"
                  : "hidden"
              }
            >
              {autoHeaderHint()}
            </Text>
          </View>

          <KeyValueTable
            rows={draft().headers}
            onChange={(rows) =>
              ws.updateActiveDraft((d) => ({ ...d, headers: rows }))
            }
            keyPlaceholder="Header"
            valuePlaceholder="Value"
            addLabel="+ Add Header"
            testIDPrefix="headers"
            emptyHint="Add custom HTTP headers or apply a quick preset above."
          />
        </Visible>

        {/* 3b. COOKIES */}
        <Visible
          when={tab().activeRequestTab === "cookies"}
          testID="req-pane-cookies"
          class="flex-col flex-1 gap-1.5"
        >
          <View class="flex-row items-center gap-1.5 pb-1">
            <Input
              testID="cookies-raw-input"
              value={rawCookieInput()}
              placeholder="Paste raw Cookie header (e.g. session=abc; theme=dark)"
              autoCapitalize="none"
              autoCorrect={false}
              submitBehavior="submit"
              onChange={({ value }) => rawCookieInput.set(value)}
              onSubmit={handleParseRawCookies}
              class="flex-1 rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
            />
            <AppButton
              testID="cookies-raw-parse-btn"
              label="Parse"
              variant="secondary"
              size="xs"
              onPress={handleParseRawCookies}
            />
            <View
              class={(draft().cookies ?? []).length > 0 ? "" : "hidden"}
            >
              <AppButton
                testID="cookies-clear-btn"
                label="Clear All"
                variant="ghost"
                size="xs"
                onPress={handleClearAllCookies}
              />
            </View>
          </View>

          <View
            testID="cookies-preview-bar"
            class={
              serializedCookiePreview()
                ? "flex-row items-center gap-2 rounded border border-border/70 bg-muted/40 px-2 py-1"
                : "hidden"
            }
          >
            <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
              Cookie
            </Text>
            <Text
              testID="cookies-preview-text"
              class="flex-1 text-[11px] font-mono text-foreground line-clamp-1"
            >
              {serializedCookiePreview()}
            </Text>
          </View>

          <KeyValueTable
            rows={draft().cookies ?? []}
            onChange={(rows) =>
              ws.updateActiveDraft((d) => ({ ...d, cookies: rows }))
            }
            keyPlaceholder="Cookie Name"
            valuePlaceholder="Cookie Value"
            addLabel="+ Add Cookie"
            testIDPrefix="cookies"
            emptyHint="Add request cookies below or paste a raw Cookie header string above. Supports {{variable}} interpolation."
          />
        </Visible>

        {/* 4. BODY */}
        <Visible
          when={tab().activeRequestTab === "body"}
          testID="req-pane-body"
          class="flex-col flex-1 gap-2"
        >
          {/* Body mode selector + raw language/format controls */}
          <View class="flex-row items-center justify-between gap-2 border-b border-border pb-2">
            <View class="flex-row items-center gap-1">
              {BODY_MODES.map((m) => (
                <Button
                  testID={`body-mode-${m.value}`}
                  selected={draft().body.mode === m.value}
                  onPress={() => {
                    bodyJsonError.set("");
                    updateBody({ mode: m.value });
                  }}
                  class={`rounded-(--radius) border px-2.5 py-1 ${
                    draft().body.mode === m.value
                      ? "bg-primary/15 border-primary/50"
                      : "bg-transparent border-transparent hover:bg-accent"
                  }`}
                >
                  <Text
                    class={`text-[11px] font-medium ${
                      draft().body.mode === m.value
                        ? "text-primary font-semibold"
                        : "text-muted-foreground"
                    }`}
                  >
                    {m.label}
                  </Text>
                </Button>
              ))}
            </View>

            <View
              class={
                draft().body.mode === "raw"
                  ? "flex-row items-center gap-1.5"
                  : "hidden"
              }
            >
              <DropdownMenu
                triggerTestID="body-raw-lang-select"
                optionTestIDPrefix="body-raw-lang-opt"
                options={RAW_LANG_OPTIONS}
                value={draft().body.rawLanguage}
                onChange={(lang) => {
                  bodyJsonError.set("");
                  updateBody({ rawLanguage: lang as RawBodyLanguage });
                }}
                triggerClass="w-[88px] py-1"
                align="end"
              />
              <View
                class={
                  draft().body.rawLanguage === "json"
                    ? "flex-row items-center gap-1"
                    : "hidden"
                }
              >
                <AppButton
                  testID="body-beautify-btn"
                  label={bodyFormatBusy() ? "Formatting…" : "Beautify"}
                  variant="secondary"
                  size="xs"
                  onPress={handleBeautifyJson}
                />
                <AppButton
                  testID="body-minify-btn"
                  label="Minify"
                  variant="secondary"
                  size="xs"
                  onPress={handleMinifyJson}
                />
              </View>
              <AppButton
                testID="body-load-file-btn"
                label="Load File…"
                variant="ghost"
                size="xs"
                onPress={() => void handleLoadBodyFromFile()}
              />
            </View>
          </View>

          {/* GET/HEAD body warning */}
          <View
            testID="body-get-warning"
            class={
              showGetHeadBodyWarning()
                ? "flex-row items-center rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1"
                : "hidden"
            }
          >
            <Text class="text-[11px] text-amber-400">
              GET and HEAD requests ignore the body when executed over HTTP.
            </Text>
          </View>

          {/* Inline JSON syntax error banner */}
          <View
            class={
              bodyJsonError() &&
              draft().body.mode === "raw" &&
              draft().body.rawLanguage === "json"
                ? "flex-row items-center rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1"
                : "hidden"
            }
          >
            <Text
              testID="body-json-error"
              class="text-[11px] font-mono text-rose-400"
            >
              {bodyJsonError()}
            </Text>
          </View>

          {/* Body mode views (persistent Visible panels) */}
          <View class="flex-col flex-1">
            <Visible
              when={draft().body.mode === "none"}
              testID="body-pane-none"
              class="flex-1 items-center justify-center rounded border border-border/60 bg-muted/20 p-4"
            >
              <Text class="text-xs text-muted-foreground">
                This request does not have a body.
              </Text>
            </Visible>

            <Visible
              when={draft().body.mode === "raw"}
              testID="body-pane-raw"
              class="flex-col flex-1"
            >
              <View
                testID="body-large-preview"
                class={showLargeBodyPreview() ? "flex-col flex-1 gap-1.5" : "hidden"}
              >
                <View class="flex-row items-center justify-between gap-2 rounded border border-sky-500/30 bg-sky-500/10 px-2.5 py-1">
                  <Text class="flex-1 text-[11px] text-foreground">
                    {`Large body (${formatByteSize(draft().body.raw.length)}): shown read-only so the app stays responsive.`}
                  </Text>
                  <AppButton
                    testID="body-large-edit-btn"
                    label="Edit Anyway"
                    variant="ghost"
                    size="xs"
                    onPress={handleEditLargeBody}
                  />
                  <AppButton
                    testID="body-large-clear-btn"
                    label="Clear"
                    variant="ghost"
                    size="xs"
                    onPress={() => updateBody({ raw: "" })}
                  />
                </View>
                <BodyDocumentViewer
                  doc={largeBodyDocState.doc()}
                  highlight={largeBodyHighlight()}
                  visibleLines={largeBodyLines()}
                  foldedLines={EMPTY_LINE_SET}
                  searchVersion={0}
                  searchActive={false}
                  activeMatchIndex={0}
                  activeMatchLine={-1}
                  wordWrap={true}
                  testID="body-large-preview-list"
                />
              </View>
              <Input
                testID="body-raw-input"
                multiline
                submitBehavior="newline"
                value={rawBodyEditorValue()}
                placeholder={rawBodyPlaceholder()}
                autoCapitalize="none"
                autoCorrect={false}
                onChange={({ value }) => {
                  if (!isRawBodyEditorVisible() || showLargeBodyPreview()) return;
                  if (bodyJsonError()) bodyJsonError.set("");
                  updateBody({ raw: value });
                }}
                class={
                  showLargeBodyPreview()
                    ? "hidden"
                    : "flex-1 rounded-(--radius) border border-input bg-card p-2.5 text-xs font-mono text-foreground"
                }
              />
            </Visible>

            <Visible
              when={draft().body.mode === "urlencoded"}
              testID="body-pane-urlencoded"
              class="flex-col flex-1"
            >
              <KeyValueTable
                rows={draft().body.urlencoded}
                onChange={(rows) => updateBody({ urlencoded: rows })}
                keyPlaceholder="Field"
                valuePlaceholder="Value"
                addLabel="+ Add Field"
                testIDPrefix="body-urlencoded"
                emptyHint="Sent as application/x-www-form-urlencoded key-value pairs."
              />
            </Visible>

            <Visible
              when={draft().body.mode === "formdata"}
              testID="body-pane-formdata"
              class="flex-col flex-1 gap-2"
            >
              {/* FormData table header */}
              <View class="flex-row items-center border-b border-border pb-1.5 px-1 gap-2">
                <View class="w-6" />
                <Text class="flex-1 text-[11px] font-semibold text-muted-foreground uppercase">
                  Key
                </Text>
                <Text class="w-[62px] text-[11px] font-semibold text-muted-foreground uppercase">
                  Type
                </Text>
                <Text class="flex-1 text-[11px] font-semibold text-muted-foreground uppercase">
                  Value / File
                </Text>
                <View class="w-7" />
              </View>

              <View
                class={
                  draft().body.formdata.length === 0
                    ? "flex-1 py-3 px-2"
                    : "hidden"
                }
              >
                <Text class="text-xs text-muted-foreground">
                  No multipart form-data fields yet. Add a text or file field below.
                </Text>
              </View>

              <List
                testID="formdata-list"
                bounces={false}
                each={draft().body.formdata}
                keyExtractor={(r) => r.id}
                class={draft().body.formdata.length > 0 ? "flex-1" : "hidden"}
                contentClass="gap-1.5 pb-2"
              >
                {(row, index) => (
                  <View class="flex-row items-center gap-2 px-1">
                    <Checkbox
                      testID={`formdata-check-${index()}`}
                      checked={row().enabled}
                      onChange={({ checked }) =>
                        updateFormDataRow(row().id, { enabled: checked })
                      }
                      accessibilityLabel={`Toggle ${row().key || "form field"}`}
                      indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
                      indicator={
                        <Text
                          class={
                            row().enabled
                              ? "text-[10px] font-bold text-primary-foreground"
                              : "text-[10px] opacity-0"
                          }
                        >
                          ✓
                        </Text>
                      }
                    />

                    <Input
                      testID={`formdata-key-${index()}`}
                      value={row().key}
                      placeholder="Field key"
                      autoCapitalize="none"
                      autoCorrect={false}
                      onChange={({ value }) =>
                        updateFormDataRow(row().id, { key: value })
                      }
                      class="flex-1 rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
                    />

                    {/* Single persistent type toggle button (macOS-13-safe) */}
                    <Button
                      testID={`formdata-type-${index()}`}
                      accessibilityLabel={`Switch field type (${row().type})`}
                      onPress={() =>
                        updateFormDataRow(row().id, {
                          type: row().type === "text" ? "file" : "text",
                        })
                      }
                      class="w-[62px] rounded border border-border bg-secondary hover:bg-accent px-2 py-1 items-center justify-center"
                    >
                      <Text class="text-[11px] font-mono font-medium text-secondary-foreground">
                        {row().type === "file" ? "File" : "Text"}
                      </Text>
                    </Button>

                    {/* Value cell: persistent text + file controls (no <If>) */}
                    <View class="flex-row flex-1 items-center">
                      <View
                        class={
                          row().type === "text" ? "flex-row flex-1" : "hidden"
                        }
                      >
                        <Input
                          testID={`formdata-value-${index()}`}
                          value={row().value}
                          placeholder="Value"
                          autoCapitalize="none"
                          autoCorrect={false}
                          onChange={({ value }) =>
                            updateFormDataRow(row().id, { value })
                          }
                          class="flex-1 rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
                        />
                      </View>

                      <View
                        class={
                          row().type === "file"
                            ? "flex-row flex-1 items-center gap-1.5"
                            : "hidden"
                        }
                      >
                        <AppButton
                          testID={`formdata-pick-${index()}`}
                          label={row().fileName ? "Change" : "Select File"}
                          variant="secondary"
                          size="xs"
                          onPress={() => void pickFormDataFile(row().id)}
                        />
                        <Text
                          testID={`formdata-filename-${index()}`}
                          class="flex-1 text-xs font-mono text-muted-foreground line-clamp-1"
                        >
                          {row().fileName || "No file chosen"}
                        </Text>
                        <Button
                          testID={`formdata-clearfile-${index()}`}
                          accessibilityLabel="Clear attached file"
                          onPress={() =>
                            updateFormDataRow(row().id, {
                              fileName: undefined,
                              file: null,
                              value: "",
                            })
                          }
                          class={
                            row().fileName
                              ? "px-1.5 py-0.5 rounded hover:bg-accent"
                              : "hidden"
                          }
                        >
                          <Text class="text-[11px] text-muted-foreground">
                            ×
                          </Text>
                        </Button>
                      </View>
                    </View>

                    <Button
                      testID={`formdata-del-${index()}`}
                      accessibilityLabel="Delete form-data row"
                      onPress={() => removeFormDataRow(row().id)}
                      class="w-7 h-7 items-center justify-center rounded hover:bg-destructive/20"
                    >
                      <Text class="text-xs text-muted-foreground">×</Text>
                    </Button>
                  </View>
                )}
              </List>

              <View class="flex-row items-center gap-2 pt-0.5">
                <AppButton
                  testID="formdata-add-text"
                  label="+ Add Text Field"
                  variant="secondary"
                  size="xs"
                  onPress={() => addFormDataRow("text")}
                />
                <AppButton
                  testID="formdata-add-file"
                  label="+ Add File Field"
                  variant="secondary"
                  size="xs"
                  onPress={() => addFormDataRow("file")}
                />
              </View>
            </Visible>
          </View>
        </Visible>

        {/* 5. SCRIPTS */}
        <Visible
          when={tab().activeRequestTab === "assertions"}
          testID="req-pane-assertions"
          class="flex-col flex-1"
        >
          <AssertionsEditor
            assertions={draft().assertions ?? []}
            extractors={draft().extractors ?? []}
            onAssertionsChange={(rules) => ws.updateActiveDraft((d) => ({ ...d, assertions: rules }))}
            onExtractorsChange={(rules) => ws.updateActiveDraft((d) => ({ ...d, extractors: rules }))}
            testIDPrefix="req-checks"
          />
        </Visible>

        <Visible
          when={tab().activeRequestTab === "scripts"}
          testID="req-pane-scripts"
          class="flex-col flex-1"
        >
          <ScriptEditorPanel
            scripts={ensureScripts(draft().scripts)}
            onChange={(next) =>
              ws.updateActiveDraft((d) => ({ ...d, scripts: next }))
            }
            active={isScriptEditorVisible()}
            testIDPrefix="script"
            headerExtra={
              inheritedScopes().length > 0 ? (
                <View
                  testID="script-inherited-banner"
                  class="flex-row items-center flex-1 gap-2 rounded border border-sky-500/30 bg-sky-500/10 px-2.5 py-1"
                >
                  <Text class="text-[10px] font-semibold uppercase text-sky-400">
                    Inherited
                  </Text>
                  <Text class="flex-1 text-[11px] font-mono text-foreground line-clamp-1">
                    {inheritedScopes()
                      .map((s) => `${s.kind === "collection" ? "Collection" : "Folder"}: ${s.label}`)
                      .join(" › ")}
                  </Text>
                  <AppButton
                    testID="script-inherited-open-btn"
                    label="Inspect"
                    variant="ghost"
                    size="xs"
                    onPress={() => {
                      const first = inheritedScopes()[0];
                      if (!first) return;
                      if (first.kind === "collection") {
                        ws.openScopeInspector({
                          kind: "collection",
                          collectionId: first.collectionId,
                        });
                      } else if (first.folderId) {
                        ws.openScopeInspector({
                          kind: "folder",
                          collectionId: first.collectionId,
                          folderId: first.folderId,
                        });
                      }
                    }}
                  />
                </View>
              ) : undefined
            }
          />
        </Visible>

        {/* 6. SETTINGS */}
        <Visible
          when={tab().activeRequestTab === "settings"}
          testID="req-pane-settings"
          class="flex-col flex-1"
        >
          <Scroll bounces={false} class="flex-1">
            <View class="flex-col gap-3 max-w-[640px] py-1">
              {/* Timeout Setting */}
              <View class="flex-col gap-2 rounded-(--radius) border border-border bg-card/60 p-3">
                <View class="flex-row items-center justify-between gap-4">
                  <View class="flex-col flex-1 gap-0.5">
                    <Text class="text-xs font-semibold text-foreground">
                      Request Timeout (ms)
                    </Text>
                    <Text class="text-[11px] text-muted-foreground">
                      Abort the request if no response arrives within this duration. Set 0 to disable.
                    </Text>
                  </View>
                  <Input
                    testID="settings-timeout-input"
                    value={String(draft().settings.timeoutMs)}
                    placeholder="30000"
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={({ value }) => {
                      const digits = value.replace(/[^0-9]/g, "");
                      const parsed =
                        digits === "" ? 0 : Math.min(300000, parseInt(digits, 10));
                      ws.updateActiveDraft((d) => ({
                        ...d,
                        settings: {
                          ...d.settings,
                          timeoutMs: Number.isFinite(parsed) ? parsed : 0,
                        },
                      }));
                    }}
                    class="w-[116px] rounded border border-input bg-background px-2.5 py-1 text-xs font-mono text-foreground text-right"
                  />
                </View>

                <View class="flex-row items-center gap-1.5">
                  <Text class="text-[11px] text-muted-foreground mr-1">
                    Presets:
                  </Text>
                  {TIMEOUT_PRESETS.map((preset) => (
                    <Button
                      testID={`settings-timeout-preset-${preset.ms}`}
                      selected={draft().settings.timeoutMs === preset.ms}
                      onPress={() =>
                        ws.updateActiveDraft((d) => ({
                          ...d,
                          settings: { ...d.settings, timeoutMs: preset.ms },
                        }))
                      }
                      class={`rounded border px-2 py-0.5 ${
                        draft().settings.timeoutMs === preset.ms
                          ? "bg-primary/15 border-primary/50"
                          : "bg-secondary/60 border-border hover:bg-accent"
                      }`}
                    >
                      <Text
                        class={`text-[11px] font-mono ${
                          draft().settings.timeoutMs === preset.ms
                            ? "text-primary font-semibold"
                            : "text-muted-foreground"
                        }`}
                      >
                        {preset.label}
                      </Text>
                    </Button>
                  ))}
                </View>
              </View>

              {/* Follow Redirects Setting */}
              <View class="flex-row items-center justify-between gap-4 rounded-(--radius) border border-border bg-card/60 p-3">
                <View class="flex-col flex-1 gap-0.5">
                  <Text class="text-xs font-semibold text-foreground">
                    Follow Redirects
                  </Text>
                  <Text class="text-[11px] text-muted-foreground">
                    Automatically follow HTTP 3xx responses. Turn off to inspect 301/302 Location headers directly.
                  </Text>
                </View>
                <View class="flex-row items-center gap-2">
                  <Text
                    testID="settings-redirects-status"
                    class="text-[11px] font-mono text-muted-foreground"
                  >
                    {draft().settings.followRedirects ? "ON" : "OFF"}
                  </Text>
                  <Switch
                    testID="settings-redirects-switch"
                    checked={draft().settings.followRedirects}
                    accessibilityLabel="Follow Redirects"
                    onChange={({ checked }) =>
                      ws.updateActiveDraft((d) => ({
                        ...d,
                        settings: { ...d.settings, followRedirects: checked },
                      }))
                    }
                    trackClass="w-9 h-5 rounded-full bg-secondary border border-border p-0.5 flex-row items-center checked:bg-primary checked:border-primary checked:justify-end"
                    thumbClass="w-3.5 h-3.5 rounded-full bg-white"
                  />
                </View>
              </View>
            </View>
          </Scroll>
        </Visible>
      </View>
    </View>
  );
}
