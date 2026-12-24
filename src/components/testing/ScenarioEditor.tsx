/**
 * Scenario editor: the step tree on a structured canvas or as an indented
 * list (one tree, one undo history, one settings panel), a request picker,
 * the selected step's settings and checks, and the run settings.
 *
 * A persistent `<Visible>` pane. On macOS 13.7.8 NSH aborts whenever it
 * needs a display frame, which deleting views or a list turning visible
 * asks for: the list view's rows are a recycled `<List>` that stays mounted,
 * the picker is a fixed set of slots, the canvas uses grow-only slot pools,
 * and panels toggle with `hidden`.
 */

import { Clipboard, computed, effect, keymap, List, signal, Text, untracked, View } from "nsh";
import { Menu } from "nsh/desktop";
import { Button, Checkbox, Input } from "nsh/base";
import { flattenRunOrder, findRequestLocationInCollection } from "../../engine/collectionTree";
import {
  BLOCK_KIND_OPTIONS,
  childSlots,
  cloneStepWithNewIds,
  countRequestSteps,
  createEditHistory,
  createRequestStep,
  createStepOfKind,
  defaultSlot,
  describeCondition,
  duplicateStep,
  findStep,
  indentStep,
  insertStep,
  moveStep,
  moveStepBy,
  outdentStep,
  removeStep,
  resolveStepRequest,
  setStepEnabled,
  slotLabel,
  stepLabel,
  unwrapGroup,
  updateStep,
  useTesting,
  validateSteps,
  wrapInBlock,
} from "../../testing";
import type {
  EditHistory,
  NewStepKind,
  RequestStep,
  ScenarioStep,
  StepPosition,
  StepResult,
} from "../../testing";
import { createStoreAdapter } from "../../storage/adapter";
import { useI18n } from "../../i18n";
import { useWorkspace } from "../../types/contracts";
import { AppButton, DropdownMenu, EmptyState, MethodBadge, Visible } from "../ui";
import { AssertionsEditor } from "../AssertionsEditor";
import { BlockConfig } from "../workflow/BlockConfig";
import type { CanvasView, StepRunStatus } from "../workflow/canvas/WorkflowCanvas";
import { WorkflowCanvas } from "../workflow/canvas/WorkflowCanvas";
import { RunSettingsForm } from "./RunSettingsForm";
import { StepConfigPanel } from "./StepConfigPanel";

/** Requests the picker shows at once. */
const PICKER_SLOTS = [0, 1, 2, 3, 4, 5] as const;
const UI_PREFS_KEY = "scenario-ui-prefs";
const CLIPBOARD_KIND = "rustman.scenarioSteps";

interface PickerRow {
  key: string;
  collectionId: string;
  requestId: string;
  label: string;
  method: string;
  url: string;
}

interface ScenarioUiPrefs {
  view: "canvas" | "list";
  zoom: number;
  panX: number;
  panY: number;
  collapsed: string[];
}

type ListRow =
  | { kind: "step"; key: string; step: ScenarioStep; depth: number; inheritedDisabled: boolean }
  | { kind: "slot"; key: string; depth: number; parentId: string; slot: string; empty: boolean };

const DEFAULT_PREFS: ScenarioUiPrefs = { view: "canvas", zoom: 1, panX: 0, panY: 0, collapsed: [] };

function aggregate(results: StepResult[]): Map<string, StepRunStatus> {
  const map = new Map<string, StepRunStatus>();
  for (const r of results) {
    const s = map.get(r.stepId) ?? { passed: 0, failed: 0, errors: 0, skipped: 0 };
    if (r.outcome === "passed") s.passed += 1;
    else if (r.outcome === "failed") s.failed += 1;
    else if (r.outcome === "error") s.errors += 1;
    else s.skipped += 1;
    map.set(r.stepId, s);
  }
  return map;
}

/** Adds each block's descendants' counts to the block. */
function rollUp(steps: ScenarioStep[], own: Map<string, StepRunStatus>): Map<string, StepRunStatus> {
  const out = new Map<string, StepRunStatus>();
  const visit = (step: ScenarioStep): StepRunStatus => {
    const total = { ...(own.get(step.id) ?? { passed: 0, failed: 0, errors: 0, skipped: 0 }) };
    for (const slot of childSlots(step)) {
      for (const child of slot.steps) {
        const c = visit(child);
        total.passed += c.passed;
        total.failed += c.failed;
        total.errors += c.errors;
        total.skipped += c.skipped;
      }
    }
    if (total.passed + total.failed + total.errors + total.skipped > 0) out.set(step.id, total);
    return total;
  };
  for (const step of steps) visit(step);
  return out;
}

