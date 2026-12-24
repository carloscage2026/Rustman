/**
 * Postman-style StatusBar & collapsible ConsoleDrawer for Rustman.
 *
 * Displays:
 * - Console toggle button in the bottom StatusBar with unread error badge
 * - Filterable, searchable stream of HTTP network entries (main request +
 *   `pm.sendRequest` sub-requests), `console.log/info/warn/error/debug` logs,
 *   and script runtime errors
 * - Expandable detail views per entry (Request/Response headers & body for
 *   network rows, pretty JSON object inspection for logs, stack traces for
 *   script errors)
 *
 * macOS 13.7.8 safety:
 * - Zero `<If>` unmounts on interactive toggles (`class="hidden"` / `<Visible>`).
 * - Uses `<List>` (recycled cells) for the console stream.
 * - Zero CSS `transition-*` / `animate-*`.
 */

import { Clipboard, computed, List, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import {
  formatByteSize,
  formatDuration,
  formatScriptSourceLabel,
} from "../engine";
import { useTesting } from "../testing";
import { useLoadTests } from "../loadtest";
import { useI18n } from "../i18n";
import { useWorkspace } from "../types/contracts";
import { useUpdater } from "../updater";
import type {
  ConsoleEntry,
  ConsoleLogEntry,
  ConsoleLogLevel,
  ConsoleNetworkEntry,
  ConsoleScriptErrorEntry,
  ConsoleWebSocketEntry,
} from "../types/models";
import { AppButton, MethodBadge, statusBadgeClasses, TextTooltip, Visible } from "./ui";

type ConsoleFilter = "all" | "network" | "log" | "info" | "warn" | "error";

const FILTER_OPTIONS: ReadonlyArray<{ id: ConsoleFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "network", label: "Network" },
  { id: "log", label: "Log" },
  { id: "info", label: "Info" },
  { id: "warn", label: "Warn" },
  { id: "error", label: "Error" },
];

