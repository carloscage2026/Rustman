/**
 * Scenario editor (list view): the step tree as indented rows, a request
 * picker, the selected step's settings and checks, and the run settings.
 *
 * A persistent `<Visible>` pane; the step list is a recycled `<List>` with a
 * fixed height, the picker a fixed set of slots, and panels toggle with
 * `hidden` classes (macOS 13.7.8 rules).
 */

import { computed, effect, List, signal, Text, View } from "nsh";
import { Button, Checkbox, Input } from "nsh/base";
import { flattenRunOrder } from "../../engine/collectionTree";
import {
  countRequestSteps,
  createGroupStep,
  createRequestStep,
  duplicateStep,
  findStep,
  flattenSteps,
  indentStep,
  insertStep,
  moveStepBy,
  outdentStep,
  removeStep,
  resolveStepRequest,
  setStepEnabled,
  unwrapGroup,
  updateStep,
  useTesting,
  validateSteps,
} from "../../testing";
import type { ScenarioStep, StepPosition } from "../../testing";
import { useWorkspace } from "../../types/contracts";
import { AppButton, EmptyState, MethodBadge, Visible } from "../ui";
import { AssertionsEditor } from "../AssertionsEditor";
import { RunSettingsForm } from "./RunSettingsForm";
import { StepConfigPanel } from "./StepConfigPanel";

/** Requests the picker shows at once. */
const PICKER_SLOTS = [0, 1, 2, 3, 4, 5] as const;

interface PickerRow {
  key: string;
  collectionId: string;
  requestId: string;
  label: string;
  method: string;
  url: string;
}

