/**
 * MigrationWizardModal — 4-Step Selectable Postman One-Click Migration Wizard.
 *
 * Steps:
 * 1. Choose Source: Auto-detected local Postman backups (with one-click Import All
 *    or Load Backup), multi-file Picker (.json / .zip), or Paste JSON + Clipboard.
 * 2. Select Data: Summary counts, Select All / None, paginated checkboxes for
 *    Collections (format, folders/reqs/vars, JS script indicator) & Environments
 *    (var count), plus Globals and History toggles and warnings preview.
 * 3. Migration Options: Conflict strategy (Skip / Overwrite / Keep both),
 *    preserve nested folder hierarchy, activate first imported env, and live preview.
 * 4. Migration Report: Summary cards, totals, activated env badge, paginated
 *    per-item outcomes, non-fatal warnings, and Done / Migrate More actions.
 *
 * macOS 13.7.8 safety:
 * - Never destructures component props.
 * - Uses `<ModalDialog>`, `<Visible>`, and `class="hidden"` (zero `<If>` unmounts).
 * - Zero `<Scroll>` or `<List>` inside `<ModalDialog>` (fixed paginated slots only).
 * - No `<Select>`, `<Editor>`, `<Window>`, `<Tabs indicatorClass>`, `transition-*`, or `animate-*`.
 */

import { Clipboard, computed, effect, Picker, signal, Text, View } from "nsh";
import { Button, Checkbox, Input } from "nsh/base";
import {
  applyPostmanMigration,
  createDefaultMigrationOptions,
  createDefaultMigrationSelection,
  detectLocalPostmanBackups,
  readLocalPostmanBackup,
  scanPostmanSources,
} from "../storage/postmanMigration";
import { useI18n } from "../i18n";
import { useWorkspace } from "../types/contracts";
import type {
  LocalPostmanBackupInfo,
  LocalPostmanDetectionResult,
  MigrationConflictStrategy,
  MigrationItemOutcome,
  MigrationOptions,
  MigrationReport,
  MigrationSelection,
  MigrationSourceInput,
  MigrationWarning,
  PostmanMigrationScanResult,
  ScannedCollectionItem,
  ScannedEnvironmentItem,
} from "../types/migration";
import { AppButton, ModalDialog, Visible } from "./ui";

type WizardStep = 1 | 2 | 3 | 4;

type SelectableRow =
  | { kind: "collection"; item: ScannedCollectionItem }
  | { kind: "environment"; item: ScannedEnvironmentItem };

const LOCAL_PAGE_SIZE = 3;
const LOCAL_SLOTS = [0, 1, 2] as const;

const SELECT_PAGE_SIZE = 5;
const SELECT_SLOTS = [0, 1, 2, 3, 4] as const;

const OUTCOME_PAGE_SIZE = 5;
const OUTCOME_SLOTS = [0, 1, 2, 3, 4] as const;

const WARNING_SLOTS = [0, 1, 2] as const;

const STEP_ITEMS: readonly { step: WizardStep; shortLabel: string }[] = [
  { step: 1, shortLabel: "1. Source" },
  { step: 2, shortLabel: "2. Select Data" },
  { step: 3, shortLabel: "3. Options" },
  { step: 4, shortLabel: "4. Report" },
];

