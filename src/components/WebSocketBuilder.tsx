/**
 * WebSocketBuilder pane for Rustman.
 *
 * CRITICAL NSH 0.8.1 + macOS 13.7.8 constraints obeyed strictly:
 * - Never destructures props; reads signals inside JSX / computed / closures.
 * - Never uses <Editor>, <Select>, <Tabs indicatorClass>, transition-*, animate-*.
 * - Never unmounts views via <If> on interactive toggles: uses <Visible>,
 *   `class={cond ? "..." : "hidden"}`, single persistent buttons, and <DropdownMenu>.
 */

import { computed, effect, Scroll, signal, Text, View } from "nsh";
import { Button, Input, Tab, Tabs } from "nsh/base";
import {
  findUnresolvedVariables,
  formatJsonPretty,
  interpolateString,
  minifyJson,
  parseCookieHeaderString,
  serializeCookiesToHeader,
  upsertCookieRows,
} from "../engine";
import { useWorkspace } from "../types/contracts";
import type {
  ApiKeyLocation,
  AuthType,
  WsMessageFormat,
} from "../types/models";
import { ensureWebSocketConfig } from "../types/models";
import {
  AppButton,
  DropdownMenu,
  KeyValueTable,
  MethodBadge,
  Visible,
} from "./ui";
import type { DropdownOption } from "./ui";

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

const MESSAGE_FORMATS: ReadonlyArray<{ value: WsMessageFormat; label: string }> = [
  { value: "text", label: "Text" },
  { value: "json", label: "JSON" },
  { value: "hex", label: "Hex" },
  { value: "base64", label: "Base64" },
];

const TIMEOUT_PRESETS: ReadonlyArray<{ label: string; ms: number }> = [
  { label: "5s", ms: 5000 },
  { label: "15s", ms: 15000 },
  { label: "30s", ms: 30000 },
  { label: "60s", ms: 60000 },
  { label: "No Limit", ms: 0 },
];

const CLOSE_CODE_PRESETS: ReadonlyArray<{ label: string; code: number }> = [
  { label: "1000 Normal", code: 1000 },
  { label: "3000 Custom", code: 3000 },
  { label: "4000 App", code: 4000 },
];