function formatClockTime(timestamp: number): string {
  const d = new Date(timestamp);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function logLevelClass(level: ConsoleLogLevel): string {
  switch (level) {
    case "warn":
      return "text-amber-400";
    case "error":
      return "text-rose-400";
    case "info":
      return "text-sky-400";
    case "debug":
      return "text-muted-foreground";
    default:
      return "text-foreground";
  }
}

function entryMatchesFilter(
  entry: ConsoleEntry,
  filter: ConsoleFilter,
  query: string,
): boolean {
  if (filter === "network" && entry.kind !== "network" && entry.kind !== "websocket") {
    return false;
  }
  if (filter === "log" && !(entry.kind === "log" && (entry.level === "log" || entry.level === "debug"))) {
    return false;
  }
  if (filter === "info" && !(entry.kind === "log" && entry.level === "info")) {
    return false;
  }
  if (filter === "warn" && !(entry.kind === "log" && entry.level === "warn")) {
    return false;
  }
  if (filter === "error") {
    const isErr =
      entry.kind === "scriptError" ||
      (entry.kind === "log" && entry.level === "error") ||
      (entry.kind === "network" && (entry.status === null || entry.status >= 400)) ||
      (entry.kind === "websocket" && entry.event === "error");
    if (!isErr) return false;
  }

  if (!query) return true;
  const q = query.toLowerCase();
  if (entry.kind === "log") {
    return (
      entry.summary.toLowerCase().includes(q) ||
      entry.details.some((d) => d.toLowerCase().includes(q)) ||
      (entry.source ? formatScriptSourceLabel(entry.source).toLowerCase().includes(q) : false)
    );
  }
  if (entry.kind === "scriptError") {
    return (
      entry.message.toLowerCase().includes(q) ||
      (entry.stack?.toLowerCase().includes(q) ?? false) ||
      formatScriptSourceLabel(entry.source).toLowerCase().includes(q)
    );
  }
  if (entry.kind === "websocket") {
    return (
      "ws".includes(q) ||
      "websocket".includes(q) ||
      entry.event.toLowerCase().includes(q) ||
      entry.url.toLowerCase().includes(q) ||
      entry.summary.toLowerCase().includes(q) ||
      (entry.details?.toLowerCase().includes(q) ?? false) ||
      (entry.errorMessage?.toLowerCase().includes(q) ?? false)
    );
  }
  return (
    entry.method.toLowerCase().includes(q) ||
    entry.url.toLowerCase().includes(q) ||
    (entry.status !== null && String(entry.status).includes(q)) ||
    (entry.errorMessage?.toLowerCase().includes(q) ?? false)
  );
}

function formatEntryForCopy(entry: ConsoleEntry): string {
  const ts = formatClockTime(entry.timestamp);
  if (entry.kind === "log") {
    const src = entry.source ? ` [${formatScriptSourceLabel(entry.source)}]` : "";
    const body = entry.details.length > 0 ? `\n${entry.details.join("\n")}` : "";
    return `[${ts}] ${entry.level.toUpperCase()}${src}: ${entry.summary}${body}`;
  }
  if (entry.kind === "scriptError") {
    const src = formatScriptSourceLabel(entry.source);
    return `[${ts}] SCRIPT ERROR [${src}]: ${entry.message}${entry.stack ? `\n${entry.stack}` : ""}`;
  }
  if (entry.kind === "websocket") {
    const size =
      entry.sizeBytes !== undefined ? `, ${formatByteSize(entry.sizeBytes)}` : "";
    return `[${ts}] WS ${entry.event.toUpperCase()} ${entry.url}: ${entry.summary}${size}`;
  }
  const st = entry.status !== null ? `${entry.status} ${entry.statusText}` : `ERR (${entry.errorMessage ?? entry.statusText})`;
  return `[${ts}] ${entry.method} ${entry.url} -> ${st} (${entry.elapsedMs}ms, ${formatByteSize(entry.sizeBytes)})`;
}

// ---------------------------------------------------------------------------
// StatusBar (Always visible at the bottom of the window)
// ---------------------------------------------------------------------------

export function StatusBar() {
  const ws = useWorkspace();
  const updater = useUpdater();
  const testing = useTesting();
  const loads = useLoadTests();
  const { t } = useI18n();

  const runningTests = computed(() => testing.liveRuns().filter((r) => r.report.status === "running"));

  const lastEntry = computed<ConsoleEntry | null>(() => {
    const list = ws.consoleEntries();
    return list.length > 0 ? list[list.length - 1] : null;
  });

  const lastSummary = computed(() => {
    const e = lastEntry();
    if (!e) return "";
    if (e.kind === "network") {
      const st = e.status !== null ? String(e.status) : "ERR";
      return `${e.method} ${e.url} → ${st} (${formatDuration(e.elapsedMs)})`;
    }
    if (e.kind === "websocket") {
      return `WS [${e.event}] ${e.url} — ${e.summary}`;
    }
    if (e.kind === "scriptError") {
      return `Script Error: ${e.message}`;
    }
    return `${e.level.toUpperCase()}: ${e.summary}`;
  });

  const envLabel = computed(() => {
    const env = ws.activeEnvironment();
    const globalsCount = ws.globals().length;
    const envPart = env ? t("console.envName", { name: env.name }) : t("console.noEnv");
    return globalsCount > 0
      ? t("console.envpartGlobalsGlobalscount", { envPart, globalsCount })
      : envPart;
  });

  return (
    <View
      testID="status-bar"
      class="flex-row items-center justify-between h-7 px-2.5 border-t border-border bg-sidebar gap-3"
    >
      <View class="flex-row items-center gap-2 flex-1">
        <Button
          testID="statusbar-console-toggle"
          accessibilityLabel="Toggle Console"
          selected={ws.consoleOpen()}
          onPress={() => ws.toggleConsole()}
          class={`flex-row items-center gap-1.5 rounded px-2 py-0.5 hover:bg-accent ${
            ws.consoleOpen() ? "bg-accent text-foreground" : ""
          }`}
        >
          <Text class="text-[10px] font-mono text-muted-foreground">
            {ws.consoleOpen() ? "▾" : "▸"}
          </Text>
          <Text class="text-[11px] font-semibold text-foreground">
            {t("console.console")}
          </Text>
          <View
            class={
              ws.consoleEntries().length > 0
                ? "rounded-full bg-secondary px-1.5"
                : "hidden"
            }
          >
            <Text
              testID="statusbar-console-count"
              class="text-[10px] font-mono text-muted-foreground"
            >
              {String(ws.consoleEntries().length)}
            </Text>
          </View>
          <View
            testID="statusbar-console-errors"
            class={
              ws.consoleUnreadErrors() > 0
                ? "rounded-full bg-rose-500/20 border border-rose-500/50 px-1.5"
                : "hidden"
            }
          >
            <Text class="text-[10px] font-mono font-bold text-rose-400">
              {String(ws.consoleUnreadErrors())}
            </Text>
          </View>
        </Button>

        <Text
          testID="statusbar-last-entry"
          class={
            lastSummary()
              ? "flex-1 text-[10px] font-mono text-muted-foreground line-clamp-1"
              : "hidden"
          }
        >
          {lastSummary()}
        </Text>
      </View>

      <View class="flex-row items-center gap-2.5">
        <Button
          testID="statusbar-load-btn"
          accessibilityLabel="Show the running load test"
          onPress={() => {
            const l = loads.live();
            if (l) loads.openRun(l.runId);
          }}
          class={loads.running() ? "flex-row items-center gap-1 rounded px-1.5 py-0.5 bg-orange-500/15 hover:bg-orange-500/25" : "hidden"}
        >
          <View class="w-1.5 h-1.5 rounded-full bg-orange-400" />
          <Text testID="statusbar-load-label" class="text-[10px] font-mono text-orange-300">
            {t("console.loadTestVusVusCountReq", { vus: loads.live()?.snapshot?.activeVus ?? 0, count: (() => {
                const p = loads.live()?.points ?? [];
                return p.length > 0 ? p[p.length - 1].requests : 0;
              })() })}
          </Text>
        </Button>
        <Button
          testID="statusbar-runs-btn"
          accessibilityLabel={t("console.showTheRunningTest")}
          onPress={() => {
            const first = runningTests()[0];
            if (first) testing.openReport(first.runId);
          }}
          class={runningTests().length > 0 ? "flex-row items-center gap-1 rounded px-1.5 py-0.5 bg-sky-500/15 hover:bg-sky-500/25" : "hidden"}
        >
          <View class="w-1.5 h-1.5 rounded-full bg-sky-400" />
          <Text testID="statusbar-runs-label" class="text-[10px] font-mono text-sky-300">
            {runningTests().length === 1
              ? t("console.runningNameStepsSteps", { name: runningTests()[0].report.sourceName, steps: runningTests()[0].report.totals.steps })
              : t("console.countRuns", { count: runningTests().length })}
          </Text>
        </Button>
        <Text class="text-[10px] font-mono text-muted-foreground">
          {envLabel()}
        </Text>
        <Button
          testID="statusbar-database-btn"
          accessibilityLabel={t("console.databaseStorage")}
          tooltip={<TextTooltip text={t("console.viewSqliteStorageStatusBackupIntegrity")} />}
          onPress={() => ws.openDatabaseModal()}
          class="flex-row items-center gap-1 rounded px-1.5 py-0.5 hover:bg-accent"
        >
          <View
            class={
              ws.storageBackend() === "sqlite"
                ? "w-1.5 h-1.5 rounded-full bg-emerald-400"
                : "w-1.5 h-1.5 rounded-full bg-amber-400"
            }
          />
          <Text class="text-[10px] font-mono text-muted-foreground">
            {ws.storageBackend() === "sqlite" ? "SQLite" : t("console.storage")}
          </Text>
        </Button>
        <Text class="text-[10px] font-mono text-muted-foreground/70">
          Cmd+Alt+C
        </Text>
        <Button
          testID="statusbar-update-btn"
          accessibilityLabel={t("console.softwareUpdates")}
          onPress={() => updater.openModal()}
          class="flex-row items-center gap-1 rounded px-1.5 py-0.5 hover:bg-accent"
        >
          <View
            class={
              updater.hasActionableUpdate()
                ? "w-1.5 h-1.5 rounded-full bg-primary"
                : updater.channel() === "beta"
                  ? "w-1.5 h-1.5 rounded-full bg-amber-400"
                  : "hidden"
            }
          />
          <Text
            class={`text-[10px] font-mono ${
              updater.hasActionableUpdate()
                ? "text-primary font-semibold"
                : "text-muted-foreground"
            }`}
          >
            {updater.hasActionableUpdate() && updater.availableUpdate()
              ? t("console.updateVVersion", { version: updater.availableUpdate()!.version })
              : `${updater.currentVersionLabel()} · ${
                  updater.channel() === "beta" ? "Beta" : t("console.stable")
                }`}
          </Text>
        </Button>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// ConsoleDrawer
// ---------------------------------------------------------------------------

export function ConsoleDrawer() {
  const ws = useWorkspace();
  const { t } = useI18n();

  const filterLabel = (id: ConsoleFilter): string => {
    switch (id) {
      case "all":
        return t("console.all");
      case "network":
        return t("console.network");
      case "log":
        return t("console.log");
      case "info":
        return t("console.info");
      case "warn":
        return t("console.warn");
      case "error":
        return t("console.error");
    }
  };

  const filter = signal<ConsoleFilter>("all");
  const search = signal("");
  const showTimestamps = signal(true);
  const expandedIds = signal<Record<string, boolean>>({});

  const filteredEntries = computed<ConsoleEntry[]>(() => {
    const f = filter();
    const q = search().trim();
    return ws.consoleEntries().filter((entry) => entryMatchesFilter(entry, f, q));
  });

  function toggleExpand(id: string) {
    expandedIds.update((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  async function handleCopyAll() {
    const list = filteredEntries();
    if (list.length === 0) {
      ws.showToast("No console entries to copy", "info");
      return;
    }
    const text = list.map(formatEntryForCopy).join("\n");
    try {
      await Clipboard.writeText(text);
      ws.showToast(`Copied ${list.length} console entries`, "success");
    } catch {
      ws.showToast("Failed to copy console output", "error");
    }
  }

  return (
    <View
      testID="console-drawer"
      class="flex-col flex-1 bg-card border-t border-border"
    >
      {/* Toolbar */}
      <View class="flex-row items-center justify-between px-2.5 py-1.5 border-b border-border bg-sidebar gap-2">
        <View class="flex-row items-center gap-1">
          <Text class="text-[11px] font-bold text-foreground mr-1.5">
            {t("console.console")}
          </Text>
          {FILTER_OPTIONS.map((opt) => (
            <Button
              testID={`console-filter-${opt.id}`}
              selected={filter() === opt.id}
              onPress={() => filter.set(opt.id)}
              class={`rounded border px-1.5 py-0.5 ${
                filter() === opt.id
                  ? "bg-primary/15 border-primary/50"
                  : "bg-transparent border-transparent hover:bg-accent"
              }`}
            >
              <Text
                class={`text-[10px] font-medium ${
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
            testID="console-search-input"
            value={search()}
            placeholder={t("console.filterLogs")}
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => search.set(value)}
            class="w-[168px] rounded border border-input bg-background px-2 py-0.5 text-[11px] font-mono text-foreground"
          />
          <AppButton
            testID="console-timestamps-btn"
            label={showTimestamps() ? t("console.timeOn") : t("console.timeOff")}
            variant="ghost"
            size="xs"
            selected={showTimestamps()}
            onPress={() => showTimestamps.update((v) => !v)}
          />
          <AppButton
            testID="console-copy-btn"
            label={t("common.copy")}
            variant="ghost"
            size="xs"
            onPress={() => void handleCopyAll()}
          />
          <AppButton
            testID="console-clear-btn"
            label={t("common.clear")}
            variant="danger"
            size="xs"
            onPress={() => {
              expandedIds.set({});
              ws.clearConsole();
            }}
          />
          <Button
            testID="console-close-btn"
            accessibilityLabel={t("console.hideConsole")}
            onPress={() => ws.setConsoleOpen(false)}
            class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
          >
            <Text class="text-xs text-muted-foreground">×</Text>
          </Button>
        </View>
      </View>

      {/* Empty State */}
      <View
        testID="console-empty-state"
        class={
          filteredEntries().length === 0
            ? "flex-1 items-center justify-center p-4 gap-1"
            : "hidden"
        }
      >
        <Text class="text-xs font-medium text-muted-foreground">
          {ws.consoleEntries().length === 0
            ? t("console.consoleIsEmptySendARequest")
            : t("console.noEntriesMatchTheCurrentFilter")}
        </Text>
      </View>

      {/* Entries List */}
      <List
        testID="console-list"
        bounces={false}
        each={filteredEntries()}
        keyExtractor={(entry) => entry.id}
        class={filteredEntries().length > 0 ? "flex-1" : "hidden"}
        contentClass="pb-2"
      >
        {(entry, index) => {
          const isExpanded = () => Boolean(expandedIds()[entry().id]);

          const netEntry = () =>
            entry().kind === "network" ? (entry() as ConsoleNetworkEntry) : null;
          const wsEntry = () =>
            entry().kind === "websocket"
              ? (entry() as ConsoleWebSocketEntry)
              : null;
          const logEntry = () =>
            entry().kind === "log" ? (entry() as ConsoleLogEntry) : null;
          const errEntry = () =>
            entry().kind === "scriptError"
              ? (entry() as ConsoleScriptErrorEntry)
              : null;

          const rowBg = () => {
            if (errEntry() || wsEntry()?.event === "error") {
              return "bg-destructive/10";
            }
            const log = logEntry();
            if (log?.level === "error") return "bg-destructive/10";
            if (log?.level === "warn") return "bg-amber-500/10";
            return index() % 2 === 1 ? "bg-muted/15" : "";
          };

          const netStatusStyle = () => {
            const n = netEntry();
            if (!n || n.status === null) {
              return { bg: "bg-rose-500/15 border-rose-500/40", text: "text-rose-400" };
            }
            return statusBadgeClasses(n.status);
          };

          return (
            <View
              testID={`console-entry-${index()}`}
              class={`flex-col border-b border-border/50 ${rowBg()}`}
            >
              {/* Primary summary row */}
              <Button
                testID={`console-entry-toggle-${index()}`}
                onPress={() => toggleExpand(entry().id)}
                class="flex-row items-center gap-2 px-2.5 py-1 hover:bg-accent/50"
              >
                <Text class="text-[10px] font-mono text-muted-foreground w-3">
                  {isExpanded() ? "▾" : "▸"}
                </Text>

                <Text
                  class={
                    showTimestamps()
                      ? "text-[10px] font-mono text-muted-foreground/80 w-[76px]"
                      : "hidden"
                  }
                >
                  {formatClockTime(entry().timestamp)}
                </Text>

                {/* Network summary */}
                <View
                  class={
                    netEntry() ? "flex-row items-center flex-1 gap-2" : "hidden"
                  }
                >
                  <MethodBadge method={netEntry()?.method ?? "GET"} compact />
                  <View
                    class={
                      netEntry()?.origin === "sendRequest"
                        ? "rounded bg-violet-500/15 border border-violet-500/30 px-1"
                        : "hidden"
                    }
                  >
                    <Text class="text-[9px] font-mono font-semibold text-violet-400">
                      pm.sendRequest
                    </Text>
                  </View>
                  <Text class="flex-1 text-[11px] font-mono text-foreground line-clamp-1">
                    {netEntry()?.url ?? ""}
                  </Text>
                  <View class={`rounded border px-1.5 py-0.5 ${netStatusStyle().bg}`}>
                    <Text class={`text-[10px] font-mono font-semibold ${netStatusStyle().text}`}>
                      {netEntry()?.status !== null && netEntry()?.status !== undefined
                        ? `${netEntry()!.status} ${netEntry()!.statusText}`
                        : `ERR`}
                    </Text>
                  </View>
                  <Text class="text-[10px] font-mono text-muted-foreground w-[52px] text-right">
                    {formatDuration(netEntry()?.elapsedMs ?? 0)}
                  </Text>
                  <Text class="text-[10px] font-mono text-muted-foreground w-[56px] text-right">
                    {formatByteSize(netEntry()?.sizeBytes ?? 0)}
                  </Text>
                </View>

                {/* WebSocket summary */}
                <View
                  class={
                    wsEntry() ? "flex-row items-center flex-1 gap-2" : "hidden"
                  }
                >
                  <MethodBadge method="WS" compact />
                  <View
                    class={`rounded border px-1.5 py-0.5 ${
                      wsEntry()?.event === "error"
                        ? "bg-rose-500/15 border-rose-500/40"
                        : wsEntry()?.event === "connected" ||
                            wsEntry()?.event === "received"
                          ? "bg-emerald-500/15 border-emerald-500/40"
                          : wsEntry()?.event === "sent"
                            ? "bg-amber-500/15 border-amber-500/40"
                            : "bg-muted border-border"
                    }`}
                  >
                    <Text
                      class={`text-[9px] font-mono font-semibold uppercase ${
                        wsEntry()?.event === "error"
                          ? "text-rose-400"
                          : wsEntry()?.event === "connected" ||
                              wsEntry()?.event === "received"
                            ? "text-emerald-400"
                            : wsEntry()?.event === "sent"
                              ? "text-amber-400"
                              : "text-muted-foreground"
                      }`}
                    >
                      {wsEntry()?.event ?? ""}
                    </Text>
                  </View>
                  <Text
                    class={`flex-1 text-[11px] font-mono line-clamp-1 ${
                      wsEntry()?.event === "error"
                        ? "text-rose-400"
                        : "text-foreground"
                    }`}
                  >
                    {wsEntry()?.summary ?? ""}
                  </Text>
                  <Text class="text-[10px] font-mono text-muted-foreground max-w-[180px] line-clamp-1">
                    {wsEntry()?.url ?? ""}
                  </Text>
                  <Text
                    class={
                      wsEntry()?.sizeBytes !== undefined
                        ? "text-[10px] font-mono text-muted-foreground w-[56px] text-right"
                        : "hidden"
                    }
                  >
                    {formatByteSize(wsEntry()?.sizeBytes ?? 0)}
                  </Text>
                </View>

                {/* Log summary */}
                <View
                  class={
                    logEntry() ? "flex-row items-center flex-1 gap-2" : "hidden"
                  }
                >
                  <Text
                    class={`text-[10px] font-mono font-bold uppercase w-[40px] ${logLevelClass(logEntry()?.level ?? "log")}`}
                  >
                    {logEntry()?.level ?? "log"}
                  </Text>
                  <Text
                    class={`flex-1 text-[11px] font-mono line-clamp-1 ${logLevelClass(logEntry()?.level ?? "log")}`}
                  >
                    {logEntry()?.summary ?? ""}
                  </Text>
                  <Text class="text-[10px] font-mono text-muted-foreground line-clamp-1">
                    {logEntry()?.source ? formatScriptSourceLabel(logEntry()!.source!) : ""}
                  </Text>
                </View>

                {/* Script Error summary */}
                <View
                  class={
                    errEntry() ? "flex-row items-center flex-1 gap-2" : "hidden"
                  }
                >
                  <Text class="text-[10px] font-mono font-bold uppercase text-rose-400 w-[40px]">
                    ERR
                  </Text>
                  <Text class="flex-1 text-[11px] font-mono text-rose-400 line-clamp-1">
                    {errEntry()?.message ?? ""}
                  </Text>
                  <Text class="text-[10px] font-mono text-rose-300/80 line-clamp-1">
                    {errEntry() ? formatScriptSourceLabel(errEntry()!.source) : ""}
                  </Text>
                </View>
              </Button>

              {/* Expanded detail view */}
              <Visible
                when={isExpanded()}
                testID={`console-entry-details-${index()}`}
                class="flex-col px-6 pb-2.5 pt-1 gap-2 bg-background/60 border-t border-border/40"
              >
                {/* Network detail */}
                <View class={netEntry() ? "flex-col gap-2" : "hidden"}>
                  <View
                    class={
                      netEntry()?.errorMessage
                        ? "rounded border border-destructive/40 bg-destructive/10 p-2"
                        : "hidden"
                    }
                  >
                    <Text class="text-[11px] font-mono text-rose-400">
                      {netEntry()?.errorMessage ?? ""}
                    </Text>
                  </View>

                  <View selectable class="flex-col gap-0.5">
                    <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
                      {t("console.general")}
                    </Text>
                    <Text class="text-[11px] font-mono text-foreground">
                      {`${t("console.requestUrl")}: ${netEntry()?.url ?? ""}`}
                    </Text>
                    <Text
                      class={
                        netEntry()?.redirected && netEntry()?.finalUrl
                          ? "text-[11px] font-mono text-sky-400"
                          : "hidden"
                      }
                    >
                      {`${t("console.finalUrl")}: ${netEntry()?.finalUrl ?? ""}`}
                    </Text>
                  </View>

                  <View selectable class="flex-col gap-0.5">
                    <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
                      {`${t("console.requestHeaders")} (${netEntry()?.requestHeaders.length ?? 0})`}
                    </Text>
                    <Text class="text-[11px] font-mono text-muted-foreground">
                      {(netEntry()?.requestHeaders ?? [])
                        .map((h) => `${h.name}: ${h.value}`)
                        .join("\n") || t("console.none")}
                    </Text>
                  </View>

                  <View
                    selectable
                    class={netEntry()?.requestBody ? "flex-col gap-0.5" : "hidden"}
                  >
                    <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
                      {t("console.requestBody")}
                    </Text>
                    <Text class="text-[11px] font-mono text-foreground">
                      {netEntry()?.requestBody ?? ""}
                    </Text>
                  </View>

                  <View selectable class="flex-col gap-0.5">
                    <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
                      {`${t("console.responseHeaders")} (${netEntry()?.responseHeaders.length ?? 0})`}
                    </Text>
                    <Text class="text-[11px] font-mono text-muted-foreground">
                      {(netEntry()?.responseHeaders ?? [])
                        .map((h) => `${h.name}: ${h.value}`)
                        .join("\n") || t("console.none")}
                    </Text>
                  </View>

                  <View
                    selectable
                    class={netEntry()?.responseBody ? "flex-col gap-0.5" : "hidden"}
                  >
                    <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
                      {t("console.responseBody")}
                    </Text>
                    <Scroll bounces={false} class="max-h-[160px] rounded border border-border bg-card p-2">
                      <Text class="text-[11px] font-mono text-foreground">
                        {netEntry()?.responseBody ?? ""}
                      </Text>
                    </Scroll>
                  </View>
                  <Text
                    testID="console-bodies-dropped"
                    class={netEntry()?.bodiesDropped ? "text-[11px] text-muted-foreground" : "hidden"}
                  >
                    {t("console.bodiesNotKept")}
                  </Text>
                </View>

                {/* WebSocket detail */}
                <View class={wsEntry() ? "flex-col gap-1.5" : "hidden"}>
                  <View
                    class={
                      wsEntry()?.errorMessage
                        ? "rounded border border-destructive/40 bg-destructive/10 p-2"
                        : "hidden"
                    }
                  >
                    <Text class="text-[11px] font-mono text-rose-400">
                      {wsEntry()?.errorMessage ?? ""}
                    </Text>
                  </View>
                  <View selectable class="flex-col gap-0.5">
                    <Text class="text-[11px] font-mono text-foreground">
                      {`URL: ${wsEntry()?.url ?? ""}`}
                    </Text>
                    <Text
                      class={
                        wsEntry()?.closeCode !== undefined &&
                        wsEntry()?.closeCode !== null
                          ? "text-[11px] font-mono text-muted-foreground"
                          : "hidden"
                      }
                    >
                      {`Close: ${wsEntry()?.closeCode ?? ""}${wsEntry()?.closeReason ? ` (${wsEntry()!.closeReason})` : ""}`}
                    </Text>
                  </View>
                  <View
                    selectable
                    class={wsEntry()?.details ? "flex-col gap-0.5" : "hidden"}
                  >
                    <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
                      Details
                    </Text>
                    <Scroll
                      bounces={false}
                      class="max-h-[140px] rounded border border-border bg-card p-2"
                    >
                      <Text class="text-[11px] font-mono text-foreground">
                        {wsEntry()?.details ?? ""}
                      </Text>
                    </Scroll>
                  </View>
                </View>

                {/* Log detail */}
                <View selectable class={logEntry() ? "flex-col gap-1" : "hidden"}>
                  <Text class="text-[11px] font-mono text-foreground">
                    {logEntry()?.details.length
                      ? logEntry()!.details.join("\n---\n")
                      : (logEntry()?.summary ?? "")}
                  </Text>
                </View>

                {/* Script Error detail */}
                <View selectable class={errEntry() ? "flex-col gap-1" : "hidden"}>
                  <Text class="text-[11px] font-mono text-rose-400">
                    {errEntry()?.stack || errEntry()?.message || ""}
                  </Text>
                </View>
              </Visible>
            </View>
          );
        }}
      </List>
    </View>
  );
}