export function ScenarioEditor() {
  const ws = useWorkspace();
  const testing = useTesting();

  const scenarioId = computed(() => {
    const view = ws.mainView();
    return view.kind === "scenario" ? view.scenarioId : null;
  });
  const scenario = computed(() => {
    const id = scenarioId();
    return id ? testing.scenario(id) : null;
  });

  const selectedId = signal<string | null>(null);
  const collapsed = signal<ReadonlySet<string>>(new Set());
  const pickerQuery = signal("");
  const sideTab = signal<"step" | "checks" | "settings">("step");

  // A new scenario starts with nothing selected.
  effect(() => {
    scenarioId();
    selectedId.set(null);
    collapsed.set(new Set());
  });

  const rows = computed(() => flattenSteps(scenario()?.steps ?? [], collapsed()));
  const selected = computed<ScenarioStep | null>(() => {
    const id = selectedId();
    const steps = scenario()?.steps;
    return id && steps ? (findStep(steps, id)?.step ?? null) : null;
  });
  const selectedRequest = computed(() => {
    const step = selected();
    return step && step.kind === "request" ? step : null;
  });
  const problems = computed(() => validateSteps(scenario()?.steps ?? [], ws.collections()));
  const running = computed(() => {
    testing.liveRuns();
    const id = scenarioId();
    return id ? testing.activeRunFor(`scenario:${id}`) : null;
  });

  const allPickerRows = computed<PickerRow[]>(() => {
    const q = pickerQuery().trim().toLowerCase();
    const out: PickerRow[] = [];
    for (const col of ws.collections()) {
      for (const entry of flattenRunOrder(col)) {
        const label = [col.name, ...entry.folderPath.map((f) => f.name), entry.item.name].join(" / ");
        if (q && !label.toLowerCase().includes(q) && !entry.item.draft.url.toLowerCase().includes(q)) continue;
        out.push({
          key: `${col.id}:${entry.item.id}`,
          collectionId: col.id,
          requestId: entry.item.id,
          label,
          method: entry.item.draft.method,
          url: entry.item.draft.url,
        });
      }
    }
    return out;
  });
  const pickerMatches = computed(() => allPickerRows().length);
  const pickerRows = computed(() => allPickerRows().slice(0, PICKER_SLOTS.length));

  function edit(fn: (steps: ScenarioStep[]) => ScenarioStep[]): void {
    const id = scenarioId();
    if (id) testing.updateScenario(id, (s) => ({ ...s, steps: fn(s.steps) }));
  }

  /** Where new steps go: into the selected group, after the selected step, or at the end. */
  function insertPosition(): StepPosition {
    const steps = scenario()?.steps ?? [];
    const id = selectedId();
    const loc = id ? findStep(steps, id) : null;
    if (!loc) return { parentId: null, index: steps.length };
    if (loc.step.kind === "group") {
      return { parentId: loc.step.id, slot: "children", index: loc.step.children.length };
    }
    return { parentId: loc.parentId, slot: loc.slot, index: loc.index + 1 };
  }

  function addStep(step: ScenarioStep): void {
    const position = insertPosition();
    edit((steps) => insertStep(steps, step, position));
    selectedId.set(step.id);
  }

  function addRequest(row: PickerRow): void {
    addStep(createRequestStep({ collectionId: row.collectionId, requestId: row.requestId }));
    ws.showToast(`Added "${row.label}"`, "success");
  }

  function toggleCollapsed(id: string): void {
    collapsed.update((set) => {
      const next = new Set(set);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function deleteSelected(): void {
    const id = selectedId();
    if (!id) return;
    edit((steps) => removeStep(steps, id));
    selectedId.set(null);
  }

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

  const rowLabel = (step: ScenarioStep) => {
    if (step.kind === "group") return step.name || "Group";
    return resolveStepRequest(step, ws.collections()).name;
  };

  return (
    <View testID="scenario-editor" class="flex-col flex-1 gap-3 p-4 bg-background">
      <View class={scenario() ? "flex-col flex-1 gap-3" : "hidden"}>
        {/* Header */}
        <View class="flex-row items-center gap-2">
          <Input
            testID="scenario-name-input"
            value={scenario()?.name ?? ""}
            onChange={({ value }) => rename(value)}
            class="flex-1 rounded border border-input bg-card px-2 py-1.5 text-sm font-semibold text-foreground"
          />
          <Text class="text-[11px] text-muted-foreground">
            {String(countRequestSteps(scenario()?.steps ?? []))} requests
          </Text>
          <AppButton
            testID="scenario-duplicate-btn"
            label="Duplicate"
            variant="ghost"
            size="sm"
            onPress={() => {
              const id = scenarioId();
              const copy = id ? testing.duplicateScenario(id) : null;
              if (copy) testing.openScenario(copy.id);
            }}
          />
          <AppButton testID="scenario-delete-btn" label="Delete" variant="danger" size="sm" onPress={confirmDelete} />
          <AppButton
            testID="scenario-view-run-btn"
            label="View Run"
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
            label="Run Scenario"
            variant="primary"
            size="sm"
            disabled={countRequestSteps(scenario()?.steps ?? []) === 0 || Boolean(running())}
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

        <View class="flex-row gap-4">
          {/* Steps */}
          <View class="flex-col flex-1 gap-2 rounded-(--radius) border border-border bg-card/40 p-2">
            <View class="flex-row flex-wrap items-center gap-1">
              <AppButton
                testID="scenario-add-group-btn"
                label="+ Group"
                variant="secondary"
                size="xs"
                onPress={() => addStep(createGroupStep("Group"))}
              />
              <View class="w-px h-4 bg-border mx-1" />
              <AppButton testID="step-up-btn" label="↑" variant="ghost" size="xs" disabled={!selected()}
                onPress={() => { const id = selectedId(); if (id) edit((s) => moveStepBy(s, id, -1)); }} />
              <AppButton testID="step-down-btn" label="↓" variant="ghost" size="xs" disabled={!selected()}
                onPress={() => { const id = selectedId(); if (id) edit((s) => moveStepBy(s, id, 1)); }} />
              <AppButton testID="step-indent-btn" label="→ Into Group" variant="ghost" size="xs" disabled={!selected()}
                onPress={() => { const id = selectedId(); if (id) edit((s) => indentStep(s, id)); }} />
              <AppButton testID="step-outdent-btn" label="← Out of Group" variant="ghost" size="xs" disabled={!selected()}
                onPress={() => { const id = selectedId(); if (id) edit((s) => outdentStep(s, id)); }} />
              <AppButton testID="step-duplicate-btn" label="Duplicate" variant="ghost" size="xs" disabled={!selected()}
                onPress={() => {
                  const id = selectedId();
                  if (!id) return;
                  let newId: string | null = null;
                  edit((s) => {
                    const out = duplicateStep(s, id);
                    newId = out.newId;
                    return out.steps;
                  });
                  if (newId) selectedId.set(newId);
                }} />
              <AppButton testID="step-ungroup-btn" label="Ungroup" variant="ghost" size="xs"
                class={selected()?.kind === "group" ? "" : "hidden"}
                onPress={() => { const id = selectedId(); if (id) { edit((s) => unwrapGroup(s, id)); selectedId.set(null); } }} />
              <AppButton testID="step-delete-btn" label="Delete" variant="danger" size="xs" disabled={!selected()} onPress={deleteSelected} />
            </View>

            <View class={rows().length === 0 ? "h-[260px]" : "hidden"}>
              <EmptyState title="No steps yet" subtitle="Add requests from your collections below." />
            </View>
            <List
              testID="scenario-step-list"
              bounces={false}
              each={rows()}
              keyExtractor={(r) => r.step.id}
              estimatedItemSize={36}
              class={rows().length > 0 ? "" : "hidden"}
              style={{ height: 260 }}
              contentClass="gap-0.5"
            >
              {(row, index) => {
                const step = () => row().step;
                const info = () => {
                  const s = step();
                  return s.kind === "request" ? resolveStepRequest(s, ws.collections()) : null;
                };
                return (
                  <View
                    class={
                      selectedId() === step().id
                        ? "flex-row items-center gap-2 rounded px-1.5 py-1 bg-accent"
                        : "flex-row items-center gap-2 rounded px-1.5 py-1 hover:bg-accent/50"
                    }
                  >
                    <View style={{ width: row().depth * 16 }} />
                    <Checkbox
                      testID={`scenario-step-enabled-${index()}`}
                      checked={step().enabled}
                      onChange={({ checked }) => edit((s) => setStepEnabled(s, step().id, checked))}
                      accessibilityLabel={`Enable ${rowLabel(step())}`}
                      indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
                      indicator={
                        <Text class={step().enabled ? "text-[10px] font-bold text-primary-foreground" : "text-[10px] opacity-0"}>✓</Text>
                      }
                    />
                    <Button
                      testID={`scenario-step-toggle-${index()}`}
                      accessibilityLabel="Collapse or expand"
                      onPress={() => toggleCollapsed(step().id)}
                      class={step().kind === "group" ? "w-4 items-center" : "hidden"}
                    >
                      <Text class="text-[10px] text-muted-foreground">{collapsed().has(step().id) ? "▸" : "▾"}</Text>
                    </Button>
                    <Button
                      testID={`scenario-step-${index()}`}
                      selected={selectedId() === step().id}
                      onPress={() => selectedId.set(step().id)}
                      class="flex-row flex-1 items-center gap-2"
                    >
                    <View class={step().kind === "group" ? "rounded bg-muted px-1.5 py-0.5" : "hidden"}>
                      <Text class="text-[9px] font-semibold uppercase text-muted-foreground">Group</Text>
                    </View>
                    <View class={step().kind === "request" ? "" : "hidden"}>
                      <MethodBadge method={info()?.method ?? "GET"} />
                    </View>
                    <View class="flex-col flex-1">
                      <Text
                        class={
                          !step().enabled || row().inheritedDisabled
                            ? "text-xs text-muted-foreground line-through"
                            : info()?.missing
                              ? "text-xs text-rose-400"
                              : "text-xs text-foreground"
                        }
                        style={{ numberOfLines: 1 }}
                      >
                        {rowLabel(step())}
                      </Text>
                      <Text class={step().kind === "request" ? "text-[10px] font-mono text-muted-foreground" : "hidden"} style={{ numberOfLines: 1 }}>
                        {info()?.missing ? "Deleted request" : (info()?.url ?? "")}
                        {(() => { const st = step(); return st.kind === "request" && st.mode === "copy" ? " · copy" : ""; })()}
                      </Text>
                    </View>
                    <Text class="text-[10px] text-muted-foreground">
                      {(() => {
                        const s = step();
                        if (s.kind === "group") return `${countRequestSteps(s.children)} requests`;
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

            {/* Request picker */}
            <View testID="scenario-request-picker" class="flex-col gap-1.5 border-t border-border pt-2">
              <Text class="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                Add requests
              </Text>
              <Input
                testID="scenario-picker-search"
                value={pickerQuery()}
                placeholder="Filter requests…"
                autoCapitalize="none"
                autoCorrect={false}
                onChange={({ value }) => pickerQuery.set(value)}
                class="rounded border border-input bg-card px-2 py-1 text-xs text-foreground"
              />
              {/*
                A fixed set of slots, not a <List>: a list here asks NSH for a
                display frame when the editor opens, which aborts the host on
                macOS 13. The filter narrows the matches instead of scrolling.
              */}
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
          </View>

          {/* Step / settings */}
          <View class="flex-col w-[500px] gap-2 rounded-(--radius) border border-border bg-card/40 p-3">
            <View class="flex-row gap-1">
              <AppButton testID="scenario-side-step" label="Step" size="xs"
                variant={sideTab() === "step" ? "primary" : "ghost"} onPress={() => sideTab.set("step")} />
              <AppButton testID="scenario-side-checks" label="Checks" size="xs"
                variant={sideTab() === "checks" ? "primary" : "ghost"} onPress={() => sideTab.set("checks")} />
              <AppButton testID="scenario-side-settings" label="Run Settings" size="xs"
                variant={sideTab() === "settings" ? "primary" : "ghost"} onPress={() => sideTab.set("settings")} />
            </View>
            <Visible when={sideTab() === "step"} class="flex-col flex-1">
              <StepConfigPanel
                step={selected()}
                onChange={(fn) => {
                  const id = selectedId();
                  if (id) edit((steps) => updateStep(steps, id, fn));
                }}
              />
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
                      if (id) edit((steps) => updateStep(steps, id, (s) => (s.kind === "request" ? { ...s, assertions: rules } : s)));
                    }}
                    onExtractorsChange={(rules) => {
                      const id = selectedId();
                      if (id) edit((steps) => updateStep(steps, id, (s) => (s.kind === "request" ? { ...s, extractors: rules } : s)));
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
