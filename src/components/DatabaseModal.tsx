/**
 * DatabaseModal — SQLite Storage Status, Backup, Export, Integrity Check &
 * History Retention settings dialog.
 *
 * macOS 13.7.8 Ventura safety:
 * - Built on `<ModalDialog>` from `./ui` (never `<Dialog>`).
 * - Zero `<If>` unmounts on interactive toggles (`class="hidden"`).
 * - Zero `<Scroll>` or `<List>` inside `<Overlay>`.
 * - Zero CSS `transition-*` / `animate-*`.
 */

import { Clipboard, effect, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { formatByteSize } from "../engine";
import { useI18n } from "../i18n";
import { useWorkspace } from "../types/contracts";
import type {
  DatabaseBackupResult,
  DatabaseIntegrityReport,
  DatabaseStatus,
  DatabaseVacuumResult,
} from "../types/models";
import { HISTORY_LIMIT_OPTIONS } from "../types/models";
import { REPORT_LIMIT_OPTIONS, useTesting } from "../testing";
import { useLoadTests } from "../loadtest";
import { AppButton, ModalDialog } from "./ui";

function formatClock(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function DatabaseModal() {
  const ws = useWorkspace();
  const testing = useTesting();
  const loads = useLoadTests();
  const { t } = useI18n();

  const status = signal<DatabaseStatus | null>(null);
  const loading = signal(false);
  const busyAction = signal<string | null>(null);
  const errorText = signal<string | null>(null);
  const integrityReport = signal<DatabaseIntegrityReport | null>(null);
  const lastBackup = signal<DatabaseBackupResult | null>(null);
  const lastExport = signal<DatabaseBackupResult | null>(null);
  const lastVacuum = signal<DatabaseVacuumResult | null>(null);

  async function refreshStatus() {
    loading.set(true);
    errorText.set(null);
    try {
      const st = await ws.getDatabaseStatus();
      status.set(st);
    } catch (err) {
      errorText.set(
        err instanceof Error ? err.message : "Failed to inspect database status",
      );
    } finally {
      loading.set(false);
    }
  }

  let prevOpen = false;
  effect(() => {
    const isOpen = ws.databaseModalOpen();
    if (isOpen && !prevOpen) {
      errorText.set(null);
      void refreshStatus();
    }
    prevOpen = isOpen;
  });

  async function handleSelectHistoryLimit(limit: number) {
    if (busyAction()) return;
    busyAction.set("limit");
    errorText.set(null);
    try {
      const pruned = await ws.setHistoryLimit(limit);
      await refreshStatus();
      const note =
        pruned > 0
          ? `History limit set to ${limit.toLocaleString()} (${pruned} older ${pruned === 1 ? "entry" : "entries"} pruned)`
          : `History limit set to ${limit.toLocaleString()}`;
      ws.showToast(note, "success");
    } catch (err) {
      errorText.set(
        err instanceof Error ? err.message : "Failed to update history limit",
      );
    } finally {
      busyAction.set(null);
    }
  }

  async function handleIntegrityCheck() {
    if (busyAction()) return;
    busyAction.set("integrity");
    errorText.set(null);
    try {
      const report = await ws.checkDatabaseIntegrity();
      integrityReport.set(report);
      ws.showToast(
        report.ok
          ? "SQLite integrity check passed"
          : "Database integrity check reported issues",
        report.ok ? "success" : "error",
      );
    } catch (err) {
      errorText.set(
        err instanceof Error ? err.message : "Integrity check failed",
      );
    } finally {
      busyAction.set(null);
    }
  }

  async function handleBackupDatabase() {
    if (busyAction()) return;
    busyAction.set("backup");
    errorText.set(null);
    try {
      const res = await ws.backupDatabase();
      lastBackup.set(res);
      ws.showToast(
        res.path
          ? `Database backed up (${formatByteSize(res.sizeBytes)})`
          : "Backup snapshot created",
        "success",
      );
    } catch (err) {
      errorText.set(
        err instanceof Error ? err.message : "Database backup failed",
      );
    } finally {
      busyAction.set(null);
    }
  }

  async function handleExportJson() {
    if (busyAction()) return;
    busyAction.set("export");
    errorText.set(null);
    try {
      const res = await ws.exportWorkspaceDatabaseJson();
      lastExport.set(res);
      ws.showToast(
        res.path
          ? `Exported workspace JSON (${formatByteSize(res.sizeBytes)})`
          : "Workspace JSON exported",
        "success",
      );
    } catch (err) {
      errorText.set(
        err instanceof Error ? err.message : "Workspace JSON export failed",
      );
    } finally {
      busyAction.set(null);
    }
  }

  async function handleVacuum() {
    if (busyAction()) return;
    busyAction.set("vacuum");
    errorText.set(null);
    try {
      const res = await ws.vacuumDatabase();
      lastVacuum.set(res);
      await refreshStatus();
      ws.showToast(
        res.reclaimedBytes > 0
          ? `Compacted database (reclaimed ${formatByteSize(res.reclaimedBytes)})`
          : "Database compacted & WAL checkpointed",
        "success",
      );
    } catch (err) {
      errorText.set(
        err instanceof Error ? err.message : "Database compaction failed",
      );
    } finally {
      busyAction.set(null);
    }
  }

  async function handleCopyPath(path: string | null | undefined) {
    if (!path) return;
    try {
      await Clipboard.writeText(path);
      ws.showToast("Copied path to clipboard", "success");
    } catch {
      ws.showToast("Failed to copy path", "error");
    }
  }

  const st = () => status();
  const isSqlite = () => (st()?.backend ?? ws.storageBackend()) === "sqlite";
  const totalBytes = () => {
    const s = st();
    if (!s) return 0;
    return s.dbSizeBytes + s.walSizeBytes;
  };
  const activeBusy = () => busyAction() !== null;

  // Built once with per-cell value bindings, so count changes (e.g. every tab
  // or draft edit touching `ws.tabs()`) update the texts instead of recreating
  // the cards.
  const countMetrics: { id: string; label: () => string; value: () => number }[] = [
    { id: "collections", label: () => t("database.collections"), value: () => st()?.counts.collections ?? ws.collections().length },
    { id: "folders", label: () => t("database.folders"), value: () => st()?.counts.folders ?? 0 },
    { id: "requests", label: () => t("database.requests"), value: () => st()?.counts.requests ?? 0 },
    { id: "environments", label: () => t("database.envs"), value: () => st()?.counts.environments ?? ws.environments().length },
    { id: "history", label: () => t("database.history"), value: () => st()?.counts.history ?? ws.history().length },
    { id: "tabs", label: () => t("database.tabs"), value: () => st()?.counts.sessionTabs ?? ws.tabs().length },
    { id: "scenarios", label: () => t("database.scenarios"), value: () => st()?.counts.scenarios ?? testing.scenarios().length },
    { id: "runs", label: () => t("database.runs"), value: () => st()?.counts.runReports ?? testing.recentReports().length },
    { id: "load-runs", label: () => t("database.loadRuns"), value: () => st()?.counts.loadRuns ?? loads.runs().length },
  ];
  const countCards = countMetrics.map((metric) => (
    <View
      testID={`database-count-${metric.id}`}
      class="flex-1 flex-col items-center rounded border border-border bg-card px-2 py-1.5"
    >
      <Text class="text-xs font-mono font-bold text-foreground">
        {String(metric.value())}
      </Text>
      <Text class="text-[10px] text-muted-foreground">{metric.label()}</Text>
    </View>
  ));

  return (
    <ModalDialog
      testID="database-dialog"
      open={ws.databaseModalOpen()}
      onClose={() => ws.closeDatabaseModal()}
      title={t("database.localStorageSqliteDatabase")}
      widthClass="w-[560px]"
    >
      {/* Engine & Path Summary */}
      <View class="flex-col gap-2 rounded border border-border bg-background/60 p-3">
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2">
            <Text class="text-xs font-semibold text-foreground">
              {t("database.storageEngine")}
            </Text>
            <View
              testID="database-engine-badge"
              class={
                isSqlite()
                  ? "rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5"
                  : "rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5"
              }
            >
              <Text
                class={
                  isSqlite()
                    ? "text-[10px] font-mono font-semibold text-emerald-400"
                    : "text-[10px] font-mono font-semibold text-amber-400"
                }
              >
                {isSqlite()
                  ? `SQLite (${st()?.journalMode ?? "WAL"}) · Schema v${st()?.schemaVersion ?? 1}`
                  : `${(st()?.backend ?? ws.storageBackend()).toUpperCase()} Fallback`}
              </Text>
            </View>
          </View>

          <AppButton
            testID="database-refresh-btn"
            label={loading() ? t("database.refreshing") : t("common.refresh")}
            variant="ghost"
            size="xs"
            disabled={loading() || activeBusy()}
            onPress={() => void refreshStatus()}
          />
        </View>

        <View class="flex-row items-center justify-between gap-2">
          <Text
            testID="database-path-text"
            class="flex-1 text-[11px] font-mono text-muted-foreground line-clamp-1"
          >
            {st()?.dbPath ?? t("database.kvStorageNoLocalDbFile")}
          </Text>
          <View class={st()?.dbPath ? "" : "hidden"}>
            <AppButton
              testID="database-copy-path-btn"
              label={t("database.copyPath")}
              variant="ghost"
              size="xs"
              onPress={() => void handleCopyPath(st()?.dbPath)}
            />
          </View>
        </View>

        {/* Size & Metrics Row */}
        <View class="flex-row items-center gap-3 pt-1 border-t border-border/60">
          <Text
            testID="database-size-text"
            class="text-[11px] font-mono text-foreground"
          >
            {`Total: ${formatByteSize(totalBytes())}`}
          </Text>
          <Text class="text-[10px] font-mono text-muted-foreground">
            {`DB: ${formatByteSize(st()?.dbSizeBytes ?? 0)}`}
          </Text>
          <Text
            class={
              isSqlite()
                ? "text-[10px] font-mono text-muted-foreground"
                : "hidden"
            }
          >
            {`WAL: ${formatByteSize(st()?.walSizeBytes ?? 0)}`}
          </Text>
          <Text
            class={
              isSqlite()
                ? "text-[10px] font-mono text-muted-foreground"
                : "hidden"
            }
          >
            {`Pages: ${st()?.pageCount ?? 0} (${st()?.freelistCount ?? 0} free)`}
          </Text>
        </View>
      </View>

      {/* Entity Counts Grid */}
      <View
        testID="database-counts-grid"
        class="flex-row items-center justify-between gap-1.5"
      >
        {countCards}
      </View>

      {/* History Retention Limit */}
      <View class="flex-col gap-1.5 rounded border border-border bg-background/40 p-3">
        <View class="flex-row items-center justify-between">
          <Text class="text-xs font-semibold text-foreground">
            {t("database.requestHistoryRetentionLimit")}
          </Text>
          <Text
            testID="database-history-limit-label"
            class="text-[11px] font-mono text-primary font-semibold"
          >
            {t("database.limitEntries", { limit: ws.historyLimit().toLocaleString() })}
          </Text>
        </View>
        <Text class="text-[11px] text-muted-foreground">
          {t("database.indexedSqliteHistoryAutomaticallyTrimsOldest")}
        </Text>
        <View class="flex-row items-center gap-1.5 pt-1">
          {HISTORY_LIMIT_OPTIONS.map((opt) => {
            const selected = () => ws.historyLimit() === opt;
            return (
              <Button
                testID={`database-history-limit-${opt}`}
                selected={selected()}
                disabled={activeBusy()}
                onPress={() => void handleSelectHistoryLimit(opt)}
                class={`flex-1 items-center justify-center rounded border py-1 ${
                  selected()
                    ? "border-primary bg-primary/15"
                    : "border-border bg-secondary hover:bg-accent"
                }`}
              >
                <Text
                  class={`text-[11px] font-mono ${
                    selected()
                      ? "text-primary font-semibold"
                      : "text-foreground"
                  }`}
                >
                  {opt.toLocaleString()}
                </Text>
              </Button>
            );
          })}
        </View>
      </View>

      {/* Run report retention */}
      <View class="flex-col gap-1.5 rounded border border-border bg-background/40 p-3">
        <View class="flex-row items-center justify-between">
          <Text class="text-xs font-semibold text-foreground">
            {t("database.runReportsToKeep")}
          </Text>
          <Text testID="database-report-limit-label" class="text-[11px] font-mono text-primary font-semibold">
            {t("database.limitRuns", { limit: testing.reportLimit().toLocaleString() })}
          </Text>
        </View>
        <Text class="text-[11px] text-muted-foreground">
          {t("database.olderReportsOfCollectionRunsAnd")}
        </Text>
        <View class="flex-row items-center gap-1.5 pt-1">
          {REPORT_LIMIT_OPTIONS.map((opt) => {
            const selected = () => testing.reportLimit() === opt;
            return (
              <Button
                testID={`database-report-limit-${opt}`}
                selected={selected()}
                disabled={activeBusy()}
                onPress={() => {
                  testing.setReportLimit(opt);
                  void refreshStatus();
                }}
                class={`flex-1 items-center justify-center rounded border py-1 ${
                  selected() ? "border-primary bg-primary/15" : "border-border bg-secondary hover:bg-accent"
                }`}
              >
                <Text class={`text-[11px] font-mono ${selected() ? "text-primary font-semibold" : "text-foreground"}`}>
                  {opt.toLocaleString()}
                </Text>
              </Button>
            );
          })}
        </View>
      </View>

      {/* Maintenance Actions */}
      <View class="flex-col gap-2">
        <Text class="text-xs font-semibold text-foreground">
          {t("database.backupExportMaintenance")}
        </Text>
        <View class="flex-row items-center gap-2">
          <AppButton
            testID="database-backup-btn"
            label={
              busyAction() === "backup"
                ? t("database.backingUp")
                : t("database.backupDatabaseDb")
            }
            variant="primary"
            size="sm"
            disabled={activeBusy()}
            onPress={() => void handleBackupDatabase()}
          />
          <AppButton
            testID="database-export-json-btn"
            label={
              busyAction() === "export"
                ? t("database.exporting")
                : t("database.exportJsonSnapshot")
            }
            variant="secondary"
            size="sm"
            disabled={activeBusy()}
            onPress={() => void handleExportJson()}
          />
          <AppButton
            testID="database-integrity-btn"
            label={
              busyAction() === "integrity"
                ? t("database.checking")
                : t("database.integrityCheck")
            }
            variant="secondary"
            size="sm"
            disabled={activeBusy()}
            onPress={() => void handleIntegrityCheck()}
          />
          <AppButton
            testID="database-vacuum-btn"
            label={
              busyAction() === "vacuum"
                ? t("database.compacting")
                : t("database.compact")
            }
            variant="ghost"
            size="sm"
            disabled={activeBusy()}
            onPress={() => void handleVacuum()}
          />
        </View>
      </View>

      {/* Integrity Check Result Banner */}
      <View
        testID="database-integrity-result"
        class={
          integrityReport()
            ? integrityReport()!.ok
              ? "flex-col gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-3 py-2"
              : "flex-col gap-1 rounded border border-rose-500/40 bg-rose-500/10 px-3 py-2"
            : "hidden"
        }
      >
        <View class="flex-row items-center justify-between">
          <Text
            class={
              integrityReport()?.ok
                ? "text-xs font-semibold text-emerald-400"
                : "text-xs font-semibold text-rose-400"
            }
          >
            {integrityReport()?.ok
              ? "Integrity Check Passed (0 Foreign Key Violations)"
              : `Integrity Issues Found (${integrityReport()?.foreignKeyViolations ?? 0} FK Violations)`}
          </Text>
          <Text class="text-[10px] font-mono text-muted-foreground">
            {integrityReport() ? formatClock(integrityReport()!.checkedAt) : ""}
          </Text>
        </View>
        <Text class="text-[11px] font-mono text-muted-foreground">
          {integrityReport()?.messages.slice(0, 4).join(" · ") ?? ""}
        </Text>
      </View>

      {/* Last Backup / Export / Vacuum Output */}
      <View
        testID="database-last-artifact"
        class={
          lastBackup() || lastExport() || lastVacuum()
            ? "flex-col gap-1.5 rounded border border-border bg-background/50 px-3 py-2"
            : "hidden"
        }
      >
        <View
          class={
            lastBackup() ? "flex-row items-center justify-between gap-2" : "hidden"
          }
        >
          <Text class="flex-1 text-[11px] font-mono text-foreground line-clamp-1">
            {lastBackup()
              ? `Backup (${formatByteSize(lastBackup()!.sizeBytes)}): ${lastBackup()!.path ?? "saved"}`
              : ""}
          </Text>
          <View class={lastBackup()?.path ? "" : "hidden"}>
            <AppButton
              label="Copy"
              variant="ghost"
              size="xs"
              onPress={() => void handleCopyPath(lastBackup()?.path)}
            />
          </View>
        </View>

        <View
          class={
            lastExport() ? "flex-row items-center justify-between gap-2" : "hidden"
          }
        >
          <Text class="flex-1 text-[11px] font-mono text-foreground line-clamp-1">
            {lastExport()
              ? `JSON Export (${formatByteSize(lastExport()!.sizeBytes)}): ${lastExport()!.path ?? "saved"}`
              : ""}
          </Text>
          <View class={lastExport()?.path ? "" : "hidden"}>
            <AppButton
              label="Copy"
              variant="ghost"
              size="xs"
              onPress={() => void handleCopyPath(lastExport()?.path)}
            />
          </View>
        </View>

        <Text
          class={
            lastVacuum()
              ? "text-[11px] font-mono text-muted-foreground"
              : "hidden"
          }
        >
          {lastVacuum()
            ? `Last Compact (${formatClock(lastVacuum()!.completedAt)}): ${formatByteSize(lastVacuum()!.beforeBytes)} → ${formatByteSize(lastVacuum()!.afterBytes)} (reclaimed ${formatByteSize(lastVacuum()!.reclaimedBytes)})`
            : ""}
        </Text>
      </View>

      {/* Error Banner */}
      <View
        testID="database-error"
        class={
          errorText()
            ? "rounded border border-rose-500/50 bg-rose-500/15 px-3 py-2"
            : "hidden"
        }
      >
        <Text class="text-xs text-rose-300">{errorText() ?? ""}</Text>
      </View>

      {/* Footer */}
      <View class="flex-row items-center justify-end pt-2 border-t border-border">
        <AppButton
          testID="database-close-btn"
          label={t("common.close")}
          variant="secondary"
          onPress={() => ws.closeDatabaseModal()}
        />
      </View>
    </ModalDialog>
  );
}
