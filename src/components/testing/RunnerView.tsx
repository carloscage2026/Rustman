/**
 * Collection runner setup for a collection or folder: which requests run and
 * in what order, the run settings, Run and Save as Scenario.
 *
 * A persistent `<Visible>` pane: its request list is a recycled `<List>` with
 * a fixed height (macOS 13.7.8 rules).
 */

import { computed, List, Text, View } from "nsh";
import { Checkbox } from "nsh/base";
import { findFolderAncestorPath } from "../../engine/collectionTree";
import { orderedRunEntries, useTesting } from "../../testing";
import type { CollectionRunTarget } from "../../testing";
import { useI18n } from "../../i18n";
import { useWorkspace } from "../../types/contracts";
import { AppButton, EmptyState, MethodBadge } from "../ui";
import { RunSettingsForm } from "./RunSettingsForm";

export function RunnerView() {
  const ws = useWorkspace();
  const testing = useTesting();
  const { t } = useI18n();

  const target = computed<CollectionRunTarget | null>(() => {
    const view = ws.mainView();
    return view.kind === "runner" ? { collectionId: view.collectionId, folderId: view.folderId } : null;
  });

  const collection = computed(() => {
    const t = target();
    return t ? (ws.collections().find((c) => c.id === t.collectionId) ?? null) : null;
  });

  const title = computed(() => {
    const t = target();
    const col = collection();
    if (!t || !col) return "";
    if (!t.folderId) return col.name;
    const path = findFolderAncestorPath(col.folders, t.folderId);
    return path ? `${col.name} / ${path.map((f) => f.name).join(" / ")}` : col.name;
  });

  const config = computed(() => {
    const t = target();
    return t ? testing.runnerConfig(t) : null;
  });

  const rows = computed(() => {
    const col = collection();
    const cfg = config();
    if (!col || !cfg) return [];
    return orderedRunEntries(col, cfg).map(({ entry, included }) => ({
      key: entry.item.id,
      id: entry.item.id,
      name: entry.item.name,
      method: entry.item.draft.method,
      url: entry.item.draft.url,
      folder: entry.folderPath.map((f) => f.name).join(" / "),
      included,
    }));
  });

  const includedCount = computed(() => rows().filter((r) => r.included).length);
  const runningId = computed(() => {
    const t = target();
    if (!t) return null;
    // Re-read when live runs change.
    testing.liveRuns();
    return testing.activeRunFor(t.folderId ? `folder:${t.folderId}` : `collection:${t.collectionId}`);
  });

  function update(fn: Parameters<typeof testing.updateRunnerConfig>[1]): void {
    const t = target();
    if (t) testing.updateRunnerConfig(t, fn);
  }

  function setIncluded(id: string, included: boolean): void {
    update((c) => ({
      ...c,
      excluded: included ? c.excluded.filter((x) => x !== id) : [...c.excluded.filter((x) => x !== id), id],
    }));
  }

  function setAll(included: boolean): void {
    update((c) => ({ ...c, excluded: included ? [] : rows().map((r) => r.id) }));
  }

  function move(id: string, delta: -1 | 1): void {
    const order = rows().map((r) => r.id);
    const idx = order.indexOf(id);
    const to = idx + delta;
    if (idx < 0 || to < 0 || to >= order.length) return;
    [order[idx], order[to]] = [order[to], order[idx]];
    update((c) => ({ ...c, order }));
  }

  function resetOrder(): void {
    update((c) => ({ ...c, order: [] }));
  }

  function run(): void {
    const t = target();
    if (t) testing.runCollection(t);
  }

  function saveAsScenario(): void {
    const t = target();
    if (!t) return;
    ws.openPromptModal({
      title: "Save as Scenario",
      label: "Scenario Name",
      initialValue: title(),
      placeholder: "e.g. Checkout smoke test",
      submitLabel: "Save Scenario",
      onSubmit: (name) => {
        const scenario = testing.saveRunnerAsScenario(t, name);
        if (scenario) {
          ws.setSidebarSection("testing");
          testing.openScenario(scenario.id);
          ws.showToast(`Saved scenario "${scenario.name}"`, "success");
        }
      },
    });
  }

  return (
    <View testID="runner-view" class="flex-col flex-1 gap-3 p-4 bg-background">
      <View class={collection() ? "flex-col flex-1 gap-3" : "hidden"}>
        {/* Header */}
        <View class="flex-row items-start justify-between gap-3">
          <View class="flex-col flex-1 gap-1">
            <Text class="text-sm font-bold text-foreground">
              {t("runner.runTitle", { title: title() })}
            </Text>
            <Text class="text-[11px] text-muted-foreground">
              {t("runner.sendsTheCheckedRequestsInThis")}
            </Text>
          </View>
          <View class="flex-row items-center gap-2">
            <AppButton
              testID="runner-save-scenario-btn"
              label={t("runner.saveAsScenario")}
              variant="secondary"
              size="sm"
              disabled={includedCount() === 0}
              onPress={saveAsScenario}
            />
            <AppButton
              testID="runner-view-run-btn"
              label={t("runner.viewRun")}
              variant="ghost"
              size="sm"
              class={runningId() ? "" : "hidden"}
              onPress={() => {
                const id = runningId();
                if (id) testing.openReport(id);
              }}
            />
            <AppButton
              testID="runner-run-btn"
              label={t(includedCount() === 1 ? "runner.runRequestsOne" : "runner.runRequestsMany", { count: includedCount() })}
              variant="primary"
              size="sm"
              disabled={includedCount() === 0 || Boolean(runningId())}
              onPress={run}
            />
          </View>
        </View>

        <View class="flex-row flex-1 gap-4">
          {/* Requests */}
          <View class="flex-col flex-1 gap-2 rounded-(--radius) border border-border bg-card/40 p-2">
            <View class="flex-row items-center justify-between gap-2 px-1">
              <Text class="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                {t("runner.requestsIncludedcountOfCount", { includedCount: includedCount(), count: rows().length })}
              </Text>
              <View class="flex-row items-center gap-1">
                <AppButton testID="runner-select-all" label={t("runner.all")} variant="ghost" size="xs" onPress={() => setAll(true)} />
                <AppButton testID="runner-select-none" label={t("runner.none")} variant="ghost" size="xs" onPress={() => setAll(false)} />
                <AppButton testID="runner-reset-order" label={t("runner.resetOrder")} variant="ghost" size="xs" onPress={resetOrder} />
              </View>
            </View>
            <View class={rows().length === 0 ? "flex-1" : "hidden"}>
              <EmptyState
                title={t("runner.noHttpRequests")}
                subtitle={t("runner.addRequestsToThisCollectionOr")}
              />
            </View>
            <List
              testID="runner-request-list"
              bounces={false}
              each={rows()}
              keyExtractor={(r) => r.key}
              estimatedItemSize={40}
              class={rows().length > 0 ? "flex-1" : "hidden"}
              style={{ height: 360 }}
              contentClass="gap-1"
            >
              {(row, index) => (
                <View class="flex-row items-center gap-2 rounded px-1.5 py-1 hover:bg-accent/40">
                  <Checkbox
                    testID={`runner-req-check-${index()}`}
                    checked={row().included}
                    onChange={({ checked }) => setIncluded(row().id, checked)}
                    accessibilityLabel={`Include ${row().name}`}
                    indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
                    indicator={
                      <Text class={row().included ? "text-[10px] font-bold text-primary-foreground" : "text-[10px] opacity-0"}>
                        ✓
                      </Text>
                    }
                  />
                  <Text class="w-6 text-[10px] font-mono text-muted-foreground">{String(index() + 1)}</Text>
                  <MethodBadge method={row().method} />
                  <View class="flex-col flex-1">
                    <Text class={row().included ? "text-xs text-foreground" : "text-xs text-muted-foreground line-through"}>
                      {row().name}
                    </Text>
                    <Text class="text-[10px] font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
                      {row().folder ? `${row().folder} · ${row().url}` : row().url}
                    </Text>
                  </View>
                  <AppButton
                    testID={`runner-req-up-${index()}`}
                    label="↑"
                    variant="ghost"
                    size="xs"
                    disabled={index() === 0}
                    onPress={() => move(row().id, -1)}
                  />
                  <AppButton
                    testID={`runner-req-down-${index()}`}
                    label="↓"
                    variant="ghost"
                    size="xs"
                    disabled={index() === rows().length - 1}
                    onPress={() => move(row().id, 1)}
                  />
                </View>
              )}
            </List>
          </View>

          {/* Settings */}
          <View class="flex-col w-[440px] gap-2 rounded-(--radius) border border-border bg-card/40 p-3">
            <Text class="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
              {t("runner.runSettings")}
            </Text>
            <RunSettingsForm
              testIDPrefix="runner"
              settings={config()?.settings ?? testing.runnerConfig({ collectionId: "", folderId: null }).settings}
              onChange={(patch) => update((c) => ({ ...c, settings: { ...c.settings, ...patch } }))}
            />
          </View>
        </View>
      </View>

      <View class={collection() ? "hidden" : "flex-1"}>
        <EmptyState title="Nothing to run" subtitle="The collection or folder was deleted." />
      </View>
    </View>
  );
}