export function WebSocketBuilder() {
  const ws = useWorkspace();
  const maskSecrets = signal(true);
  const messageJsonError = signal("");
  const rawCookieInput = signal("");

  const tab = () => ws.activeTab();
  const draft = () => tab().draft;
  const wsCfg = () => ensureWebSocketConfig(draft().ws);
  const runtime = () => tab().wsRuntime;

  // Clear ephemeral banners when switching active tab
  effect(() => {
    ws.activeTabId();
    messageJsonError.set("");
    rawCookieInput.set("");
  });

  const activeSubTab = computed(() => {
    const t = tab().activeRequestTab;
    if (
      t === "message" ||
      t === "params" ||
      t === "auth" ||
      t === "headers" ||
      t === "cookies" ||
      t === "settings"
    ) {
      return t;
    }
    return "message";
  });

  const isConnected = computed(() => runtime().status === "connected");
  const isConnecting = computed(() => runtime().status === "connecting");
  const isClosing = computed(() => runtime().status === "closing");

  const connectButtonLabel = computed(() => {
    if (isConnecting()) return "Cancel";
    if (isClosing()) return "Closing…";
    if (isConnected()) return "Disconnect";
    return "Connect";
  });

  const connectButtonVariant = computed(() => {
    if (isConnecting() || isConnected() || isClosing()) return "danger" as const;
    return "primary" as const;
  });

  // Live variable resolution for URL preview
  const hasUrlVars = computed(() => draft().url.includes("{{"));
  const resolvedUrl = computed(() =>
    interpolateString(draft().url, ws.resolvedVariablesForActiveTab(), {
      resolveDynamic: false,
    }),
  );
  const unresolvedUrlVars = computed(() =>
    findUnresolvedVariables(draft().url, ws.resolvedVariablesForActiveTab()),
  );

  // Live variable hint in message composer
  const hasMessageVars = computed(() => wsCfg().messageDraft.includes("{{"));
  const unresolvedMessageVars = computed(() =>
    findUnresolvedVariables(
      wsCfg().messageDraft,
      ws.resolvedVariablesForActiveTab(),
    ),
  );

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
      (draft().cookies ?? []).filter((r) => r.enabled && r.key.trim() !== "")
        .length,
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

  const hasCustomSettings = computed(
    () =>
      draft().settings.timeoutMs !== 30000 ||
      wsCfg().closeCode !== 1000 ||
      wsCfg().closeReason.trim().length > 0,
  );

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
    return hints.length > 0 ? `Auto: ${hints.join(", ")}` : "";
  });

  const messagePlaceholder = computed(() => {
    switch (wsCfg().messageFormat) {
      case "json":
        return '{\n  "type": "ping",\n  "payload": "hello"\n}';
      case "hex":
        return "48 65 6c 6c 6f 20 57 53";
      case "base64":
        return "SGVsbG8gV2ViU29ja2V0";
      default:
        return "Type a message to send over WebSocket…";
    }
  });

  function handleConnectToggle() {
    if (isConnecting() || isConnected()) {
      void ws.disconnectActiveWebSocket();
    } else if (!isClosing()) {
      void ws.connectActiveWebSocket();
    }
  }

  function handleBeautifyJson() {
    const raw = wsCfg().messageDraft;
    if (!raw.trim()) {
      messageJsonError.set("");
      ws.showToast("Message editor is empty", "info");
      return;
    }
    const res = formatJsonPretty(raw, 2);
    if (res.ok) {
      messageJsonError.set("");
      ws.updateActiveWebSocketConfig({ messageDraft: res.formatted });
      ws.showToast("JSON formatted", "success");
    } else {
      messageJsonError.set(`JSON Error: ${res.error}`);
      ws.showToast("Invalid JSON message", "error");
    }
  }

  function handleMinifyJson() {
    const raw = wsCfg().messageDraft;
    if (!raw.trim()) {
      messageJsonError.set("");
      ws.showToast("Message editor is empty", "info");
      return;
    }
    const res = minifyJson(raw);
    if (res.ok) {
      messageJsonError.set("");
      ws.updateActiveWebSocketConfig({ messageDraft: res.minified });
      ws.showToast("JSON minified", "success");
    } else {
      messageJsonError.set(`JSON Error: ${res.error}`);
      ws.showToast("Invalid JSON message", "error");
    }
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
    ws.showToast("Cleared handshake cookies", "info");
  }

  return (
    <View
      testID="ws-builder"
      class="flex-col flex-1 bg-background px-3 pt-2.5 pb-2 gap-2"
    >
      {/* Primary WS Badge + URL + Connect/Disconnect + Save Bar */}
      <View class="flex-row items-center gap-1.5">
        <View
          testID="ws-protocol-badge"
          class="h-8 px-2.5 items-center justify-center rounded-(--radius) border border-teal-500/35 bg-teal-500/15"
        >
          <MethodBadge method="WS" compact />
        </View>
        <Input
          testID="ws-url-input"
          value={draft().url}
          placeholder="wss://echo.websocket.events"
          autoCapitalize="none"
          autoCorrect={false}
          submitBehavior="submit"
          onChange={({ value }) => ws.setActiveUrl(value)}
          onSubmit={() => {
            if (!isConnected() && !isConnecting() && !isClosing()) {
              void ws.connectActiveWebSocket();
            }
          }}
          class="flex-1 rounded-(--radius) border border-input bg-card px-2.5 py-1.5 text-xs font-mono text-foreground"
        />
        <AppButton
          testID="ws-connect-btn"
          label={connectButtonLabel()}
          variant={connectButtonVariant()}
          size="md"
          disabled={isClosing()}
          onPress={handleConnectToggle}
        />
        <AppButton
          testID="ws-save-btn"
          label="Save"
          variant="secondary"
          size="md"
          onPress={() => ws.saveActiveTab()}
        />
      </View>

      {/* Live Variable-Resolved URL Preview Strip */}
      <View
        testID="ws-resolved-bar"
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
            testID="ws-resolved-status"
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
          testID="ws-resolved-url"
          class="flex-1 text-[11px] font-mono text-muted-foreground line-clamp-1"
        >
          {resolvedUrl()}
        </Text>
      </View>

      {/* WebSocket Sub-Tabs + Inline Name */}
      <View class="flex-row items-center justify-between border-b border-border gap-2">
        <Tabs
          orientation="horizontal"
          accessibilityLabel="WebSocket sections"
          class="flex-row items-center gap-4"
        >
          <Tab
            testID="ws-tab-message"
            selected={activeSubTab() === "message"}
            onPress={() => ws.setActiveRequestSubTab("message")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                activeSubTab() === "message"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Message
            </Text>
            <View class="rounded-full bg-teal-500/15 px-1.5 py-0.5">
              <Text class="text-[10px] font-mono font-semibold text-teal-400 uppercase">
                {wsCfg().messageFormat}
              </Text>
            </View>
          </Tab>

          <Tab
            testID="ws-tab-params"
            selected={activeSubTab() === "params"}
            onPress={() => ws.setActiveRequestSubTab("params")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                activeSubTab() === "params"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Params
            </Text>
            <View
              testID="ws-tab-params-badge"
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
            testID="ws-tab-auth"
            selected={activeSubTab() === "auth"}
            onPress={() => ws.setActiveRequestSubTab("auth")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                activeSubTab() === "auth"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Auth
            </Text>
            <View
              testID="ws-tab-auth-badge"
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
            testID="ws-tab-headers"
            selected={activeSubTab() === "headers"}
            onPress={() => ws.setActiveRequestSubTab("headers")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                activeSubTab() === "headers"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Headers
            </Text>
            <View
              testID="ws-tab-headers-badge"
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
            testID="ws-tab-cookies"
            selected={activeSubTab() === "cookies"}
            onPress={() => ws.setActiveRequestSubTab("cookies")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                activeSubTab() === "cookies"
                  ? "text-foreground"
                  : "text-muted-foreground"
              }`}
            >
              Cookies
            </Text>
            <View
              testID="ws-tab-cookies-badge"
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
            testID="ws-tab-settings"
            selected={activeSubTab() === "settings"}
            onPress={() => ws.setActiveRequestSubTab("settings")}
            class="flex-row items-center gap-1.5 pb-2 border-b-2 border-transparent selected:border-primary"
          >
            <Text
              class={`text-xs font-medium ${
                activeSubTab() === "settings"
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
          testID="ws-name-input"
          value={draft().name}
          placeholder="Untitled WebSocket"
          onChange={({ value }) =>
            ws.updateActiveDraft((d) => ({ ...d, name: value }))
          }
          class="w-[176px] mb-1 rounded border border-transparent hover:border-border focus:border-input bg-transparent px-2 py-0.5 text-[11px] font-medium text-muted-foreground focus:text-foreground text-right"
        />
      </View>

      {/* Active Sub-Tab Body (all panes stay mounted via Visible) */}
      <View class="flex-col flex-1">
        {/* 1. MESSAGE COMPOSER */}
        <Visible
          when={activeSubTab() === "message"}
          testID="ws-pane-message"
          class="flex-col flex-1 gap-2"
        >
          {/* Format bar + JSON tools + Send Message button */}
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1">
              {MESSAGE_FORMATS.map((fmt) => (
                <Button
                  testID={`ws-msg-format-${fmt.value}`}
                  selected={wsCfg().messageFormat === fmt.value}
                  onPress={() => {
                    messageJsonError.set("");
                    ws.updateActiveWebSocketConfig({
                      messageFormat: fmt.value,
                    });
                  }}
                  class={`rounded-(--radius) border px-2 py-0.5 ${
                    wsCfg().messageFormat === fmt.value
                      ? "bg-primary/15 border-primary/50"
                      : "bg-transparent border-transparent hover:bg-accent"
                  }`}
                >
                  <Text
                    class={`text-[11px] font-medium ${
                      wsCfg().messageFormat === fmt.value
                        ? "text-primary font-semibold"
                        : "text-muted-foreground"
                    }`}
                  >
                    {fmt.label}
                  </Text>
                </Button>
              ))}

              <View
                class={
                  wsCfg().messageFormat === "json"
                    ? "flex-row items-center gap-1 ml-2"
                    : "hidden"
                }
              >
                <AppButton
                  testID="ws-json-beautify-btn"
                  label="Beautify"
                  variant="ghost"
                  size="xs"
                  onPress={handleBeautifyJson}
                />
                <AppButton
                  testID="ws-json-minify-btn"
                  label="Minify"
                  variant="ghost"
                  size="xs"
                  onPress={handleMinifyJson}
                />
              </View>
            </View>

            <View class="flex-row items-center gap-2">
              <Text
                class={
                  hasMessageVars() && unresolvedMessageVars().length > 0
                    ? "text-[10px] font-mono text-amber-400"
                    : "hidden"
                }
              >
                {`Unresolved: ${unresolvedMessageVars().join(", ")}`}
              </Text>
              <AppButton
                testID="ws-clear-draft-btn"
                label="Clear"
                variant="ghost"
                size="xs"
                disabled={wsCfg().messageDraft.length === 0}
                onPress={() => {
                  messageJsonError.set("");
                  ws.updateActiveWebSocketConfig({ messageDraft: "" });
                }}
              />
              <AppButton
                testID="ws-send-msg-btn"
                label="Send"
                variant="primary"
                size="xs"
                disabled={!isConnected()}
                onPress={() => void ws.sendActiveWebSocketMessage()}
              />
            </View>
          </View>

          <View
            testID="ws-json-error-banner"
            class={
              messageJsonError()
                ? "rounded border border-destructive/50 bg-destructive/10 px-2.5 py-1"
                : "hidden"
            }
          >
            <Text class="text-[11px] font-mono text-rose-400">
              {messageJsonError()}
            </Text>
          </View>

          <Input
            testID="ws-message-input"
            multiline
            value={wsCfg().messageDraft}
            placeholder={messagePlaceholder()}
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => {
              if (messageJsonError()) messageJsonError.set("");
              ws.updateActiveWebSocketConfig({ messageDraft: value });
            }}
            class="flex-1 rounded-(--radius) border border-input bg-card p-2.5 text-xs font-mono text-foreground"
          />

          <View class="flex-row items-center justify-between">
            <Text class="text-[10px] text-muted-foreground">
              {wsCfg().messageFormat === "hex"
                ? "Hex bytes separated by spaces (e.g. 48 65 6c 6c 6f). Sent as a binary frame."
                : wsCfg().messageFormat === "base64"
                  ? "Base64-encoded bytes. Sent as a binary frame."
                  : "Supports {{variable}} interpolation on send. Press Cmd+Enter to send when connected."}
            </Text>
            <Text class="text-[10px] font-mono text-muted-foreground">
              {isConnected() ? "Connected · Ready to send" : "Connect to send"}
            </Text>
          </View>
        </Visible>

        {/* 2. PARAMS */}
        <Visible when={activeSubTab() === "params"} testID="ws-pane-params">
          <KeyValueTable
            rows={draft().params}
            onChange={(rows) => ws.setActiveParams(rows)}
            keyPlaceholder="Parameter"
            valuePlaceholder="Value"
            addLabel="+ Add Param"
            testIDPrefix="ws-params"
            emptyHint="Query parameters sync automatically with the WebSocket URL bar above."
          />
        </Visible>

        {/* 3. AUTH */}
        <Visible
          when={activeSubTab() === "auth"}
          testID="ws-pane-auth"
          class="flex-col flex-1 gap-2.5"
        >
          <View class="flex-row items-center justify-between gap-2 border-b border-border pb-2">
            <View class="flex-row items-center gap-2.5">
              <Text class="text-xs font-medium text-muted-foreground">
                Auth Type
              </Text>
              <DropdownMenu
                triggerTestID="ws-auth-type-select"
                optionTestIDPrefix="ws-auth-type-opt"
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
                testID="ws-auth-secret-toggle"
                label={maskSecrets() ? "Show Secret" : "Hide Secret"}
                variant="ghost"
                size="xs"
                onPress={() => maskSecrets.update((v) => !v)}
              />
            </View>
          </View>

          <Scroll bounces={false} class="flex-1">
            <View class="flex-col gap-3 max-w-[560px] py-1">
              <Visible when={draft().auth.type === "none"}>
                <Text class="text-xs text-muted-foreground">
                  No authentication header or query parameter will be added to the WebSocket handshake.
                </Text>
              </Visible>

              <Visible
                when={draft().auth.type === "bearer"}
                class="flex-col gap-1.5"
              >
                <Text class="text-[11px] font-semibold text-muted-foreground uppercase">
                  Bearer Token
                </Text>
                <Input
                  testID="ws-auth-bearer-input"
                  value={draft().auth.bearerToken}
                  placeholder="Enter token or {{token}}"
                  masked={maskSecrets()}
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
              </Visible>

              <Visible
                when={draft().auth.type === "basic"}
                class="flex-col gap-2.5"
              >
                <View class="flex-col gap-1">
                  <Text class="text-[11px] font-semibold text-muted-foreground uppercase">
                    Username
                  </Text>
                  <Input
                    testID="ws-auth-basic-user"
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
                <View class="flex-col gap-1">
                  <Text class="text-[11px] font-semibold text-muted-foreground uppercase">
                    Password
                  </Text>
                  <Input
                    testID="ws-auth-basic-pass"
                    value={draft().auth.basicPassword}
                    placeholder="Password"
                    masked={maskSecrets()}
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
              </Visible>

              <Visible
                when={draft().auth.type === "apikey"}
                class="flex-col gap-2.5"
              >
                <View class="flex-row items-end gap-2">
                  <View class="flex-col flex-1 gap-1">
                    <Text class="text-[11px] font-semibold text-muted-foreground uppercase">
                      Key
                    </Text>
                    <Input
                      testID="ws-auth-apikey-name"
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
                      testID="ws-auth-apikey-value"
                      value={draft().auth.apiKeyValue}
                      placeholder="Enter key value"
                      masked={maskSecrets()}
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
                      triggerTestID="ws-auth-apikey-in-select"
                      optionTestIDPrefix="ws-auth-apikey-in-opt"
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

        {/* 4. HEADERS */}
        <Visible
          when={activeSubTab() === "headers"}
          testID="ws-pane-headers"
          class="flex-col flex-1 gap-1.5"
        >
          <View class="flex-row items-center justify-between gap-2 pb-1">
            <Text class="text-[11px] text-muted-foreground">
              Custom handshake headers (Origin, Authorization, Cookie, X-*). Reserved Upgrade/Sec-WebSocket-* headers are managed automatically.
            </Text>
            <Text
              testID="ws-headers-auto-hint"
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
            testIDPrefix="ws-headers"
            emptyHint="Add custom WebSocket handshake headers (e.g. Origin, X-Client-ID)."
          />
        </Visible>

        {/* 5. COOKIES */}
        <Visible
          when={activeSubTab() === "cookies"}
          testID="ws-pane-cookies"
          class="flex-col flex-1 gap-1.5"
        >
          <View class="flex-row items-center gap-1.5 pb-1">
            <Input
              testID="ws-cookies-raw-input"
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
              testID="ws-cookies-raw-parse-btn"
              label="Parse"
              variant="secondary"
              size="xs"
              onPress={handleParseRawCookies}
            />
            <View class={(draft().cookies ?? []).length > 0 ? "" : "hidden"}>
              <AppButton
                testID="ws-cookies-clear-btn"
                label="Clear All"
                variant="ghost"
                size="xs"
                onPress={handleClearAllCookies}
              />
            </View>
          </View>

          <View
            testID="ws-cookies-preview-bar"
            class={
              serializedCookiePreview()
                ? "flex-row items-center gap-2 rounded border border-border/70 bg-muted/40 px-2 py-1"
                : "hidden"
            }
          >
            <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
              Cookie
            </Text>
            <Text class="flex-1 text-[11px] font-mono text-foreground line-clamp-1">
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
            testIDPrefix="ws-cookies"
            emptyHint="Cookies are merged into the WebSocket handshake Cookie header."
          />
        </Visible>

        {/* 6. SETTINGS */}
        <Visible
          when={activeSubTab() === "settings"}
          testID="ws-pane-settings"
          class="flex-col flex-1"
        >
          <Scroll bounces={false} class="flex-1">
            <View class="flex-col gap-3 max-w-[640px] py-1">
              {/* Handshake Timeout Setting */}
              <View class="flex-col gap-2 rounded-(--radius) border border-border bg-card/60 p-3">
                <View class="flex-row items-center justify-between gap-4">
                  <View class="flex-col flex-1 gap-0.5">
                    <Text class="text-xs font-semibold text-foreground">
                      Handshake Timeout (ms)
                    </Text>
                    <Text class="text-[11px] text-muted-foreground">
                      Cancel the connection attempt if handshake does not finish in time. Set 0 to disable.
                    </Text>
                  </View>
                  <Input
                    testID="ws-settings-timeout-input"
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
                      testID={`ws-settings-timeout-preset-${preset.ms}`}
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

              {/* Close Frame Settings */}
              <View class="flex-col gap-2.5 rounded-(--radius) border border-border bg-card/60 p-3">
                <View class="flex-row items-center justify-between gap-4">
                  <View class="flex-col flex-1 gap-0.5">
                    <Text class="text-xs font-semibold text-foreground">
                      Disconnect Close Code
                    </Text>
                    <Text class="text-[11px] text-muted-foreground">
                      RFC 6455 close code sent on manual disconnect (1000 or 3000–4999).
                    </Text>
                  </View>
                  <Input
                    testID="ws-settings-close-code-input"
                    value={String(wsCfg().closeCode)}
                    placeholder="1000"
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={({ value }) => {
                      const digits = value.replace(/[^0-9]/g, "");
                      const num = digits === "" ? 1000 : parseInt(digits, 10);
                      ws.updateActiveWebSocketConfig({
                        closeCode: Number.isFinite(num) ? num : 1000,
                      });
                    }}
                    class="w-[116px] rounded border border-input bg-background px-2.5 py-1 text-xs font-mono text-foreground text-right"
                  />
                </View>

                <View class="flex-row items-center gap-1.5">
                  <Text class="text-[11px] text-muted-foreground mr-1">
                    Presets:
                  </Text>
                  {CLOSE_CODE_PRESETS.map((preset) => (
                    <Button
                      testID={`ws-settings-close-code-${preset.code}`}
                      selected={wsCfg().closeCode === preset.code}
                      onPress={() =>
                        ws.updateActiveWebSocketConfig({
                          closeCode: preset.code,
                        })
                      }
                      class={`rounded border px-2 py-0.5 ${
                        wsCfg().closeCode === preset.code
                          ? "bg-primary/15 border-primary/50"
                          : "bg-secondary/60 border-border hover:bg-accent"
                      }`}
                    >
                      <Text
                        class={`text-[11px] font-mono ${
                          wsCfg().closeCode === preset.code
                            ? "text-primary font-semibold"
                            : "text-muted-foreground"
                        }`}
                      >
                        {preset.label}
                      </Text>
                    </Button>
                  ))}
                </View>

                <View class="flex-col gap-1 pt-1">
                  <Text class="text-[11px] font-semibold text-muted-foreground uppercase">
                    Close Reason (optional, max 123 UTF-8 bytes)
                  </Text>
                  <Input
                    testID="ws-settings-close-reason-input"
                    value={wsCfg().closeReason}
                    placeholder="Normal closure"
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={({ value }) =>
                      ws.updateActiveWebSocketConfig({ closeReason: value })
                    }
                    class="rounded border border-input bg-background px-2.5 py-1 text-xs font-mono text-foreground"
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
