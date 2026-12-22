/**
 * WebSocketMessagesViewer pane for Rustman.
 *
 * Real-time bidirectional WebSocket message stream & payload inspector.
 *
 * CRITICAL NSH 0.8.1 + macOS 13.7.8 constraints obeyed strictly:
 * - Never destructures props; reads signals inside JSX / computed / closures.
 * - Never uses <Editor>, <Select>, <Tabs indicatorClass>, transition-*, animate-*.
 * - Never unmounts views via <If> on interactive toggles: uses <Visible> and `hidden`.
 * - Uses `<List bounces={false}>` (recycled cells) for the message stream.
 * - Reuses `StructuredBodyList` for syntax-highlighted foldable JSON/XML inspection.
 */

import { Clipboard, computed, effect, List, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import {
  buildStructuredDocument,
  computeVisibleLines,
  formatBodyPretty,
  formatByteSize,
  formatDuration,
} from "../engine";
import type { BodySearchResult, StructuredDocument } from "../engine";
import { useI18n } from "../i18n";
import { useWorkspace } from "../types/contracts";
import type { WsMessageDirection, WsMessageEntry } from "../types/models";
import { StructuredBodyList } from "./StructuredBodyViewer";
import { AppButton, Visible } from "./ui";

type MessageFilter = "all" | WsMessageDirection;
type TextInspectMode = "pretty" | "raw";
type BinaryInspectMode = "hex" | "base64" | "utf8";

const FILTER_OPTIONS: ReadonlyArray<{ id: MessageFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "sent", label: "Sent" },
  { id: "received", label: "Received" },
  { id: "system", label: "System" },
];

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