export function ScenarioEditor() {
  const ws = useWorkspace();
  const testing = useTesting();
  const { t } = useI18n();
  const prefsStore = createStoreAdapter();

  const scenarioId = computed(() => {
    const view = ws.mainView();
    return view.kind === "scenario" ? view.scenarioId : null;
  });
  const scenario = computed(() => {
    const id = scenarioId();
    return id ? testing.scenario(id) : null;
  });
  const steps = computed(() => scenario()?.steps ?? []);

  const selectedId = signal<string | null>(null);
  const selectedSlot = signal<{ parentId: string; slot: string } | null>(null);
  const pendingInsert = signal<StepPosition | null>(null);
  const pickerQuery = signal("");
  const sideTab = signal<"step" | "checks" | "requests" | "settings">("step");

  // ---- UI preferences per scenario (view, zoom, pan, collapsed blocks) ----
  const prefsById = signal<Record<string, ScenarioUiPrefs>>({});
  let prefsTimer: number | undefined;
  void prefsStore
    .readJson<Record<string, ScenarioUiPrefs>>(UI_PREFS_KEY)
    .then((saved) => {
      if (saved && typeof saved === "object") prefsById.update((current) => ({ ...saved, ...current }));
    })
    .catch(() => undefined);
  const prefs = computed<ScenarioUiPrefs>(() => {
    const id = scenarioId();
    return (id && prefsById()[id]) || DEFAULT_PREFS;
  });
  function updatePrefs(patch: Partial<ScenarioUiPrefs>): void {
    const id = scenarioId();
    if (!id) return;
    prefsById.update((all) => ({ ...all, [id]: { ...(all[id] ?? DEFAULT_PREFS), ...patch } }));
    if (prefsTimer !== undefined) clearTimeout(prefsTimer);
    prefsTimer = setTimeout(() => {
      prefsTimer = undefined;
      void prefsStore.writeJson(UI_PREFS_KEY, prefsById()).catch(() => undefined);
    }, 500);
  }
  const collapsed = computed<ReadonlySet<string>>(() => new Set(prefs().collapsed));
  const canvasView = computed<CanvasView>(() => ({ zoom: prefs().zoom, panX: prefs().panX, panY: prefs().panY }));

  // ---- Undo / redo, one history per scenario ----
  const histories = new Map<string, EditHistory<ScenarioStep[]>>();
  const historyVersion = signal(0);
  const historyFor = (id: string) => {
    let h = histories.get(id);
    if (!h) {
      h = createEditHistory<ScenarioStep[]>({ limit: 100 });
      histories.set(id, h);
    }
    return h;
  };
  const canUndo = computed(() => {
    historyVersion();
    const id = scenarioId();
    return id ? historyFor(id).canUndo() : false;
  });
  const canRedo = computed(() => {
    historyVersion();
    const id = scenarioId();
    return id ? historyFor(id).canRedo() : false;
  });

  function edit(fn: (steps: ScenarioStep[]) => ScenarioStep[], coalesceKey?: string): void {
    const id = scenarioId();
    const current = scenario();
    if (!id || !current) return;
    const next = fn(current.steps);
    if (next === current.steps) return;
    historyFor(id).record(current.steps, coalesceKey);
    historyVersion.update((v) => v + 1);
    testing.updateScenario(id, (s) => ({ ...s, steps: next }));
  }
  function undo(): void {
    const id = scenarioId();
    const current = scenario();
    if (!id || !current) return;
    const previous = historyFor(id).undo(current.steps);
    if (!previous) return;
    historyVersion.update((v) => v + 1);
    testing.updateScenario(id, (s) => ({ ...s, steps: previous }));
  }
  function redo(): void {
    const id = scenarioId();
    const current = scenario();
    if (!id || !current) return;
    const next = historyFor(id).redo(current.steps);
    if (!next) return;
    historyVersion.update((v) => v + 1);
    testing.updateScenario(id, (s) => ({ ...s, steps: next }));
  }

  // A new scenario starts with nothing selected; an empty one with the request picker.
  effect(() => {
    const id = scenarioId();
    selectedId.set(null);
    selectedSlot.set(null);
    pendingInsert.set(null);
    // Only a change of scenario resets the editor, not its edits.
    const empty = id ? untracked(() => (testing.scenario(id)?.steps.length ?? 0) === 0) : false;
    sideTab.set(empty ? "requests" : "step");
  });

  const selected = computed<ScenarioStep | null>(() => {
    const id = selectedId();
    return id ? (findStep(steps(), id)?.step ?? null) : null;
  });
  const selectedRequest = computed(() => {
    const step = selected();
    return step && step.kind === "request" ? step : null;
  });
  const problems = computed(() =>
    validateSteps(steps(), ws.collections(), { scenarioId: scenarioId() ?? undefined, scenarios: testing.scenarios() }),
  );
  const running = computed(() => {
    testing.liveRuns();
    const id = scenarioId();
    return id ? testing.activeRunFor(`scenario:${id}`) : null;
  });

  const label = (step: ScenarioStep) => stepLabel(step, ws.collections(), testing.scenarios());
  const summary = (step: ScenarioStep): string => {
    switch (step.kind) {
      case "if":
        return describeCondition(step.condition);
      case "loop":
        return step.mode === "count"
          ? `${step.count || "?"} times`
          : step.mode === "while"
            ? `while ${describeCondition(step.condition)}`
            : step.source?.kind === "data"
              ? "each data row"
              : `each of ${step.source?.value || "?"}`;
      case "parallel":
        return `${step.branches.length} branches · ${step.maxConcurrency} at once`;
      case "delay":
        return `${step.ms || "0"} ms`;
      case "script":
        return step.code.trim().split("\n")[0] || "(empty)";
      case "setVariable":
        return step.assignments.map((a) => `${a.key || "?"} = ${a.value}`).join(", ") || "(none)";
      case "subScenario":
        return testing.scenarios().find((s) => s.id === step.scenarioId)?.name ?? "(no scenario)";
      default:
        return "";
    }
  };
  const requestInfo = (step: RequestStep) => resolveStepRequest(step, ws.collections());

  // ---- Run status on the canvas: the live run, else the newest report ----
  const reportSteps = signal<{ runId: string; results: StepResult[] } | null>(null);
  const statusSource = computed(() => {
    const id = scenarioId();
    if (!id) return null;
    const live = testing
      .liveRuns()
      .filter((r) => r.sourceKey === `scenario:${id}`)
      .sort((a, b) => b.report.startedAt - a.report.startedAt)[0];
    if (live) return { kind: "live" as const, runId: live.runId };
    const recent = testing.recentReports().find((r) => r.sourceKind === "scenario" && r.sourceId === id);
    return recent ? { kind: "stored" as const, runId: recent.id } : null;
  });
  effect(() => {
    const src = statusSource();
    if (!src || src.kind !== "stored") return;
    if (reportSteps()?.runId === src.runId) return;
    void testing.loadSteps(src.runId, { limit: 2000 }).then((results) => {
      if (statusSource()?.runId === src.runId) reportSteps.set({ runId: src.runId, results });
    });
  });
  const statusMap = computed(() => {
    const src = statusSource();
    if (!src) return new Map<string, StepRunStatus>();
    const results =
      src.kind === "live"
        ? (testing.liveRun(src.runId)?.results ?? [])
        : reportSteps()?.runId === src.runId
          ? reportSteps()!.results
          : [];
    return rollUp(steps(), aggregate(results));
  });
  const runningStepId = computed(() => {
    const src = statusSource();
    if (!src || src.kind !== "live") return null;
    const live = testing.liveRun(src.runId);
    return live?.report.status === "running" ? (live.current?.stepId ?? null) : null;
  });

  // ---- The request picker ----
  const allPickerRows = computed<PickerRow[]>(() => {
    const q = pickerQuery().trim().toLowerCase();
    const out: PickerRow[] = [];
    for (const col of ws.collections()) {
      for (const entry of flattenRunOrder(col)) {
        const text = [col.name, ...entry.folderPath.map((f) => f.name), entry.item.name].join(" / ");
        if (q && !text.toLowerCase().includes(q) && !entry.item.draft.url.toLowerCase().includes(q)) continue;
        out.push({
          key: `${col.id}:${entry.item.id}`,
          collectionId: col.id,
          requestId: entry.item.id,
          label: text,
          method: entry.item.draft.method,
          url: entry.item.draft.url,
        });
      }
    }
    return out;
  });
  const pickerMatches = computed(() => allPickerRows().length);
  const pickerRows = computed(() => allPickerRows().slice(0, PICKER_SLOTS.length));

  /** Where new steps go: the + chosen on the canvas, the chosen slot, into the selected block, after the selected step, or at the end. */
  function insertPosition(): StepPosition {
    const pending = pendingInsert();
    if (pending) return pending;
    const slot = selectedSlot();
    if (slot) {
      const parent = findStep(steps(), slot.parentId)?.step;
      const list = parent ? childSlots(parent).find((s) => s.slot === slot.slot)?.steps : undefined;
      return { parentId: slot.parentId, slot: slot.slot, index: list?.length ?? 0 };
    }
    const id = selectedId();
    const loc = id ? findStep(steps(), id) : null;
    if (!loc) return { parentId: null, index: steps().length };
    const target = defaultSlot(loc.step);
    if (target && childSlots(loc.step).find((s) => s.slot === target)?.steps.length === 0) {
      return { parentId: loc.step.id, slot: target, index: 0 };
    }
    return { parentId: loc.parentId, slot: loc.slot, index: loc.index + 1 };
  }

  function addStep(step: ScenarioStep, position = insertPosition()): void {
    edit((list) => insertStep(list, step, position));
    pendingInsert.set(null);
    selectedSlot.set(null);
    selectedId.set(step.id);
  }

  function addRequest(row: PickerRow): void {
    addStep(createRequestStep({ collectionId: row.collectionId, requestId: row.requestId }));
    ws.showToast(`Added "${row.label}"`, "success");
    sideTab.set("step");
  }

  function addBlock(kind: NewStepKind, position?: StepPosition): void {
    const step = createStepOfKind(kind);
    addStep(step, position ?? insertPosition());
    sideTab.set("step");
  }

  function toggleCollapsed(id: string): void {
    const next = new Set(prefs().collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    updatePrefs({ collapsed: Array.from(next) });
  }

  function deleteSelected(): void {
    const id = selectedId();
    if (!id) return;
    edit((list) => removeStep(list, id));
    selectedId.set(null);
  }

  function duplicateSelected(): void {
    const id = selectedId();
    if (!id) return;
    let newId: string | null = null;
    edit((list) => {
      const out = duplicateStep(list, id);
      newId = out.newId;
      return out.steps;
    });
    if (newId) selectedId.set(newId);
  }

  async function copySelected(): Promise<void> {
    const step = selected();
    if (!step) return;
    await Clipboard.writeText(JSON.stringify({ kind: CLIPBOARD_KIND, steps: [step] }));
    ws.showToast(`Copied "${label(step)}"`, "info");
  }

  async function paste(): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await Clipboard.readText());
    } catch {
      return;
    }
    const payload = parsed as { kind?: string; steps?: ScenarioStep[] };
    if (payload?.kind !== CLIPBOARD_KIND || !Array.isArray(payload.steps)) return;
    let position = insertPosition();
    for (const step of payload.steps) {
      const copy = cloneStepWithNewIds(step);
      addStep(copy, position);
      position = { ...position, index: position.index + 1 };
    }
  }

  function selectSibling(delta: -1 | 1): void {
    const flat = listRows().filter((r): r is Extract<ListRow, { kind: "step" }> => r.kind === "step");
    if (flat.length === 0) return;
    const idx = flat.findIndex((r) => r.step.id === selectedId());
    const next = flat[Math.max(0, Math.min(flat.length - 1, idx < 0 ? 0 : idx + delta))];
    selectedId.set(next.step.id);
    selectedSlot.set(null);
  }

  function openReferencedRequest(step: ScenarioStep): void {
    if (step.kind !== "request" || !step.ref) return;
    const col = ws.collections().find((c) => c.id === step.ref!.collectionId);
    const loc = col ? findRequestLocationInCollection(col, step.ref.requestId) : null;
    if (col && loc) ws.openCollectionRequest(col.id, loc.folderId, loc.item);
  }

  function showStepMenu(stepId: string, at: { x: number; y: number }): void {
    const step = findStep(steps(), stepId)?.step;
    if (!step) return;
    selectedId.set(stepId);
    const isBlock = childSlots(step).length > 0;
    void Menu.popup(
      [
        { label: step.enabled ? t("common.disable") : t("common.enable"), onSelect: () => edit((l) => setStepEnabled(l, stepId, !step.enabled)) },
        { label: t("common.duplicate"), onSelect: () => duplicateSelected() },
        { label: t("common.copy"), onSelect: () => void copySelected() },
        { type: "separator" },
        { label: t("scenario.wrapInGroup"), onSelect: () => edit((l) => wrapInBlock(l, stepId, "group").steps) },
        { label: t("scenario.wrapInIfElse"), onSelect: () => edit((l) => wrapInBlock(l, stepId, "if").steps) },
        { label: t("scenario.wrapInLoop"), onSelect: () => edit((l) => wrapInBlock(l, stepId, "loop").steps) },
        isBlock && { label: t("scenario.ungroup"), onSelect: () => edit((l) => unwrapGroup(l, stepId)) },
        step.kind === "request" && { label: t("scenario.openRequestInTab"), onSelect: () => openReferencedRequest(step) },
        { type: "separator" },
        { label: t("common.delete"), onSelect: () => deleteSelected() },
      ],
      at,
    );
  }

  // ---- Keyboard shortcuts while the editor shows (not while typing) ----
  effect(() => {
    if (!scenarioId()) return;
    return keymap.bind(
      {
        "mod+z": () => undo(),
        "mod+shift+z": () => redo(),
        backspace: () => deleteSelected(),
        delete: () => deleteSelected(),
        "mod+d": () => duplicateSelected(),
        "mod+c": () => void copySelected(),
        "mod+v": () => void paste(),
        up: () => selectSibling(-1),
        down: () => selectSibling(1),
        escape: () => {
          pendingInsert.set(null);
          selectedSlot.set(null);
        },
      },
      { when: "notEditing" },
    );
  });

  // ---- The list view's rows: steps, and slot headers for blocks ----
  const listRows = computed<ListRow[]>(() => {
    const out: ListRow[] = [];
    const walk = (list: ScenarioStep[], depth: number, inheritedDisabled: boolean) => {
      for (const step of list) {
        out.push({ kind: "step", key: step.id, step, depth, inheritedDisabled });
        if (collapsed().has(step.id)) continue;
        const slots = childSlots(step);
        const showHeaders = slots.length > 1 || step.kind === "loop";
        for (const slot of slots) {
          if (showHeaders || slot.steps.length === 0) {
            out.push({
              kind: "slot",
              key: `${step.id}:${slot.slot}`,
              depth: depth + 1,
              parentId: step.id,
              slot: slot.slot,
              empty: slot.steps.length === 0,
            });
          }
          walk(slot.steps, depth + (showHeaders ? 2 : 1), inheritedDisabled || !step.enabled);
        }
      }
    };
    walk(steps(), 0, false);
    return out;
  });

  function rename(name: string): void {
    const id = scenarioId();
    if (id) testing.updateScenario(id, (s) => ({ ...s, name }));
  }

  function confirmDelete(): void {
    const s = scenario();
    if (!s) return;
    ws.openPromptModal({
      title: "Delete Scenario",
      label: `Type the scenario's name to delete "${s.name}"`,
      initialValue: "",
      placeholder: s.name,
      submitLabel: "Delete",
      onSubmit: (value) => {
        if (value.trim() !== s.name.trim()) {
          ws.showToast("The name did not match; nothing was deleted.", "info");
          return;
        }
        testing.deleteScenario(s.id);
        ws.showToast(`Deleted scenario "${s.name}"`, "info");
      },
    });
  }

  const isCanvas = computed(() => prefs().view === "canvas");

  return (
    <View testID="scenario-editor" class="flex-col flex-1 gap-3 p-4 bg-background">
      <View class={scenario() ? "flex-col flex-1 gap-3" : "hidden"}>
        {/* Header */}
        <View class="flex-row items-center gap-2">
          <Input
            testID="scenario-name-input"
            autoCorrect={false}
            value={scenario()?.name ?? ""}
            onChange={({ value }) => rename(value)}
            class="flex-1 rounded border border-input bg-card px-2 py-1.5 text-sm font-semibold text-foreground"
          />
          <Text class="text-[11px] text-muted-foreground">
            {t("testing.countRequests", { count: countRequestSteps(steps()) })}
          </Text>
          <AppButton testID="scenario-undo-btn" label={t("scenario.undo")} variant="ghost" size="sm" disabled={!canUndo()} onPress={undo} />
          <AppButton testID="scenario-redo-btn" label={t("scenario.redo")} variant="ghost" size="sm" disabled={!canRedo()} onPress={redo} />
          <View class="flex-row rounded border border-border">
            <AppButton testID="scenario-view-canvas" label={t("scenario.viewCanvas")} size="sm" variant={isCanvas() ? "primary" : "ghost"} onPress={() => updatePrefs({ view: "canvas" })} />
            <AppButton testID="scenario-view-list" label={t("scenario.viewList")} size="sm" variant={isCanvas() ? "ghost" : "primary"} onPress={() => updatePrefs({ view: "list" })} />
          </View>
          <AppButton
            testID="scenario-duplicate-btn"
            label={t("common.duplicate")}
            variant="ghost"
            size="sm"
            onPress={() => {
              const id = scenarioId();
              const copy = id ? testing.duplicateScenario(id) : null;
              if (copy) testing.openScenario(copy.id);
            }}
          />
          <AppButton testID="scenario-delete-btn" label={t("common.delete")} variant="danger" size="sm" onPress={confirmDelete} />
          <AppButton
            testID="scenario-view-run-btn"
            label={t("scenario.viewRun")}
            variant="ghost"
            size="sm"
            class={running() ? "" : "hidden"}
            onPress={() => {
              const id = running();
              if (id) testing.openReport(id);
            }}
          />
          <AppButton
            testID="scenario-run-btn"
            label={t("scenario.runScenario")}
            variant="primary"
            size="sm"
            disabled={countRequestSteps(steps()) === 0 || Boolean(running()) || problems().some((p) => p.includes("in a circle"))}
            onPress={() => {
              const id = scenarioId();
              if (id) testing.runScenario(id);
            }}
          />
        </View>

        <View class={problems().length > 0 ? "flex-col rounded-(--radius) border border-amber-500/40 bg-amber-500/10 px-3 py-1.5" : "hidden"}>
          <Text testID="scenario-problems" class="text-[11px] text-amber-300">
            {problems().slice(0, 3).join(" ")}
          </Text>
        </View>

        <View class="flex-row flex-1 gap-4">
          {/* Steps */}
          <View class="flex-col flex-1 gap-2">
            <View class="flex-row flex-wrap items-center gap-1">
              <DropdownMenu
                options={BLOCK_KIND_OPTIONS}
                value=""
                placeholder={t("scenario.addBlock")}
                onChange={(v) => addBlock(v as NewStepKind)}
                triggerTestID="scenario-add-block"
                optionTestIDPrefix="scenario-add-block-opt"
              />
              <View class="w-px h-4 bg-border mx-1" />
              <AppButton testID="step-up-btn" label="↑" variant="ghost" size="xs" disabled={!selected()}
                onPress={() => { const id = selectedId(); if (id) edit((s) => moveStepBy(s, id, -1)); }} />
              <AppButton testID="step-down-btn" label="↓" variant="ghost" size="xs" disabled={!selected()}
                onPress={() => { const id = selectedId(); if (id) edit((s) => moveStepBy(s, id, 1)); }} />
              <AppButton testID="step-indent-btn" label={t("scenario.intoBlock")} variant="ghost" size="xs" disabled={!selected()}
                onPress={() => { const id = selectedId(); if (id) edit((s) => indentStep(s, id)); }} />
              <AppButton testID="step-outdent-btn" label={t("scenario.outOfBlock")} variant="ghost" size="xs" disabled={!selected()}
                onPress={() => { const id = selectedId(); if (id) edit((s) => outdentStep(s, id)); }} />
              <AppButton testID="step-duplicate-btn" label={t("common.duplicate")} variant="ghost" size="xs" disabled={!selected()} onPress={duplicateSelected} />
              <AppButton testID="step-ungroup-btn" label={t("scenario.ungroup")} variant="ghost" size="xs"
                class={selected() && childSlots(selected()!).length > 0 ? "" : "hidden"}
                onPress={() => { const id = selectedId(); if (id) { edit((s) => unwrapGroup(s, id)); selectedId.set(null); } }} />
              <AppButton testID="step-delete-btn" label={t("common.delete")} variant="danger" size="xs" disabled={!selected()} onPress={deleteSelected} />
            </View>

            {/* Canvas view */}
            <View class={isCanvas() ? "flex-col flex-1 min-h-[260px]" : "hidden"}>
              <WorkflowCanvas
                steps={steps()}
                collapsed={collapsed()}
                selectedId={selectedId()}
                label={label}
                summary={summary}
                requestInfo={requestInfo}
                status={(id) => statusMap().get(id) ?? null}
                runningStepId={runningStepId()}
                view={canvasView()}
                onViewChange={(v) => updatePrefs({ zoom: v.zoom, panX: v.panX, panY: v.panY })}
                onSelect={(id) => {
                  selectedId.set(id);
                  selectedSlot.set(null);
                }}
                onToggleCollapse={toggleCollapsed}
                onInsert={(position, kind) => {
                  if (kind === "request") {
                    pendingInsert.set(position);
                    sideTab.set("requests");
                    return;
                  }
                  addBlock(kind, position);
                }}
                onAddBranch={(parallelId) =>
                  edit((list) =>
                    updateStep(list, parallelId, (s) => (s.kind === "parallel" ? { ...s, branches: [...s.branches, []] } : s)),
                  )
                }
                onMove={(id, position) => edit((list) => moveStep(list, id, position))}
                onContextMenu={showStepMenu}
              />
            </View>

            {/* List view */}
            <View class={isCanvas() ? "hidden" : "flex-col gap-1"}>
              <View class={listRows().length === 0 ? "h-[480px]" : "hidden"}>
                <EmptyState title="No steps yet" subtitle="Add requests with + Request on the right, or a block above." />
              </View>
              <List
                testID="scenario-step-list"
                bounces={false}
                each={listRows()}
                keyExtractor={(r) => r.key}
                estimatedItemSize={36}
                class={listRows().length > 0 ? "" : "hidden"}
                style={{ height: 480 }}
                contentClass="gap-0.5"
              >
                {(row, index) => {
                  const stepRow = () => {
                    const r = row();
                    return r.kind === "step" ? r : null;
                  };
                  const slotRow = () => {
                    const r = row();
                    return r.kind === "slot" ? r : null;
                  };
                  const step = () => stepRow()?.step ?? null;
                  const info = () => {
                    const s = step();
                    return s && s.kind === "request" ? resolveStepRequest(s, ws.collections()) : null;
                  };
                  const isSelected = () =>
                    (stepRow() && selectedId() === stepRow()!.step.id) ||
                    (slotRow() &&
                      selectedSlot()?.parentId === slotRow()!.parentId &&
                      selectedSlot()?.slot === slotRow()!.slot);
                  return (
                    <View
                      class={
                        isSelected()
                          ? "flex-row items-center gap-2 rounded px-1.5 py-1 bg-accent"
                          : "flex-row items-center gap-2 rounded px-1.5 py-1 hover:bg-accent/50"
                      }
                    >
                      <View style={{ width: row().depth * 16 }} />
                      {/* Slot header */}
                      <Button
                        testID={slotRow() ? `scenario-slot-${index()}` : undefined}
                        onPress={() => {
                          const s = slotRow();
                          if (!s) return;
                          selectedSlot.set({ parentId: s.parentId, slot: s.slot });
                          selectedId.set(null);
                        }}
                        class={slotRow() ? "flex-row flex-1 items-center gap-2" : "hidden"}
                      >
                        <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
                          {slotRow() ? slotLabel(slotRow()!.slot) : ""}
                        </Text>
                        <Text class={slotRow()?.empty ? "text-[10px] text-muted-foreground" : "hidden"}>
                          (empty · select to add here)
                        </Text>
                      </Button>
                      {/* Step */}
                      <Checkbox
                        testID={stepRow() ? `scenario-step-enabled-${index()}` : undefined}
                        checked={step()?.enabled ?? false}
                        onChange={({ checked }) => {
                          const s = step();
                          if (s) edit((list) => setStepEnabled(list, s.id, checked));
                        }}
                        accessibilityLabel="Enable step"
                        class={stepRow() ? "" : "hidden"}
                        indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
                        indicator={
                          <Text class={step()?.enabled ? "text-[10px] font-bold text-primary-foreground" : "text-[10px] opacity-0"}>✓</Text>
                        }
                      />
                      <Button
                        testID={stepRow() ? `scenario-step-toggle-${index()}` : undefined}
                        accessibilityLabel="Collapse or expand"
                        onPress={() => {
                          const s = step();
                          if (s) toggleCollapsed(s.id);
                        }}
                        class={step() && childSlots(step()!).length > 0 ? "w-4 items-center" : "hidden"}
                      >
                        <Text class="text-[10px] text-muted-foreground">{step() && collapsed().has(step()!.id) ? "▸" : "▾"}</Text>
                      </Button>
                      <Button
                        testID={stepRow() ? `scenario-step-${index()}` : undefined}
                        selected={Boolean(isSelected())}
                        onPress={() => {
                          const s = step();
                          if (!s) return;
                          selectedId.set(s.id);
                          selectedSlot.set(null);
                        }}
                        onContextMenu={(e) => {
                          const s = step();
                          if (s) showStepMenu(s.id, e.pagePosition);
                        }}
                        class={stepRow() ? "flex-row flex-1 items-center gap-2" : "hidden"}
                      >
                        <View class={step() && step()!.kind !== "request" ? "rounded bg-muted px-1.5 py-0.5" : "hidden"}>
                          <Text class="text-[9px] font-semibold uppercase text-muted-foreground">
                            {step() && step()!.kind !== "request" ? (BLOCK_KIND_OPTIONS.find((o) => o.value === step()!.kind)?.label ?? "") : ""}
                          </Text>
                        </View>
                        <View class={step()?.kind === "request" ? "" : "hidden"}>
                          <MethodBadge method={info()?.method ?? "GET"} />
                        </View>
                        <View class="flex-col flex-1">
                          <Text
                            class={
                              !step()?.enabled || stepRow()?.inheritedDisabled
                                ? "text-xs text-muted-foreground line-through"
                                : info()?.missing
                                  ? "text-xs text-rose-400"
                                  : "text-xs text-foreground"
                            }
                            style={{ numberOfLines: 1 }}
                          >
                            {step() ? label(step()!) : ""}
                          </Text>
                          <Text class="text-[10px] font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
                            {step()
                              ? step()!.kind === "request"
                                ? info()?.missing
                                  ? "Deleted request"
                                  : `${info()?.url ?? ""}${(step() as RequestStep).mode === "copy" ? " · copy" : ""}`
                                : summary(step()!)
                              : ""}
                          </Text>
                        </View>
                        <Text class="text-[10px] font-mono text-muted-foreground">
                          {(() => {
                            const s = step();
                            if (!s) return "";
                            const st = statusMap().get(s.id);
                            if (st) return st.failed + st.errors > 0 ? `✗ ${st.failed + st.errors}` : `✓ ${st.passed}`;
                            if (s.kind !== "request") return "";
                            const checks = (s.assertions?.length ?? 0) + (s.extractors?.length ?? 0);
                            const parts: string[] = [];
                            if (checks > 0) parts.push(`${checks} checks`);
                            if (s.retry?.count) parts.push(`retry ×${s.retry.count}`);
                            if (s.caseVariables?.length) parts.push(`${s.caseVariables.length} vars`);
                            return parts.join(" · ");
                          })()}
                        </Text>
                      </Button>
                    </View>
                  );
                }}
              </List>
            </View>

          </View>

          {/* Step / checks / settings */}
          <View class="flex-col w-[500px] gap-2 rounded-(--radius) border border-border bg-card/40 p-3">
            <View class="flex-row gap-1">
              <AppButton testID="scenario-side-step" label={t("scenario.sideStep")} size="xs"
                variant={sideTab() === "step" ? "primary" : "ghost"} onPress={() => sideTab.set("step")} />
              <AppButton testID="scenario-side-checks" label={t("scenario.sideChecks")} size="xs"
                variant={sideTab() === "checks" ? "primary" : "ghost"} onPress={() => sideTab.set("checks")} />
              <AppButton testID="scenario-side-requests" label={t("scenario.sideAddRequest")} size="xs"
                variant={sideTab() === "requests" ? "primary" : "ghost"} onPress={() => sideTab.set("requests")} />
              <AppButton testID="scenario-side-settings" label={t("scenario.sideRunSettings")} size="xs"
                variant={sideTab() === "settings" ? "primary" : "ghost"} onPress={() => sideTab.set("settings")} />
            </View>
            <Visible when={sideTab() === "step"} class="flex-col flex-1 gap-2">
              <StepConfigPanel
                step={selected() && (selected()!.kind === "request" || selected()!.kind === "group") ? selected() : null}
                hideEmpty={Boolean(selected())}
                onChange={(fn) => {
                  const id = selectedId();
                  if (id) edit((list) => updateStep(list, id, fn), `step:${id}`);
                }}
              />
              <BlockConfig
                step={selected()}
                scenarioId={scenarioId()}
                onChange={(fn, key) => {
                  const id = selectedId();
                  if (id) edit((list) => updateStep(list, id, fn), key ? `${id}:${key}` : undefined);
                }}
              />
            </Visible>
            <Visible when={sideTab() === "requests"} class="flex-col flex-1 gap-2">
              {/* Request picker */}
              <View testID="scenario-request-picker" class="flex-col gap-1.5">
                <View class="flex-row items-center gap-2">
                  <Text class="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Add requests</Text>
                  <Text testID="scenario-picker-target" class="flex-1 text-[10px] text-muted-foreground">
                    {pendingInsert()
                      ? "Adds at the + you chose on the canvas."
                      : selectedSlot()
                        ? `Adds to ${slotLabel(selectedSlot()!.slot)}.`
                        : selected()
                          ? "Adds after the selected step."
                          : "Adds at the end."}
                  </Text>
                  <AppButton
                    testID="scenario-picker-cancel"
                    label="Cancel"
                    variant="ghost"
                    size="xs"
                    class={pendingInsert() ? "" : "hidden"}
                    onPress={() => pendingInsert.set(null)}
                  />
                </View>
                <Input
                  testID="scenario-picker-search"
                  value={pickerQuery()}
                  placeholder="Filter requests…"
                  autoCapitalize="none"
                  autoCorrect={false}
                  onChange={({ value }) => pickerQuery.set(value)}
                  class="rounded border border-input bg-card px-2 py-1 text-xs text-foreground"
                />
                <View testID="scenario-picker-list" class="flex-col gap-0.5">
                  {PICKER_SLOTS.map((slot) => (
                    <Button
                      testID={`scenario-picker-row-${slot}`}
                      onPress={() => {
                        const row = pickerRows()[slot];
                        if (row) addRequest(row);
                      }}
                      class={
                        pickerRows()[slot]
                          ? "flex-row items-center gap-2 rounded px-1.5 py-1 hover:bg-accent/50"
                          : "hidden"
                      }
                    >
                      <MethodBadge method={pickerRows()[slot]?.method ?? "GET"} />
                      <View class="flex-col flex-1">
                        <Text class="text-xs text-foreground" style={{ numberOfLines: 1 }}>
                          {pickerRows()[slot]?.label ?? ""}
                        </Text>
                        <Text class="text-[10px] font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
                          {pickerRows()[slot]?.url ?? ""}
                        </Text>
                      </View>
                      <Text class="text-[11px] text-primary">+ Add</Text>
                    </Button>
                  ))}
                  <Text testID="scenario-picker-more" class={pickerMatches() > PICKER_SLOTS.length ? "px-1.5 text-[10px] text-muted-foreground" : "hidden"}>
                    {`${pickerMatches() - PICKER_SLOTS.length} more match; type to narrow the list.`}
                  </Text>
                  <Text class={pickerMatches() === 0 ? "px-1.5 text-[11px] text-muted-foreground" : "hidden"}>
                    No HTTP requests match.
                  </Text>
                </View>
              </View>
            </Visible>
            <Visible when={sideTab() === "checks"} class="flex-col flex-1 gap-1">
              <Text class={selectedRequest() ? "hidden" : "text-[11px] text-muted-foreground"}>
                Select a request step to give it assertions and extractors.
              </Text>
              <View class={selectedRequest() ? "flex-col gap-1" : "hidden"}>
                <Text class="text-[11px] text-muted-foreground">
                  Run after the request's own assertions and extractors.
                </Text>
                <View class="flex-col h-[440px]">
                  <AssertionsEditor
                    assertions={selectedRequest()?.assertions ?? []}
                    extractors={selectedRequest()?.extractors ?? []}
                    onAssertionsChange={(rules) => {
                      const id = selectedId();
                      if (id) edit((list) => updateStep(list, id, (s) => (s.kind === "request" ? { ...s, assertions: rules } : s)), `checks:${id}`);
                    }}
                    onExtractorsChange={(rules) => {
                      const id = selectedId();
                      if (id) edit((list) => updateStep(list, id, (s) => (s.kind === "request" ? { ...s, extractors: rules } : s)), `extract:${id}`);
                    }}
                    testIDPrefix="step-checks"
                  />
                </View>
              </View>
            </Visible>
            <Visible when={sideTab() === "settings"} class="flex-col flex-1 gap-2">
              <RunSettingsForm
                testIDPrefix="scenario"
                settings={scenario()?.settings ?? testing.runnerConfig({ collectionId: "", folderId: null }).settings}
                onChange={(patch) => {
                  const id = scenarioId();
                  if (id) testing.updateScenario(id, (s) => ({ ...s, settings: { ...s.settings, ...patch } }));
                }}
              />
              <Text class="text-[11px] font-medium text-muted-foreground">Description</Text>
              <Input
                testID="scenario-description"
                autoCorrect={false}
                value={scenario()?.description ?? ""}
                placeholder="What this scenario checks"
                multiline
                onChange={({ value }) => {
                  const id = scenarioId();
                  if (id) testing.updateScenario(id, (s) => ({ ...s, description: value }));
                }}
                class="h-[60px] rounded border border-input bg-card px-2 py-1 text-xs text-foreground"
              />
            </Visible>
          </View>
        </View>
      </View>

      <View class={scenario() ? "hidden" : "flex-1"}>
        <EmptyState title="Scenario not found" subtitle="It may have been deleted." />
      </View>
    </View>
  );
}