const CONFLICT_STRATEGIES: readonly {
  value: MigrationConflictStrategy;
  title: string;
  description: string;
}[] = [
  {
    value: "skip",
    title: "Skip duplicates",
    description: "Keep existing items unchanged when names match.",
  },
  {
    value: "overwrite",
    title: "Overwrite existing",
    description: "Replace existing items that have the same name.",
  },
  {
    value: "keep-both",
    title: "Keep both with suffix",
    description: "Import alongside existing items with a suffix.",
  },
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatBackupTime(mtimeMs: number): string {
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(mtimeMs).toISOString().slice(0, 10);
}

function conflictStrategyLabel(strategy: MigrationConflictStrategy): string {
  switch (strategy) {
    case "skip":
      return "Skip duplicates";
    case "overwrite":
      return "Overwrite existing";
    case "keep-both":
      return "Keep both with suffix";
  }
}

function outcomeActionBadgeClass(action: MigrationItemOutcome["action"]): string {
  switch (action) {
    case "imported":
      return "bg-emerald-500/15 border-emerald-500/40 text-emerald-400";
    case "overwritten":
      return "bg-amber-500/15 border-amber-500/40 text-amber-400";
    case "renamed":
      return "bg-sky-500/15 border-sky-500/40 text-sky-400";
    case "skipped":
      return "bg-muted border-border text-muted-foreground";
  }
}

function outcomeKindTag(kind: MigrationItemOutcome["kind"]): string {
  switch (kind) {
    case "collection":
      return "COL";
    case "environment":
      return "ENV";
    case "globals":
      return "GLB";
    case "history":
      return "HIS";
  }
}

function totalScannedItemCount(scan: PostmanMigrationScanResult): number {
  return (
    scan.collections.length +
    scan.environments.length +
    (scan.globals.length > 0 ? 1 : 0) +
    (scan.history.length > 0 ? 1 : 0)
  );
}

export function MigrationWizardModal() {
  const ws = useWorkspace();
  const { t } = useI18n();

  const stepLabel = (step: WizardStep): string => {
    switch (step) {
      case 1:
        return t("migration.n1Source");
      case 2:
        return t("migration.n2Select");
      case 3:
        return t("migration.n3Options");
      case 4:
        return t("migration.n4Report");
    }
  };

  const currentStep = signal<WizardStep>(1);
  const highestStepReached = signal<WizardStep>(1);

  // Step 1 state
  const localDetection = signal<LocalPostmanDetectionResult | null>(null);
  const localScanning = signal(false);
  const localPage = signal(0);
  const loadingSource = signal(false);
  const pasteJsonText = signal("");
  const sourceError = signal<string | null>(null);
  const sourceNote = signal<string | null>(null);

  // Step 2 state
  const scanResult = signal<PostmanMigrationScanResult | null>(null);
  const selection = signal<MigrationSelection>({
    collectionScanIds: [],
    environmentScanIds: [],
    includeGlobals: false,
    includeHistory: false,
  });
  const selectPage = signal(0);

  // Step 3 state
  const options = signal<MigrationOptions>(createDefaultMigrationOptions());

  // Step 4 state
  const report = signal<MigrationReport | null>(null);
  const reportPage = signal(0);

  // Auto-detect local Postman backups when wizard opens
  let prevOpen = false;
  effect(() => {
    const isOpen = ws.migrationWizardOpen();
    if (isOpen && !prevOpen) {
      resetWizard();
      void runLocalDetection();
    }
    prevOpen = isOpen;
  });

  function resetWizard() {
    currentStep.set(1);
    highestStepReached.set(1);
    localPage.set(0);
    loadingSource.set(false);
    pasteJsonText.set("");
    sourceError.set(null);
    sourceNote.set(null);
    scanResult.set(null);
    selection.set({
      collectionScanIds: [],
      environmentScanIds: [],
      includeGlobals: false,
      includeHistory: false,
    });
    selectPage.set(0);
    options.set(createDefaultMigrationOptions());
    report.set(null);
    reportPage.set(0);
  }

  async function runLocalDetection() {
    if (localScanning()) return;
    localScanning.set(true);
    try {
      const res = await detectLocalPostmanBackups();
      localDetection.set(res);
      localPage.set(0);
    } catch (err) {
      localDetection.set({
        status: "unavailable",
        platform: "unknown",
        searchedDirs: [],
        backups: [],
        message:
          err instanceof Error
            ? err.message
            : "Local Postman detection is unavailable in this environment.",
      });
    } finally {
      localScanning.set(false);
    }
  }

  function goToStep(step: WizardStep) {
    currentStep.set(step);
    if (step > highestStepReached()) {
      highestStepReached.set(step);
    }
  }

  function canJumpToStep(step: WizardStep): boolean {
    const cur = currentStep();
    if (step === cur) return false;
    if (cur === 4) {
      return step === 1;
    }
    if (step < cur) return true;
    if (step === 2) return scanResult() !== null && highestStepReached() >= 2;
    if (step === 3) {
      return (
        scanResult() !== null &&
        hasAnySelected() &&
        highestStepReached() >= 3
      );
    }
    return false;
  }

  function loadScannedInputs(inputs: MigrationSourceInput[]): PostmanMigrationScanResult | null {
    sourceError.set(null);
    sourceNote.set(null);
    try {
      const scanned = scanPostmanSources(inputs);
      if (totalScannedItemCount(scanned) === 0) {
        const firstWarn = scanned.warnings[0]?.message;
        sourceError.set(
          firstWarn
            ? `No Postman data found: ${firstWarn}`
            : "No Postman collections, environments, globals, or history found in the selected source.",
        );
        return null;
      }
      scanResult.set(scanned);
      selection.set(createDefaultMigrationSelection(scanned));
      selectPage.set(0);
      return scanned;
    } catch (err) {
      sourceError.set(
        err instanceof Error ? err.message : "Failed to parse Postman source.",
      );
      return null;
    }
  }

  function executeMigrationWith(
    scanned: PostmanMigrationScanResult,
    sel: MigrationSelection,
    opts: MigrationOptions,
  ) {
    const execResult = applyPostmanMigration(
      {
        collections: ws.collections(),
        environments: ws.environments(),
        globals: ws.globals(),
        history: ws.history(),
        activeEnvId: ws.activeEnvId(),
      },
      scanned,
      sel,
      opts,
    );
    ws.applyMigrationResult(execResult);
    report.set(execResult.report);
    reportPage.set(0);

    const colCount =
      execResult.report.collections.imported +
      execResult.report.collections.overwritten +
      execResult.report.collections.renamed;
    const envCount =
      execResult.report.environments.imported +
      execResult.report.environments.overwritten +
      execResult.report.environments.renamed;
    if (colCount > 0) {
      ws.setSidebarSection("collections");
    } else if (envCount > 0 || execResult.report.globals.imported > 0) {
      ws.setSidebarSection("environments");
    } else if (execResult.report.history.imported > 0) {
      ws.setSidebarSection("history");
    }
    goToStep(4);
  }

  async function handleLoadLocalBackup(
    backup: LocalPostmanBackupInfo,
    quickImportAll: boolean,
  ) {
    if (loadingSource()) return;
    loadingSource.set(true);
    sourceError.set(null);
    sourceNote.set(null);
    try {
      const input = await readLocalPostmanBackup(backup.path);
      const scanned = loadScannedInputs([input]);
      if (!scanned) return;
      if (quickImportAll) {
        const defaultSel = createDefaultMigrationSelection(scanned);
        const defaultOpts = createDefaultMigrationOptions();
        selection.set(defaultSel);
        options.set(defaultOpts);
        executeMigrationWith(scanned, defaultSel, defaultOpts);
      } else {
        goToStep(2);
      }
    } catch (err) {
      sourceError.set(
        err instanceof Error
          ? err.message
          : `Failed to read backup "${backup.filename}".`,
      );
    } finally {
      loadingSource.set(false);
    }
  }

  async function handlePickFiles() {
    if (loadingSource()) return;
    loadingSource.set(true);
    sourceError.set(null);
    sourceNote.set(null);
    try {
      const picked = await Picker.pickFiles({
        multiple: true,
        limit: 100,
        filters: [{ name: "Postman Exports", extensions: ["json", "zip"] }],
      });
      if (!picked || picked.length === 0) return;

      const inputs: MigrationSourceInput[] = [];
      const skippedNames: string[] = [];

      for (const entry of picked) {
        if (entry.status === "tooLarge" || !entry.file) {
          skippedNames.push(entry.name);
          continue;
        }
        const lower = entry.name.toLowerCase();
        if (lower.endsWith(".zip")) {
          const buf = await entry.file.arrayBuffer();
          inputs.push({ name: entry.name, content: new Uint8Array(buf) });
        } else {
          const text = await entry.file.text();
          inputs.push({ name: entry.name, content: text });
        }
      }

      if (inputs.length === 0) {
        sourceError.set(
          skippedNames.length > 0
            ? `Selected file(s) could not be read: ${skippedNames.join(", ")}`
            : "No readable files were selected.",
        );
        return;
      }

      const scanned = loadScannedInputs(inputs);
      if (scanned) {
        goToStep(2);
      }
    } catch (err) {
      sourceError.set(
        err instanceof Error ? err.message : "Failed to read selected files.",
      );
    } finally {
      loadingSource.set(false);
    }
  }

  async function handlePasteClipboard() {
    sourceError.set(null);
    sourceNote.set(null);
    try {
      const text = await Clipboard.readText();
      if (!text.trim()) {
        sourceError.set("Clipboard does not contain text.");
        return;
      }
      pasteJsonText.set(text);
      sourceNote.set("Pasted JSON from clipboard.");
    } catch (err) {
      sourceError.set(
        err instanceof Error ? err.message : "Could not read clipboard.",
      );
    }
  }

  function handleScanPastedJson() {
    const raw = pasteJsonText().trim();
    if (!raw) {
      sourceError.set("Paste Postman JSON before scanning.");
      return;
    }
    const scanned = loadScannedInputs([
      { name: "Pasted JSON", content: raw },
    ]);
    if (scanned) {
      goToStep(2);
    }
  }

  // -------------------------------------------------------------------------
  // Step 1 Derived Local Backup Pagination
  // -------------------------------------------------------------------------

  const localBackups = computed<LocalPostmanBackupInfo[]>(
    () => localDetection()?.backups ?? [],
  );

  const localTotalPages = computed(() =>
    Math.max(1, Math.ceil(localBackups().length / LOCAL_PAGE_SIZE)),
  );

  const localPageBackups = computed<LocalPostmanBackupInfo[]>(() => {
    const start = localPage() * LOCAL_PAGE_SIZE;
    return localBackups().slice(start, start + LOCAL_PAGE_SIZE);
  });

  // -------------------------------------------------------------------------
  // Step 2 Derived Selection & Pagination
  // -------------------------------------------------------------------------

  const selectableRows = computed<SelectableRow[]>(() => {
    const scan = scanResult();
    if (!scan) return [];
    const rows: SelectableRow[] = [];
    for (const col of scan.collections) {
      rows.push({ kind: "collection", item: col });
    }
    for (const env of scan.environments) {
      rows.push({ kind: "environment", item: env });
    }
    return rows;
  });

  const selectTotalPages = computed(() =>
    Math.max(1, Math.ceil(selectableRows().length / SELECT_PAGE_SIZE)),
  );

  const selectPageRows = computed<SelectableRow[]>(() => {
    const start = selectPage() * SELECT_PAGE_SIZE;
    return selectableRows().slice(start, start + SELECT_PAGE_SIZE);
  });

  const selectedCollectionSet = computed(
    () => new Set(selection().collectionScanIds),
  );

  const selectedEnvSet = computed(
    () => new Set(selection().environmentScanIds),
  );

  const hasAnySelected = computed(() => {
    const sel = selection();
    const scan = scanResult();
    if (!scan) return false;
    return (
      sel.collectionScanIds.length > 0 ||
      sel.environmentScanIds.length > 0 ||
      (sel.includeGlobals && scan.globals.length > 0) ||
      (sel.includeHistory && scan.history.length > 0)
    );
  });

  function toggleCollection(scanId: string, checked: boolean) {
    selection.update((prev) => {
      const nextIds = checked
        ? prev.collectionScanIds.includes(scanId)
          ? prev.collectionScanIds
          : [...prev.collectionScanIds, scanId]
        : prev.collectionScanIds.filter((id) => id !== scanId);
      return { ...prev, collectionScanIds: nextIds };
    });
  }

  function toggleEnvironment(scanId: string, checked: boolean) {
    selection.update((prev) => {
      const nextIds = checked
        ? prev.environmentScanIds.includes(scanId)
          ? prev.environmentScanIds
          : [...prev.environmentScanIds, scanId]
        : prev.environmentScanIds.filter((id) => id !== scanId);
      return { ...prev, environmentScanIds: nextIds };
    });
  }

  function handleSelectAll() {
    const scan = scanResult();
    if (!scan) return;
    selection.set(createDefaultMigrationSelection(scan));
  }

  function handleSelectNone() {
    selection.set({
      collectionScanIds: [],
      environmentScanIds: [],
      includeGlobals: false,
      includeHistory: false,
    });
  }

  // -------------------------------------------------------------------------
  // Step 3 Derived Preview Stats
  // -------------------------------------------------------------------------

  const selectedPreviewStats = computed(() => {
    const scan = scanResult();
    const sel = selection();
    if (!scan) {
      return {
        collections: 0,
        requests: 0,
        folders: 0,
        environments: 0,
        envVars: 0,
        globals: 0,
        history: 0,
      };
    }
    const colIds = new Set(sel.collectionScanIds);
    const envIds = new Set(sel.environmentScanIds);
    let requests = 0;
    let folders = 0;
    let colCount = 0;
    for (const c of scan.collections) {
      if (colIds.has(c.scanId)) {
        colCount += 1;
        requests += c.requestCount;
        folders += c.folderCount;
      }
    }
    let envCount = 0;
    let envVars = 0;
    for (const e of scan.environments) {
      if (envIds.has(e.scanId)) {
        envCount += 1;
        envVars += e.variableCount;
      }
    }
    return {
      collections: colCount,
      requests,
      folders,
      environments: envCount,
      envVars,
      globals: sel.includeGlobals ? scan.globals.length : 0,
      history: sel.includeHistory ? scan.history.length : 0,
    };
  });

  function handleStartMigration() {
    const scan = scanResult();
    if (!scan || !hasAnySelected()) return;
    executeMigrationWith(scan, selection(), options());
  }

  // -------------------------------------------------------------------------
  // Step 4 Derived Report Pagination
  // -------------------------------------------------------------------------

  const reportOutcomes = computed<MigrationItemOutcome[]>(
    () => report()?.outcomes ?? [],
  );

  const reportTotalPages = computed(() =>
    Math.max(1, Math.ceil(reportOutcomes().length / OUTCOME_PAGE_SIZE)),
  );

  const reportPageOutcomes = computed<MigrationItemOutcome[]>(() => {
    const start = reportPage() * OUTCOME_PAGE_SIZE;
    return reportOutcomes().slice(start, start + OUTCOME_PAGE_SIZE);
  });

  const scanWarnings = computed<MigrationWarning[]>(
    () => scanResult()?.warnings ?? [],
  );

  const reportWarnings = computed<MigrationWarning[]>(
    () => report()?.warnings ?? [],
  );

  // -------------------------------------------------------------------------
  // Render
  // -------------------------------------------------------------------------

  return (
    <ModalDialog
      testID="migration-wizard-dialog"
      open={ws.migrationWizardOpen()}
      onClose={() => ws.closeMigrationWizard()}
      title={t("migration.migrateFromPostman")}
      widthClass="w-[660px]"
    >
      {/* Stepper Header */}
      <View
        testID="migration-stepper"
        class="flex-row items-center gap-1.5 border-b border-border pb-2.5"
      >
        {STEP_ITEMS.map((item) => {
          const isCurrent = () => currentStep() === item.step;
          const isCompleted = () => currentStep() > item.step;
          const clickable = () => canJumpToStep(item.step);
          return (
            <Button
              testID={`migration-step-tab-${item.step}`}
              accessibilityLabel={`Go to ${item.shortLabel}`}
              disabled={!clickable() && !isCurrent()}
              onPress={() => {
                if (!clickable()) return;
                if (currentStep() === 4 && item.step === 1) {
                  resetWizard();
                  void runLocalDetection();
                  return;
                }
                goToStep(item.step);
              }}
              class={`flex-1 flex-row items-center justify-center gap-1 rounded-(--radius) border px-2 py-1.5 disabled:opacity-50 ${
                isCurrent()
                  ? "border-primary bg-primary/15"
                  : isCompleted()
                    ? "border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20"
                    : "border-border bg-secondary/40"
              }`}
            >
              <Text
                class={
                  isCompleted()
                    ? "text-[10px] font-bold text-emerald-400"
                    : "hidden"
                }
              >
                ✓
              </Text>
              <Text
                class={`text-[11px] font-medium ${
                  isCurrent()
                    ? "text-primary font-semibold"
                    : isCompleted()
                      ? "text-emerald-300"
                      : "text-muted-foreground"
                }`}
              >
                {stepLabel(item.step)}
              </Text>
            </Button>
          );
        })}
      </View>

      {/* =================================================================== */}
      {/* STEP 1: CHOOSE SOURCE                                               */}
      {/* =================================================================== */}
      <Visible
        when={currentStep() === 1}
        testID="migration-step-1"
        class="flex-col gap-3"
      >
        {/* 1A. Local Postman Auto-Detect */}
        <View
          testID="migration-local-section"
          class="flex-col gap-2 rounded-(--radius) border border-border bg-background/60 p-3"
        >
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-col gap-0.5 flex-1">
              <Text class="text-xs font-semibold text-foreground">
                {t("migration.localPostmanBackups")}
              </Text>
              <Text class="text-[11px] text-muted-foreground">
                {t("migration.automaticallyChecksYourLocalPostmanDesktop")}
              </Text>
            </View>
            <AppButton
              testID="migration-rescan-local-btn"
              label={localScanning() ? t("migration.scanning") : t("migration.rescan")}
              variant="secondary"
              size="xs"
              disabled={localScanning() || loadingSource()}
              onPress={() => void runLocalDetection()}
            />
          </View>

          {/* Scanning state */}
          <View class={localScanning() ? "py-1.5" : "hidden"}>
            <Text class="text-xs text-muted-foreground">
              Scanning local Postman directories...
            </Text>
          </View>

          {/* Not found / unavailable fallback */}
          <View
            testID="migration-local-fallback"
            class={
              !localScanning() && localBackups().length === 0
                ? "rounded bg-muted/40 px-2.5 py-2"
                : "hidden"
            }
          >
            <Text class="text-xs text-muted-foreground">
              {localDetection()?.message ??
                "No local Postman backups found. Choose exported .json / .zip files or paste JSON below."}
            </Text>
          </View>

          {/* Detected backup rows (fixed slots, paginated) */}
          <View
            testID="migration-local-list"
            class={
              !localScanning() && localBackups().length > 0
                ? "flex-col gap-1.5"
                : "hidden"
            }
          >
            {LOCAL_SLOTS.map((slotIdx) => {
              const backup = () => localPageBackups()[slotIdx] ?? null;
              return (
                <View
                  testID={
                    backup() ? `migration-local-row-${slotIdx}` : undefined
                  }
                  class={
                    backup()
                      ? "flex-row items-center justify-between gap-2 rounded border border-border bg-card px-2.5 py-1.5"
                      : "hidden"
                  }
                >
                  <View class="flex-col flex-1 gap-0.5">
                    <Text class="text-xs font-mono font-medium text-foreground line-clamp-1">
                      {backup()?.filename ?? ""}
                    </Text>
                    <Text class="text-[10px] text-muted-foreground">
                      {backup()
                        ? `${formatBytes(backup()!.sizeBytes)} · ${formatBackupTime(backup()!.mtimeMs)}`
                        : ""}
                    </Text>
                  </View>
                  <View class="flex-row items-center gap-1.5">
                    <AppButton
                      testID={`migration-local-load-${slotIdx}`}
                      label="Load Backup"
                      variant="secondary"
                      size="xs"
                      disabled={loadingSource()}
                      onPress={() => {
                        const b = backup();
                        if (b) void handleLoadLocalBackup(b, false);
                      }}
                    />
                    <AppButton
                      testID={`migration-local-quick-${slotIdx}`}
                      label="Import All"
                      variant="primary"
                      size="xs"
                      disabled={loadingSource()}
                      onPress={() => {
                        const b = backup();
                        if (b) void handleLoadLocalBackup(b, true);
                      }}
                    />
                  </View>
                </View>
              );
            })}

            {/* Local backup pagination */}
            <View
              class={
                localTotalPages() > 1
                  ? "flex-row items-center justify-between pt-1"
                  : "hidden"
              }
            >
              <Text class="text-[10px] text-muted-foreground">
                {`Page ${localPage() + 1} of ${localTotalPages()} (${localBackups().length} backups)`}
              </Text>
              <View class="flex-row items-center gap-1">
                <AppButton
                  label="Prev"
                  variant="ghost"
                  size="xs"
                  disabled={localPage() <= 0}
                  onPress={() => localPage.update((p) => Math.max(0, p - 1))}
                />
                <AppButton
                  label="Next"
                  variant="ghost"
                  size="xs"
                  disabled={localPage() >= localTotalPages() - 1}
                  onPress={() =>
                    localPage.update((p) =>
                      Math.min(localTotalPages() - 1, p + 1),
                    )
                  }
                />
              </View>
            </View>
          </View>
        </View>

        {/* 1B. Multi-File / Data Dump Picker */}
        <View class="flex-row items-center justify-between gap-3 rounded-(--radius) border border-border bg-background/60 p-3">
          <View class="flex-col gap-0.5 flex-1">
            <Text class="text-xs font-semibold text-foreground">
              {t("migration.importExportFilesJsonZip")}
            </Text>
            <Text class="text-[11px] text-muted-foreground">
              {t("migration.selectAPostmanDataDumpZip")}
            </Text>
          </View>
          <AppButton
            testID="migration-pick-files-btn"
            label={
              loadingSource()
                ? t("modals.reading")
                : t("migration.chooseFilesJsonZip")
            }
            variant="secondary"
            size="sm"
            disabled={loadingSource()}
            onPress={() => void handlePickFiles()}
          />
        </View>

        {/* 1C. Paste JSON */}
        <View class="flex-col gap-2 rounded-(--radius) border border-border bg-background/60 p-3">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs font-semibold text-foreground">
              {t("migration.pastePostmanJson")}
            </Text>
            <View class="flex-row items-center gap-1.5">
              <AppButton
                testID="migration-paste-clipboard-btn"
                label={t("migration.pasteFromClipboard")}
                variant="secondary"
                size="xs"
                onPress={() => void handlePasteClipboard()}
              />
              <AppButton
                testID="migration-scan-paste-btn"
                label={t("migration.scanJson")}
                variant="primary"
                size="xs"
                disabled={loadingSource()}
                onPress={handleScanPastedJson}
              />
            </View>
          </View>
          <Input
            testID="migration-paste-input"
            multiline
            value={pasteJsonText()}
            placeholder="Paste Postman Collection (v1/v2.0/v2.1), Environment, Globals, or Data Dump JSON..."
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => {
              pasteJsonText.set(value);
              if (sourceError()) sourceError.set(null);
            }}
            class="h-28 rounded border border-input bg-card p-2 text-xs font-mono text-foreground"
          />
        </View>

        {/* Source Note */}
        <View
          class={
            sourceNote()
              ? "rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5"
              : "hidden"
          }
        >
          <Text class="text-xs text-emerald-400">{sourceNote() ?? ""}</Text>
        </View>

        {/* Source Error */}
        <View
          testID="migration-source-error"
          class={
            sourceError()
              ? "rounded border border-rose-500/50 bg-rose-500/15 px-2.5 py-2"
              : "hidden"
          }
        >
          <Text class="text-xs text-rose-300 font-medium">
            {sourceError() ?? ""}
          </Text>
        </View>

        {/* Step 1 Footer */}
        <View class="flex-row items-center justify-end gap-2 pt-1 border-t border-border">
          <AppButton
            testID="migration-cancel-btn"
            label={t("common.cancel")}
            variant="ghost"
            onPress={() => ws.closeMigrationWizard()}
          />
        </View>
      </Visible>

      {/* =================================================================== */}
      {/* STEP 2: SELECT DATA TO MIGRATE                                      */}
      {/* =================================================================== */}
      <Visible
        when={currentStep() === 2}
        testID="migration-step-2"
        class="flex-col gap-3"
      >
        {/* Summary counts + Select All / None */}
        <View class="flex-row items-center justify-between gap-2 rounded-(--radius) border border-border bg-background/60 px-3 py-2">
          <View class="flex-col gap-0.5 flex-1">
            <Text class="text-xs font-semibold text-foreground">
              {`Found ${scanResult()?.collections.length ?? 0} collection${(scanResult()?.collections.length ?? 0) === 1 ? "" : "s"}, ${scanResult()?.environments.length ?? 0} environment${(scanResult()?.environments.length ?? 0) === 1 ? "" : "s"}, ${scanResult()?.globals.length ?? 0} global${(scanResult()?.globals.length ?? 0) === 1 ? "" : "s"}, ${scanResult()?.history.length ?? 0} history`}
            </Text>
            <Text class="text-[11px] text-muted-foreground line-clamp-1">
              {`Sources: ${(scanResult()?.sourceLabels ?? []).join(", ")}`}
            </Text>
          </View>
          <View class="flex-row items-center gap-1.5">
            <AppButton
              testID="migration-select-all-btn"
              label={t("migration.selectAll")}
              variant="secondary"
              size="xs"
              onPress={handleSelectAll}
            />
            <AppButton
              testID="migration-select-none-btn"
              label={t("migration.selectNone")}
              variant="ghost"
              size="xs"
              onPress={handleSelectNone}
            />
          </View>
        </View>

        {/* Paginated Collections & Environments List (fixed slots, NO <Scroll>/<List>) */}
        <View
          testID="migration-select-list"
          class={
            selectableRows().length > 0 ? "flex-col gap-1.5" : "hidden"
          }
        >
          {SELECT_SLOTS.map((slotIdx) => {
            const row = () => selectPageRows()[slotIdx] ?? null;
            const colItem = () => {
              const r = row();
              return r && r.kind === "collection" ? r.item : null;
            };
            const envItem = () => {
              const r = row();
              return r && r.kind === "environment" ? r.item : null;
            };
            const isChecked = () => {
              const c = colItem();
              if (c) return selectedCollectionSet().has(c.scanId);
              const e = envItem();
              if (e) return selectedEnvSet().has(e.scanId);
              return false;
            };
            const label = () => {
              const c = colItem();
              if (c) return `Toggle collection ${c.collection.name}`;
              const e = envItem();
              if (e) return `Toggle environment ${e.environment.name}`;
              return "Toggle item";
            };
            return (
              <View
                testID={row() ? `migration-select-row-${slotIdx}` : undefined}
                class={
                  row()
                    ? "flex-row items-center gap-2.5 rounded border border-border bg-background/60 px-2.5 py-2"
                    : "hidden"
                }
              >
                <Checkbox
                  testID={`migration-item-check-${slotIdx}`}
                  checked={isChecked()}
                  accessibilityLabel={label()}
                  onChange={({ checked }) => {
                    const c = colItem();
                    if (c) {
                      toggleCollection(c.scanId, checked);
                      return;
                    }
                    const e = envItem();
                    if (e) {
                      toggleEnvironment(e.scanId, checked);
                    }
                  }}
                  indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
                  indicator={
                    <Text
                      class={
                        isChecked()
                          ? "text-[10px] font-bold text-primary-foreground"
                          : "text-[10px] opacity-0"
                      }
                    >
                      ✓
                    </Text>
                  }
                />

                {/* Type badge */}
                <View
                  class={
                    colItem()
                      ? "rounded border border-primary/40 bg-primary/15 px-1.5 py-0.5"
                      : "rounded border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5"
                  }
                >
                  <Text
                    class={`text-[10px] font-mono font-semibold ${
                      colItem() ? "text-primary" : "text-sky-400"
                    }`}
                  >
                    {colItem() ? `COL ${colItem()!.format}` : "ENV"}
                  </Text>
                </View>

                {/* Name & metadata */}
                <View class="flex-col flex-1 gap-0.5">
                  <Text class="text-xs font-medium text-foreground line-clamp-1">
                    {colItem()?.collection.name ??
                      envItem()?.environment.name ??
                      ""}
                  </Text>
                  <Text class="text-[10px] text-muted-foreground line-clamp-1">
                    {colItem()
                      ? `${colItem()!.folderCount} folder${colItem()!.folderCount === 1 ? "" : "s"} · ${colItem()!.requestCount} request${colItem()!.requestCount === 1 ? "" : "s"} · ${colItem()!.variableCount} var${colItem()!.variableCount === 1 ? "" : "s"}`
                      : envItem()
                        ? `${envItem()!.variableCount} variable${envItem()!.variableCount === 1 ? "" : "s"}`
                        : ""}
                  </Text>
                </View>

                {/* Script indicator for collections */}
                <View
                  class={
                    colItem()?.hasScripts
                      ? "rounded bg-emerald-500/15 border border-emerald-500/30 px-1.5 py-0.5"
                      : "hidden"
                  }
                >
                  <Text class="text-[10px] font-mono font-semibold text-emerald-400">
                    JS
                  </Text>
                </View>
              </View>
            );
          })}

          {/* Pagination controls */}
          <View
            class={
              selectTotalPages() > 1
                ? "flex-row items-center justify-between pt-1"
                : "hidden"
            }
          >
            <Text class="text-[11px] text-muted-foreground">
              {`Page ${selectPage() + 1} of ${selectTotalPages()} (${selectableRows().length} items)`}
            </Text>
            <View class="flex-row items-center gap-1.5">
              <AppButton
                testID="migration-select-prev-page"
                label="Prev"
                variant="secondary"
                size="xs"
                disabled={selectPage() <= 0}
                onPress={() => selectPage.update((p) => Math.max(0, p - 1))}
              />
              <AppButton
                testID="migration-select-next-page"
                label="Next"
                variant="secondary"
                size="xs"
                disabled={selectPage() >= selectTotalPages() - 1}
                onPress={() =>
                  selectPage.update((p) =>
                    Math.min(selectTotalPages() - 1, p + 1),
                  )
                }
              />
            </View>
          </View>
        </View>

        {/* Globals & History Toggles */}
        <View
          class={
            (scanResult()?.globals.length ?? 0) > 0 ||
            (scanResult()?.history.length ?? 0) > 0
              ? "flex-row items-center gap-2"
              : "hidden"
          }
        >
          {/* Globals Toggle */}
          <View
            testID="migration-globals-row"
            class={
              (scanResult()?.globals.length ?? 0) > 0
                ? "flex-1 flex-row items-center gap-2 rounded border border-border bg-background/60 px-2.5 py-2"
                : "hidden"
            }
          >
            <Checkbox
              testID="migration-globals-check"
              checked={selection().includeGlobals}
              accessibilityLabel="Include global variables"
              onChange={({ checked }) =>
                selection.update((prev) => ({
                  ...prev,
                  includeGlobals: checked,
                }))
              }
              indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
              indicator={
                <Text
                  class={
                    selection().includeGlobals
                      ? "text-[10px] font-bold text-primary-foreground"
                      : "text-[10px] opacity-0"
                  }
                >
                  ✓
                </Text>
              }
            />
            <View class="flex-col flex-1">
              <Text class="text-xs font-medium text-foreground">
                Global Variables
              </Text>
              <Text class="text-[10px] text-muted-foreground">
                {`${scanResult()?.globals.length ?? 0} variable${(scanResult()?.globals.length ?? 0) === 1 ? "" : "s"}`}
              </Text>
            </View>
          </View>

          {/* History Toggle */}
          <View
            testID="migration-history-row"
            class={
              (scanResult()?.history.length ?? 0) > 0
                ? "flex-1 flex-row items-center gap-2 rounded border border-border bg-background/60 px-2.5 py-2"
                : "hidden"
            }
          >
            <Checkbox
              testID="migration-history-check"
              checked={selection().includeHistory}
              accessibilityLabel="Include request history"
              onChange={({ checked }) =>
                selection.update((prev) => ({
                  ...prev,
                  includeHistory: checked,
                }))
              }
              indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
              indicator={
                <Text
                  class={
                    selection().includeHistory
                      ? "text-[10px] font-bold text-primary-foreground"
                      : "text-[10px] opacity-0"
                  }
                >
                  ✓
                </Text>
              }
            />
            <View class="flex-col flex-1">
              <Text class="text-xs font-medium text-foreground">
                Request History
              </Text>
              <Text class="text-[10px] text-muted-foreground">
                {`${scanResult()?.history.length ?? 0} entr${(scanResult()?.history.length ?? 0) === 1 ? "y" : "ies"}`}
              </Text>
            </View>
          </View>
        </View>

        {/* Scan Warnings Preview */}
        <View
          testID="migration-scan-warnings"
          class={
            scanWarnings().length > 0
              ? "flex-col gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-2"
              : "hidden"
          }
        >
          <Text class="text-[11px] font-semibold text-amber-400">
            {`${scanWarnings().length} scan warning${scanWarnings().length === 1 ? "" : "s"}`}
          </Text>
          {WARNING_SLOTS.map((slotIdx) => {
            const w = () => scanWarnings()[slotIdx] ?? null;
            return (
              <Text
                class={
                  w()
                    ? "text-[11px] text-amber-200 line-clamp-1"
                    : "hidden"
                }
              >
                {w() ? `• [${w()!.scope}] ${w()!.message}` : ""}
              </Text>
            );
          })}
          <Text
            class={
              scanWarnings().length > WARNING_SLOTS.length
                ? "text-[10px] text-amber-300/80"
                : "hidden"
            }
          >
            {`+${scanWarnings().length - WARNING_SLOTS.length} more warning(s)`}
          </Text>
        </View>

        {/* Step 2 Footer */}
        <View class="flex-row items-center justify-between gap-2 pt-1 border-t border-border">
          <AppButton
            testID="migration-step2-back-btn"
            label={t("migration.back")}
            variant="ghost"
            onPress={() => goToStep(1)}
          />
          <AppButton
            testID="migration-step2-next-btn"
            label={t("migration.nextOptions")}
            variant="primary"
            disabled={!hasAnySelected()}
            onPress={() => goToStep(3)}
          />
        </View>
      </Visible>

      {/* =================================================================== */}
      {/* STEP 3: MIGRATION OPTIONS                                           */}
      {/* =================================================================== */}
      <Visible
        when={currentStep() === 3}
        testID="migration-step-3"
        class="flex-col gap-3"
      >
        {/* Conflict Strategy Selector */}
        <View class="flex-col gap-1.5">
          <Text class="text-xs font-semibold text-foreground">
            Duplicate Name Handling
          </Text>
          <View class="flex-row gap-2">
            {CONFLICT_STRATEGIES.map((strategy) => {
              const isSelected = () =>
                options().conflictStrategy === strategy.value;
              return (
                <Button
                  testID={`migration-conflict-${strategy.value}`}
                  accessibilityLabel={strategy.title}
                  selected={isSelected()}
                  onPress={() =>
                    options.update((prev) => ({
                      ...prev,
                      conflictStrategy: strategy.value,
                    }))
                  }
                  class={`flex-1 flex-col gap-1 rounded-(--radius) border p-2.5 ${
                    isSelected()
                      ? "border-primary bg-primary/15"
                      : "border-border bg-background/60 hover:bg-accent/60"
                  }`}
                >
                  <Text
                    class={`text-xs font-semibold ${
                      isSelected() ? "text-primary" : "text-foreground"
                    }`}
                  >
                    {strategy.title}
                  </Text>
                  <Text class="text-[10px] text-muted-foreground">
                    {strategy.description}
                  </Text>
                </Button>
              );
            })}
          </View>
        </View>

        {/* Toggle Options */}
        <View class="flex-col gap-2 rounded-(--radius) border border-border bg-background/60 p-3">
          <Text class="text-xs font-semibold text-foreground">
            Import Preferences
          </Text>

          <View class="flex-row items-center gap-2.5">
            <Checkbox
              testID="migration-opt-folders"
              checked={options().preserveFolderHierarchy}
              accessibilityLabel="Preserve nested folder hierarchy"
              onChange={({ checked }) =>
                options.update((prev) => ({
                  ...prev,
                  preserveFolderHierarchy: checked,
                }))
              }
              indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
              indicator={
                <Text
                  class={
                    options().preserveFolderHierarchy
                      ? "text-[10px] font-bold text-primary-foreground"
                      : "text-[10px] opacity-0"
                  }
                >
                  ✓
                </Text>
              }
            />
            <View class="flex-col flex-1">
              <Text class="text-xs font-medium text-foreground">
                Preserve nested folder hierarchy
              </Text>
              <Text class="text-[10px] text-muted-foreground">
                Uncheck to flatten all folder requests into each collection root.
              </Text>
            </View>
          </View>

          <View class="flex-row items-center gap-2.5">
            <Checkbox
              testID="migration-opt-activate-env"
              checked={options().activateFirstImportedEnv}
              accessibilityLabel="Activate first imported environment"
              onChange={({ checked }) =>
                options.update((prev) => ({
                  ...prev,
                  activateFirstImportedEnv: checked,
                }))
              }
              indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
              indicator={
                <Text
                  class={
                    options().activateFirstImportedEnv
                      ? "text-[10px] font-bold text-primary-foreground"
                      : "text-[10px] opacity-0"
                  }
                >
                  ✓
                </Text>
              }
            />
            <View class="flex-col flex-1">
              <Text class="text-xs font-medium text-foreground">
                Activate first imported environment
              </Text>
              <Text class="text-[10px] text-muted-foreground">
                Automatically selects the first imported environment in the top bar.
              </Text>
            </View>
          </View>
        </View>

        {/* Preview Summary */}
        <View
          testID="migration-options-preview"
          class="flex-col gap-1.5 rounded-(--radius) border border-primary/30 bg-primary/10 p-3"
        >
          <Text class="text-xs font-semibold text-foreground">
            Ready to Migrate
          </Text>
          <Text class="text-xs text-muted-foreground">
            {`${selectedPreviewStats().collections} collection${selectedPreviewStats().collections === 1 ? "" : "s"} (${selectedPreviewStats().requests} reqs, ${selectedPreviewStats().folders} folders) · ${selectedPreviewStats().environments} environment${selectedPreviewStats().environments === 1 ? "" : "s"} (${selectedPreviewStats().envVars} vars) · ${selectedPreviewStats().globals} global${selectedPreviewStats().globals === 1 ? "" : "s"} · ${selectedPreviewStats().history} history`}
          </Text>
          <Text class="text-[11px] font-mono text-primary">
            {`Strategy: ${conflictStrategyLabel(options().conflictStrategy)} · Folders: ${options().preserveFolderHierarchy ? "Nested" : "Flattened"}`}
          </Text>
        </View>

        {/* Step 3 Footer */}
        <View class="flex-row items-center justify-between gap-2 pt-1 border-t border-border">
          <AppButton
            testID="migration-step3-back-btn"
            label={t("migration.back")}
            variant="ghost"
            onPress={() => goToStep(2)}
          />
          <AppButton
            testID="migration-start-btn"
            label={t("migration.startMigration")}
            variant="primary"
            disabled={!hasAnySelected()}
            onPress={handleStartMigration}
          />
        </View>
      </Visible>

      {/* =================================================================== */}
      {/* STEP 4: MIGRATION REPORT                                            */}
      {/* =================================================================== */}
      <Visible
        when={currentStep() === 4}
        testID="migration-step-4"
        class="flex-col gap-3"
      >
        {/* Summary Cards */}
        <View class="flex-row gap-2">
          <View class="flex-1 flex-col gap-0.5 rounded-(--radius) border border-border bg-background/60 p-2.5">
            <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
              Collections
            </Text>
            <Text
              testID="migration-report-col-count"
              class="text-base font-bold font-mono text-emerald-400"
            >
              {String(
                (report()?.collections.imported ?? 0) +
                  (report()?.collections.overwritten ?? 0) +
                  (report()?.collections.renamed ?? 0),
              )}
            </Text>
            <Text class="text-[10px] text-muted-foreground">
              {`${report()?.collections.skipped ?? 0} skipped`}
            </Text>
          </View>

          <View class="flex-1 flex-col gap-0.5 rounded-(--radius) border border-border bg-background/60 p-2.5">
            <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
              Environments
            </Text>
            <Text
              testID="migration-report-env-count"
              class="text-base font-bold font-mono text-sky-400"
            >
              {String(
                (report()?.environments.imported ?? 0) +
                  (report()?.environments.overwritten ?? 0) +
                  (report()?.environments.renamed ?? 0),
              )}
            </Text>
            <Text class="text-[10px] text-muted-foreground">
              {`${report()?.environments.skipped ?? 0} skipped`}
            </Text>
          </View>

          <View class="flex-1 flex-col gap-0.5 rounded-(--radius) border border-border bg-background/60 p-2.5">
            <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
              Globals
            </Text>
            <Text
              testID="migration-report-globals-count"
              class="text-base font-bold font-mono text-amber-400"
            >
              {String(
                (report()?.globals.imported ?? 0) +
                  (report()?.globals.overwritten ?? 0),
              )}
            </Text>
            <Text class="text-[10px] text-muted-foreground">
              {`${report()?.globals.skipped ?? 0} skipped`}
            </Text>
          </View>

          <View class="flex-1 flex-col gap-0.5 rounded-(--radius) border border-border bg-background/60 p-2.5">
            <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
              History
            </Text>
            <Text
              testID="migration-report-history-count"
              class="text-base font-bold font-mono text-violet-400"
            >
              {String(report()?.history.imported ?? 0)}
            </Text>
            <Text class="text-[10px] text-muted-foreground">
              {`${report()?.history.skipped ?? 0} skipped`}
            </Text>
          </View>
        </View>

        {/* Totals & Activated Env */}
        <View class="flex-row items-center justify-between gap-2 rounded border border-emerald-500/30 bg-emerald-500/10 px-3 py-2">
          <Text class="text-xs font-mono text-emerald-300">
            {`${report()?.totalRequestsImported ?? 0} requests · ${report()?.totalFoldersImported ?? 0} folders · ${report()?.totalVariablesImported ?? 0} variables`}
          </Text>
          <View
            testID="migration-report-active-env"
            class={
              report()?.activatedEnvName
                ? "rounded bg-emerald-500/20 border border-emerald-500/40 px-2 py-0.5"
                : "hidden"
            }
          >
            <Text class="text-[10px] font-medium text-emerald-300">
              {`Active Env: ${report()?.activatedEnvName ?? ""}`}
            </Text>
          </View>
        </View>

        {/* Paginated Per-Item Outcomes */}
        <View
          testID="migration-report-outcomes"
          class={reportOutcomes().length > 0 ? "flex-col gap-1" : "hidden"}
        >
          {OUTCOME_SLOTS.map((slotIdx) => {
            const outcome = () => reportPageOutcomes()[slotIdx] ?? null;
            return (
              <View
                class={
                  outcome()
                    ? "flex-row items-center justify-between gap-2 rounded border border-border bg-background/60 px-2.5 py-1.5"
                    : "hidden"
                }
              >
                <View class="flex-row items-center gap-2 flex-1">
                  <View class="rounded bg-muted px-1.5 py-0.5">
                    <Text class="text-[9px] font-mono font-semibold text-muted-foreground">
                      {outcome() ? outcomeKindTag(outcome()!.kind) : ""}
                    </Text>
                  </View>
                  <Text class="text-xs font-medium text-foreground line-clamp-1 flex-1">
                    {outcome()?.name ?? ""}
                  </Text>
                  <Text
                    class={
                      outcome()?.detail
                        ? "text-[10px] text-muted-foreground line-clamp-1"
                        : "hidden"
                    }
                  >
                    {outcome()?.detail ?? ""}
                  </Text>
                </View>
                <View
                  class={
                    outcome()
                      ? `rounded border px-1.5 py-0.5 ${outcomeActionBadgeClass(outcome()!.action)}`
                      : "hidden"
                  }
                >
                  <Text class="text-[10px] font-mono font-semibold uppercase">
                    {outcome()?.action ?? ""}
                  </Text>
                </View>
              </View>
            );
          })}

          {/* Outcomes Pagination */}
          <View
            class={
              reportTotalPages() > 1
                ? "flex-row items-center justify-between pt-1"
                : "hidden"
            }
          >
            <Text class="text-[11px] text-muted-foreground">
              {`Page ${reportPage() + 1} of ${reportTotalPages()} (${reportOutcomes().length} items)`}
            </Text>
            <View class="flex-row items-center gap-1.5">
              <AppButton
                testID="migration-report-prev-page"
                label="Prev"
                variant="secondary"
                size="xs"
                disabled={reportPage() <= 0}
                onPress={() => reportPage.update((p) => Math.max(0, p - 1))}
              />
              <AppButton
                testID="migration-report-next-page"
                label="Next"
                variant="secondary"
                size="xs"
                disabled={reportPage() >= reportTotalPages() - 1}
                onPress={() =>
                  reportPage.update((p) =>
                    Math.min(reportTotalPages() - 1, p + 1),
                  )
                }
              />
            </View>
          </View>
        </View>

        {/* Report Warnings */}
        <View
          testID="migration-report-warnings"
          class={
            reportWarnings().length > 0
              ? "flex-col gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-2"
              : "hidden"
          }
        >
          <Text class="text-[11px] font-semibold text-amber-400">
            {`${reportWarnings().length} warning${reportWarnings().length === 1 ? "" : "s"}`}
          </Text>
          {WARNING_SLOTS.map((slotIdx) => {
            const w = () => reportWarnings()[slotIdx] ?? null;
            return (
              <Text
                class={
                  w()
                    ? "text-[11px] text-amber-200 line-clamp-1"
                    : "hidden"
                }
              >
                {w() ? `• [${w()!.scope}] ${w()!.message}` : ""}
              </Text>
            );
          })}
        </View>

        {/* Step 4 Footer */}
        <View class="flex-row items-center justify-between gap-2 pt-1 border-t border-border">
          <AppButton
            testID="migration-again-btn"
            label={t("migration.migrateMore")}
            variant="ghost"
            onPress={() => {
              resetWizard();
              void runLocalDetection();
            }}
          />
          <AppButton
            testID="migration-done-btn"
            label={t("migration.done")}
            variant="primary"
            onPress={() => ws.closeMigrationWizard()}
          />
        </View>
      </Visible>
    </ModalDialog>
  );
}