function formatClockTime(timestamp: number): string {
  const d = new Date(timestamp);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function isLikelyJsonText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const first = trimmed[0];
  if (first !== "{" && first !== "[") return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function frameBadgeLabel(msg: WsMessageEntry): string {
  if (msg.direction === "system") return "SYS";
  if (msg.payloadType === "binary") return "BIN";
  if (isLikelyJsonText(msg.text)) return "JSON";
  return "TEXT";
}

function messagePreview(msg: WsMessageEntry): string {
  if (msg.payloadType === "binary") {
    const hex = msg.hex ?? "";
    const clipped = hex.length > 96 ? `${hex.slice(0, 96)}…` : hex;
    return clipped || "(empty binary frame)";
  }
  const singleLine = msg.text.replace(/\s+/g, " ").trim();
  if (!singleLine) return "(empty text frame)";
  return singleLine.length > 180 ? `${singleLine.slice(0, 180)}…` : singleLine;
}

export function WebSocketMessagesViewer() {
  const ws = useWorkspace();
  const { t } = useI18n();
  const filter = signal<MessageFilter>("all");

  const filterLabel = (id: MessageFilter): string => {
    switch (id) {
      case "all":
        return t("console.all");
      case "sent":
        return t("wsMessages.sent");
      case "received":
        return t("wsMessages.received");
      case "system":
        return t("wsMessages.system");
    }
  };
  const search = signal("");
  const selectedMessageId = signal<string | null>(null);
  const textInspectMode = signal<TextInspectMode>("pretty");
  const binaryInspectMode = signal<BinaryInspectMode>("hex");
  const foldedIds = signal<string[]>([]);

  const tab = () => ws.activeTab();
  const runtime = () => tab().wsRuntime;

  // Reset inspector selection when switching tabs
  effect(() => {
    ws.activeTabId();
    selectedMessageId.set(null);
    foldedIds.set([]);
  });

  // Reset folds when switching selected message
  effect(() => {
    selectedMessageId();
    foldedIds.set([]);
  });

  const filteredMessages = computed<WsMessageEntry[]>(() => {
    const f = filter();
    const q = search().trim().toLowerCase();
    const list = runtime().messages;
    const out: WsMessageEntry[] = [];
    // Show newest messages first so incoming/sent frames are immediately visible
    for (let i = list.length - 1; i >= 0; i--) {
      const msg = list[i];
      if (f !== "all" && msg.direction !== f) continue;
      if (q) {
        const matchesText = msg.text.toLowerCase().includes(q);
        const matchesHex = msg.hex?.toLowerCase().includes(q) ?? false;
        const matchesB64 = msg.base64?.toLowerCase().includes(q) ?? false;
        if (!matchesText && !matchesHex && !matchesB64) continue;
      }
      out.push(msg);
    }
    return out;
  });

  const selectedMessage = computed<WsMessageEntry | null>(() => {
    const id = selectedMessageId();
    if (!id) return null;
    return runtime().messages.find((m) => m.id === id) ?? null;
  });

  const selectedPretty = computed(() => {
    const msg = selectedMessage();
    if (!msg || msg.payloadType === "binary") {
      return { text: "", language: "text" as const };
    }
    return formatBodyPretty(msg.text, "");
  });

  const isSelectedStructuredPretty = computed(() => {
    const msg = selectedMessage();
    if (!msg || msg.payloadType === "binary" || msg.direction === "system") {
      return false;
    }
    if (textInspectMode() !== "pretty") return false;
    const p = selectedPretty();
    return (
      p.text.trim().length > 0 &&
      (p.language === "json" || p.language === "xml")
    );
  });

  const selectedStructuredDoc = computed<StructuredDocument>(() => {
    if (!isSelectedStructuredPretty()) return EMPTY_DOC;
    const p = selectedPretty();
    if (p.language === "json") {
      return buildStructuredDocument("json", p.text);
    }
    if (p.language === "xml") {
      return buildStructuredDocument("xml", selectedMessage()?.text ?? p.text);
    }
    return EMPTY_DOC;
  });

  const visibleStructuredRows = computed(() => {
    if (!isSelectedStructuredPretty()) return [];
    return computeVisibleLines(
      selectedStructuredDoc(),
      new Set(foldedIds()),
      EMPTY_SEARCH,
    );
  });

  const inspectorPlainText = computed(() => {
    const msg = selectedMessage();
    if (!msg) return "";
    if (msg.payloadType === "binary") {
      const mode = binaryInspectMode();
      if (mode === "hex") return msg.hex || "(empty binary frame)";
      if (mode === "base64") return msg.base64 || "(empty binary frame)";
      return msg.text || "(empty binary frame)";
    }
    if (msg.direction === "system") {
      const lines = [msg.text];
      if (msg.closeCode !== undefined && msg.closeCode !== null) {
        lines.push(`Close Code: ${msg.closeCode}`);
      }
      if (msg.closeReason) {
        lines.push(`Close Reason: ${msg.closeReason}`);
      }
      return lines.join("\n");
    }
    if (textInspectMode() === "pretty") {
      return selectedPretty().text || "(empty text frame)";
    }
    return msg.text || "(empty text frame)";
  });

  const statusBadgeInfo = computed(() => {
    const st = runtime().status;
    if (st === "connected") {
      return {
        label: t("wsMessages.connected"),
        bg: "bg-emerald-500/15 border-emerald-500/40",
        dot: "bg-emerald-400",
        text: "text-emerald-400",
      };
    }
    if (st === "connecting") {
      return {
        label: t("wsMessages.connecting"),
        bg: "bg-amber-500/15 border-amber-500/40",
        dot: "bg-amber-400",
        text: "text-amber-400",
      };
    }
    if (st === "closing") {
      return {
        label: t("wsMessages.closing"),
        bg: "bg-amber-500/15 border-amber-500/40",
        dot: "bg-amber-400",
        text: "text-amber-400",
      };
    }
    return {
      label: t("wsMessages.disconnected"),
      bg: "bg-muted/60 border-border",
      dot: "bg-muted-foreground/50",
      text: "text-muted-foreground",
    };
  });

  function handleToggleFold(foldId: string) {
    foldedIds.update((prev) =>
      prev.includes(foldId)
        ? prev.filter((id) => id !== foldId)
        : [...prev, foldId],
    );
  }

  async function handleCopySelected() {
    const msg = selectedMessage();
    if (!msg) return;
    let payload = msg.text;
    if (msg.payloadType === "binary") {
      const mode = binaryInspectMode();
      payload =
        mode === "hex"
          ? (msg.hex ?? "")
          : mode === "base64"
            ? (msg.base64 ?? "")
            : msg.text;
    } else if (textInspectMode() === "pretty") {
      payload = selectedPretty().text || msg.text;
    }
    try {
      await Clipboard.writeText(payload);
      ws.showToast("Message payload copied to clipboard", "success");
    } catch {
      ws.showToast("Failed to copy message payload", "error");
    }
  }

  return (
    <View
      testID="ws-messages-viewer"
      class="flex-col flex-1 bg-background border-t border-border px-3 pt-2 pb-2.5 gap-2"
    >
      {/* Top Status & Metrics Bar */}
      <View class="flex-row items-center justify-between border-b border-border pb-2 gap-2">
        <View class="flex-row items-center gap-2">
          <Text class="text-xs font-semibold text-muted-foreground uppercase">
            {t("wsMessages.messages")}
          </Text>

          <View
            testID="ws-status-badge"
            class={`flex-row items-center gap-1.5 rounded border px-2 py-0.5 ${statusBadgeInfo().bg}`}
          >
            <View class={`w-1.5 h-1.5 rounded-full ${statusBadgeInfo().dot}`} />
            <Text class={`font-mono text-[11px] font-semibold ${statusBadgeInfo().text}`}>
              {statusBadgeInfo().label}
            </Text>
          </View>

          <View
            testID="ws-handshake-latency"
            class={
              runtime().handshakeElapsedMs !== null
                ? "rounded border border-border bg-muted/60 px-1.5 py-0.5"
                : "hidden"
            }
          >
            <Text class="font-mono text-[10px] text-foreground">
              {formatDuration(runtime().handshakeElapsedMs ?? 0)}
            </Text>
          </View>

          <View
            testID="ws-close-code-badge"
            class={
              runtime().status === "disconnected" &&
              runtime().closeCode !== null
                ? "rounded border border-border bg-muted/60 px-1.5 py-0.5"
                : "hidden"
            }
          >
            <Text class="font-mono text-[10px] text-muted-foreground">
              {`Code ${runtime().closeCode ?? ""}`}
            </Text>
          </View>
        </View>

        <View class="flex-row items-center gap-2">
          <View
            testID="ws-sent-metrics"
            class="flex-row items-center gap-1 rounded border border-border bg-muted/40 px-2 py-0.5"
          >
            <Text class="font-mono text-[10px] font-bold text-amber-400">↑</Text>
            <Text class="font-mono text-[10px] text-foreground">
              {`${runtime().sentCount} (${formatByteSize(runtime().sentBytes)})`}
            </Text>
          </View>
          <View
            testID="ws-received-metrics"
            class="flex-row items-center gap-1 rounded border border-border bg-muted/40 px-2 py-0.5"
          >
            <Text class="font-mono text-[10px] font-bold text-emerald-400">↓</Text>
            <Text class="font-mono text-[10px] text-foreground">
              {`${runtime().receivedCount} (${formatByteSize(runtime().receivedBytes)})`}
            </Text>
          </View>
        </View>
      </View>

      {/* Filter & Search Toolbar */}
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1">
          {FILTER_OPTIONS.map((opt) => (
            <Button
              testID={`ws-msg-filter-${opt.id}`}
              selected={filter() === opt.id}
              onPress={() => filter.set(opt.id)}
              class={`rounded border px-2 py-0.5 ${
                filter() === opt.id
                  ? "bg-primary/15 border-primary/50"
                  : "bg-transparent border-transparent hover:bg-accent"
              }`}
            >
              <Text
                class={`text-[11px] font-medium ${
                  filter() === opt.id
                    ? "text-primary font-semibold"
                    : "text-muted-foreground"
                }`}
              >
                {filterLabel(opt.id)}
              </Text>
            </Button>
          ))}
        </View>

        <View class="flex-row items-center gap-1.5">
          <Input
            testID="ws-msg-search-input"
            value={search()}
            placeholder={t("wsMessages.searchMessages")}
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => search.set(value)}
            class="w-[180px] rounded border border-input bg-card px-2 py-0.5 text-xs font-mono text-foreground"
          />
          <Button
            testID="ws-msg-search-clear"
            accessibilityLabel={t("wsMessages.clearMessageSearch")}
            onPress={() => search.set("")}
            class={
              search().length > 0
                ? "w-5 h-5 items-center justify-center rounded hover:bg-accent"
                : "hidden"
            }
          >
            <Text class="text-xs text-muted-foreground">×</Text>
          </Button>
          <AppButton
            testID="ws-msg-wordwrap-btn"
            label={ws.responseWordWrap() ? t("wsMessages.wrapOn") : t("wsMessages.wrapOff")}
            variant="ghost"
            size="xs"
            selected={ws.responseWordWrap()}
            onPress={() => ws.toggleResponseWordWrap()}
          />
          <AppButton
            testID="ws-msg-clear-btn"
            label={t("common.clear")}
            variant="danger"
            size="xs"
            disabled={runtime().messages.length === 0}
            onPress={() => {
              selectedMessageId.set(null);
              ws.clearActiveWebSocketMessages();
            }}
          />
        </View>
      </View>

      {/* Error Banner (if last connection failed) */}
      <View
        testID="ws-error-banner"
        class={
          runtime().error
            ? "flex-row items-center justify-between rounded border border-destructive/50 bg-destructive/10 px-2.5 py-1.5 gap-2"
            : "hidden"
        }
      >
        <Text class="flex-1 text-xs font-mono text-rose-400">
          {runtime().error?.message ?? ""}
        </Text>
      </View>

      {/* Stream + Inspector Area */}
      <View class="flex-col flex-1 gap-2">
        {/* Empty State */}
        <View
          testID="ws-messages-empty"
          class={
            filteredMessages().length === 0
              ? "flex-1 items-center justify-center rounded-(--radius) border border-border/60 bg-card/40 p-6 gap-1.5"
              : "hidden"
          }
        >
          <Text class="text-xs font-semibold text-foreground">
            {runtime().messages.length === 0
              ? t("wsMessages.noWebsocketMessagesYet")
              : t("wsMessages.noMessagesMatchTheCurrentFilter")}
          </Text>
          <Text class="text-[11px] text-muted-foreground text-center">
            {runtime().messages.length === 0
              ? t("wsMessages.enterAWsOrWssUrl")
              : t("wsMessages.tryClearingTheSearchQueryOr")}
          </Text>
        </View>

        {/* Recycled Message List */}
        <View
          class={
            filteredMessages().length > 0
              ? "flex-col flex-1 rounded-(--radius) border border-border bg-card"
              : "hidden"
          }
        >
          <List
            testID="ws-messages-list"
            bounces={false}
            each={filteredMessages()}
            keyExtractor={(m) => m.id}
            class="flex-1"
            contentClass="py-1"
          >
            {(msg, index) => {
              const isSelected = () => selectedMessageId() === msg().id;
              const isSent = () => msg().direction === "sent";
              const isRecv = () => msg().direction === "received";
              const isSysErr = () =>
                msg().direction === "system" && msg().systemKind === "error";
              const isSysConn = () =>
                msg().direction === "system" && msg().systemKind === "connected";

              const dirSymbol = () =>
                isSent() ? "↑" : isRecv() ? "↓" : "•";
              const dirColor = () =>
                isSent()
                  ? "text-amber-400"
                  : isRecv()
                    ? "text-emerald-400"
                    : isSysErr()
                      ? "text-rose-400"
                      : isSysConn()
                        ? "text-emerald-400"
                        : "text-sky-400";

              return (
                <Button
                  testID={`ws-msg-row-${index()}`}
                  selected={isSelected()}
                  onPress={() => {
                    const id = msg().id;
                    selectedMessageId.set(selectedMessageId() === id ? null : id);
                  }}
                  class={`flex-row items-center gap-2 px-2.5 py-1.5 border-b border-border/40 ${
                    isSelected()
                      ? "bg-primary/15"
                      : isSysErr()
                        ? "bg-destructive/10 hover:bg-destructive/15"
                        : index() % 2 === 1
                          ? "bg-muted/15 hover:bg-accent/50"
                          : "hover:bg-accent/50"
                  }`}
                >
                  <Text
                    class={`w-3.5 text-center font-mono text-xs font-bold ${dirColor()}`}
                  >
                    {dirSymbol()}
                  </Text>

                  <Text class="w-[74px] font-mono text-[10px] text-muted-foreground">
                    {formatClockTime(msg().timestamp)}
                  </Text>

                  <View
                    class={`rounded px-1.5 py-0.5 ${
                      msg().payloadType === "binary"
                        ? "bg-violet-500/15 border border-violet-500/30"
                        : msg().direction === "system"
                          ? "bg-muted border border-border"
                          : "bg-secondary border border-border/60"
                    }`}
                  >
                    <Text
                      class={`font-mono text-[9px] font-semibold ${
                        msg().payloadType === "binary"
                          ? "text-violet-400"
                          : "text-muted-foreground"
                      }`}
                    >
                      {frameBadgeLabel(msg())}
                    </Text>
                  </View>

                  <Text
                    class={`flex-1 font-mono text-xs line-clamp-1 ${
                      isSysErr()
                        ? "text-rose-400"
                        : msg().direction === "system"
                          ? "text-muted-foreground"
                          : "text-foreground"
                    }`}
                  >
                    {messagePreview(msg())}
                  </Text>

                  <Text
                    class={
                      msg().direction === "system"
                        ? "hidden"
                        : "w-[56px] text-right font-mono text-[10px] text-muted-foreground"
                    }
                  >
                    {formatByteSize(msg().sizeBytes)}
                  </Text>
                </Button>
              );
            }}
          </List>
        </View>

        {/* Expandable Message Payload Inspector */}
        <Visible
          when={Boolean(selectedMessage())}
          testID="ws-message-inspector"
          class="flex-col h-[180px] rounded-(--radius) border border-border bg-card overflow-hidden"
        >
          {/* Inspector Header */}
          <View class="flex-row items-center justify-between border-b border-border bg-sidebar px-2.5 py-1 gap-2">
            <View class="flex-row items-center gap-2">
              <Text class="text-[11px] font-semibold text-foreground uppercase">
                {selectedMessage()?.direction === "sent"
                  ? t("wsMessages.sentFrame")
                  : selectedMessage()?.direction === "received"
                    ? t("wsMessages.receivedFrame")
                    : t("wsMessages.systemEvent")}
              </Text>
              <Text class="font-mono text-[10px] text-muted-foreground">
                {selectedMessage()
                  ? formatClockTime(selectedMessage()!.timestamp)
                  : ""}
              </Text>
              <Text
                class={
                  selectedMessage() && selectedMessage()!.direction !== "system"
                    ? "font-mono text-[10px] text-muted-foreground"
                    : "hidden"
                }
              >
                {selectedMessage()
                  ? formatByteSize(selectedMessage()!.sizeBytes)
                  : ""}
              </Text>

              {/* Text / JSON inspector mode buttons */}
              <View
                class={
                  selectedMessage() &&
                  selectedMessage()!.direction !== "system" &&
                  selectedMessage()!.payloadType === "text"
                    ? "flex-row items-center gap-1 ml-1"
                    : "hidden"
                }
              >
                <Button
                  testID="ws-inspector-mode-pretty"
                  selected={textInspectMode() === "pretty"}
                  onPress={() => textInspectMode.set("pretty")}
                  class={`rounded border px-1.5 py-0.5 ${
                    textInspectMode() === "pretty"
                      ? "bg-primary/15 border-primary/50"
                      : "border-transparent hover:bg-accent"
                  }`}
                >
                  <Text
                    class={`text-[10px] font-medium ${
                      textInspectMode() === "pretty"
                        ? "text-primary font-semibold"
                        : "text-muted-foreground"
                    }`}
                  >
                    Pretty
                  </Text>
                </Button>
                <Button
                  testID="ws-inspector-mode-raw"
                  selected={textInspectMode() === "raw"}
                  onPress={() => textInspectMode.set("raw")}
                  class={`rounded border px-1.5 py-0.5 ${
                    textInspectMode() === "raw"
                      ? "bg-primary/15 border-primary/50"
                      : "border-transparent hover:bg-accent"
                  }`}
                >
                  <Text
                    class={`text-[10px] font-medium ${
                      textInspectMode() === "raw"
                        ? "text-primary font-semibold"
                        : "text-muted-foreground"
                    }`}
                  >
                    Raw
                  </Text>
                </Button>
              </View>

              {/* Binary inspector mode buttons */}
              <View
                class={
                  selectedMessage()?.payloadType === "binary"
                    ? "flex-row items-center gap-1 ml-1"
                    : "hidden"
                }
              >
                {(["hex", "base64", "utf8"] as const).map((mode) => (
                  <Button
                    testID={`ws-inspector-bin-${mode}`}
                    selected={binaryInspectMode() === mode}
                    onPress={() => binaryInspectMode.set(mode)}
                    class={`rounded border px-1.5 py-0.5 ${
                      binaryInspectMode() === mode
                        ? "bg-primary/15 border-primary/50"
                        : "border-transparent hover:bg-accent"
                    }`}
                  >
                    <Text
                      class={`text-[10px] font-medium uppercase ${
                        binaryInspectMode() === mode
                          ? "text-primary font-semibold"
                          : "text-muted-foreground"
                      }`}
                    >
                      {mode}
                    </Text>
                  </Button>
                ))}
              </View>
            </View>

            <View class="flex-row items-center gap-1.5">
              <AppButton
                testID="ws-inspector-copy-btn"
                label={t("common.copy")}
                variant="secondary"
                size="xs"
                onPress={() => void handleCopySelected()}
              />
              <Button
                testID="ws-inspector-close-btn"
                accessibilityLabel="Close message inspector"
                onPress={() => selectedMessageId.set(null)}
                class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
              >
                <Text class="text-xs text-muted-foreground">×</Text>
              </Button>
            </View>
          </View>

          {/* Inspector Content: Structured Pretty JSON/XML */}
          <Visible
            when={isSelectedStructuredPretty()}
            testID="ws-inspector-structured"
            class="flex-col flex-1"
          >
            <StructuredBodyList
              doc={selectedStructuredDoc()}
              visibleRows={visibleStructuredRows()}
              searchResult={EMPTY_SEARCH}
              activeMatchIndex={0}
              activeMatchLineIndex={-1}
              wordWrap={ws.responseWordWrap()}
              testID="ws-inspector-structured-list"
              onToggleFold={handleToggleFold}
            />
          </Visible>

          {/* Inspector Content: Plain / Raw / Binary / System */}
          <Visible
            when={!isSelectedStructuredPretty()}
            testID="ws-inspector-plain"
            class="flex-col flex-1"
          >
            <Scroll bounces={false} class="flex-1 p-2.5">
              <View selectable class="flex-col">
                <Text
                  testID="ws-inspector-text"
                  class="font-mono text-xs leading-5 text-foreground"
                >
                  {inspectorPlainText()}
                </Text>
              </View>
            </Scroll>
          </Visible>
        </Visible>
      </View>
    </View>
  );
}
