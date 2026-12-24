/**
 * The sidebar's Tests section: scenarios, data files and recent runs in one
 * recycled `<List>` with group header rows, and one shared action menu.
 *
 * macOS 13.7.8: rows of every kind render all parts and hide what does not
 * apply (`hidden`), the menu is a single anchored `<Overlay>`.
 */

import { computed, List, Overlay, signal, Text, View } from "nsh";
import type { ViewRef } from "nsh";
import { Button } from "nsh/base";
import { countRequestSteps, passRate, useTesting } from "../../testing";
import type { DataFileInfo, RunReport, Scenario } from "../../testing";
import { formatLocalTime, useScheduler } from "../../scheduler";
import type { Schedule } from "../../scheduler";
import { useLoadTests } from "../../loadtest";
import type { LoadTestConfig } from "../../loadtest";
import { useI18n } from "../../i18n";
import { useWorkspace } from "../../types/contracts";
import { formatDateTime, runStatusClasses } from "./ReportView";
import { pickAndImportDataFile } from "./RunSettingsForm";

type Group = "scenarios" | "schedules" | "loads" | "data" | "runs";

type Row =
  | { kind: "header"; key: string; title: string; group: Group; count: number }
  | { kind: "scenario"; key: string; scenario: Scenario; lastStatus: RunReport["status"] | null }
  | { kind: "schedule"; key: string; schedule: Schedule }
  | { kind: "load"; key: string; test: LoadTestConfig; last: string }
  | { kind: "data"; key: string; file: DataFileInfo }
  | { kind: "run"; key: string; report: RunReport }
  | { kind: "empty"; key: string; text: string };

type MenuTarget =
  | { kind: "scenario"; scenario: Scenario; anchor: ViewRef | null }
  | { kind: "schedule"; schedule: Schedule; anchor: ViewRef | null }
  | { kind: "load"; test: LoadTestConfig; anchor: ViewRef | null }
  | { kind: "data"; file: DataFileInfo; anchor: ViewRef | null };

export function TestingSidebar() {
  const ws = useWorkspace();
  const testing = useTesting();
  const scheduler = useScheduler();
  const loads = useLoadTests();
  const { t } = useI18n();
  const menu = signal<MenuTarget | null>(null);

  const query = computed(() => ws.sidebarSearch().trim().toLowerCase());

  const rows = computed<Row[]>(() => {
    const q = query();
    const match = (text: string) => !q || text.toLowerCase().includes(q);
    const recent = testing.recentReports();
    const lastStatus = new Map<string, RunReport["status"]>();
    for (const r of recent) {
      if (r.sourceKind === "scenario" && !lastStatus.has(r.sourceId)) lastStatus.set(r.sourceId, r.status);
    }
    const scenarios = testing.scenarios().filter((s) => match(s.name));
    const files = testing.dataFiles().filter((f) => match(f.name));
    const runs = recent.filter((r) => match(r.sourceName));
    const out: Row[] = [
      { kind: "header", key: "h:scenarios", title: t("testing.scenarios"), group: "scenarios", count: scenarios.length },
    ];
    if (scenarios.length === 0) {
      out.push({
        kind: "empty",
        key: "e:scenarios",
        text: q
          ? t("testing.noMatchingScenarios")
          : t("testing.noScenariosYetCreateOneOr"),
      });
    }
    for (const s of scenarios) {
      out.push({ kind: "scenario", key: `s:${s.id}`, scenario: s, lastStatus: lastStatus.get(s.id) ?? null });
    }
    const schedules = scheduler.schedules().filter((s) => match(s.name));
    out.push({ kind: "header", key: "h:schedules", title: t("testing.schedules"), group: "schedules", count: schedules.length });
    if (schedules.length === 0) {
      out.push({
        kind: "empty",
        key: "e:schedules",
        text: q
          ? t("testing.noMatchingSchedules")
          : t("testing.runAScenarioCollectionOrFolder"),
      });
    }
    for (const sch of schedules) out.push({ kind: "schedule", key: `sch:${sch.id}`, schedule: sch });
    const loadTests = loads.tests().filter((lt) => match(lt.name));
    out.push({ kind: "header", key: "h:loads", title: t("testing.loadTests"), group: "loads", count: loadTests.length });
    if (loadTests.length === 0) {
      out.push({
        kind: "empty",
        key: "e:loads",
        text: q
          ? t("testing.noMatchingLoadTests")
          : t("testing.sendAScenarioSOrCollection"),
      });
    }
    for (const lt of loadTests) {
      const last = loads.runs().find((r) => r.testId === lt.id);
      const live = loads.live();
      const text = live && live.testId === lt.id && !live.savedResultId
        ? t("testing.runningRpsReqS", { rps: live.snapshot?.rps ?? 0 })
        : last
          ? `${last.thresholdsOk ? t("testing.passed") : t("testing.failed")} · ${last.rps} req/s · p95 ${last.p95} ms`
          : t("testing.notRunYet");
      out.push({ kind: "load", key: `lt:${lt.id}`, test: lt, last: text });
    }
    out.push({ kind: "header", key: "h:data", title: t("testing.dataFiles"), group: "data", count: files.length });
    if (files.length === 0) {
      out.push({
        kind: "empty",
        key: "e:data",
        text: q
          ? t("testing.noMatchingDataFiles")
          : t("testing.importACsvOrJsonFile"),
      });
    }
    for (const f of files) out.push({ kind: "data", key: `d:${f.id}`, file: f });
    out.push({ kind: "header", key: "h:runs", title: t("testing.recentRuns"), group: "runs", count: runs.length });
    if (runs.length === 0) {
      out.push({
        kind: "empty",
        key: "e:runs",
        text: q
          ? t("testing.noMatchingRuns")
          : t("testing.runsOfCollectionsFoldersAndScenarios"),
      });
    }
    for (const r of runs) out.push({ kind: "run", key: `r:${r.id}`, report: r });
    return out;
  });

  function newScenario(): void {
    ws.openPromptModal({
      title: t("testing.newScenario"),
      label: t("testing.scenarioName"),
      initialValue: "",
      placeholder: t("testing.eGCheckoutFlow"),
      submitLabel: t("testing.createScenario"),
      onSubmit: (name) => {
        const scenario = testing.createScenario(name);
        testing.openScenario(scenario.id);
      },
    });
  }

  function headerAction(group: Group): void {
    if (group === "scenarios") newScenario();
    else if (group === "schedules") {
      const sch = scheduler.createSchedule({ environmentId: ws.activeEnvId() });
      scheduler.openSchedule(sch.id);
    } else if (group === "loads") {
      const t = loads.createTest();
      loads.openTest(t.id);
    }
    else if (group === "data") void pickAndImportDataFile(testing, ws);
    else void testing.clearReports();
  }

  function menuAction(action: string): void {
    const target = menu();
    menu.set(null);
    if (!target) return;
    if (target.kind === "scenario") {
      const s = target.scenario;
      if (action === "run") testing.runScenario(s.id);
      else if (action === "rename") {
        ws.openPromptModal({
          title: "Rename Scenario",
          label: "Scenario Name",
          initialValue: s.name,
          submitLabel: "Rename",
          onSubmit: (name) => testing.renameScenario(s.id, name),
        });
      } else if (action === "duplicate") {
        const copy = testing.duplicateScenario(s.id);
        if (copy) testing.openScenario(copy.id);
      } else if (action === "delete") {
        testing.deleteScenario(s.id);
        ws.showToast(`Deleted scenario "${s.name}"`, "info");
      }
      return;
    }
    if (target.kind === "load") {
      const t = target.test;
      if (action === "run" || action === "open") loads.openTest(t.id);
      else if (action === "duplicate") {
        const copy = loads.duplicateTest(t.id);
        if (copy) loads.openTest(copy.id);
      } else if (action === "delete") {
        loads.deleteTest(t.id);
      }
      return;
    }
    if (target.kind === "schedule") {
      const sch = target.schedule;
      if (action === "run") void scheduler.runNow(sch.id);
      else if (action === "delete") {
        scheduler.deleteSchedule(sch.id);
        ws.showToast(`Deleted schedule "${sch.name}"`, "info");
      }
      return;
    }
    if (action === "delete") {
      void testing.deleteDataFile(target.file.id).then(() => ws.showToast(`Deleted "${target.file.name}"`, "info"));
    }
  }

  const activeView = computed(() => ws.mainView());

  return (
    <View testID="testing-sidebar" class="flex-col flex-1">
      <List
        testID="testing-list"
        bounces={false}
        each={rows()}
        keyExtractor={(r) => r.key}
        estimatedItemSize={34}
        class="flex-1"
        contentClass="p-1.5 gap-0.5"
      >
        {(row, index) => {
          // A recycled cell renders every row kind, so each menu button keeps its own anchor.
          let scenarioMenuRef: ViewRef | null = null;
          let scheduleMenuRef: ViewRef | null = null;
          let loadMenuRef: ViewRef | null = null;
          let dataMenuRef: ViewRef | null = null;
          const header = () => { const r = row(); return r.kind === "header" ? r : null; };
          const scn = () => { const r = row(); return r.kind === "scenario" ? r : null; };
          const sch = () => { const r = row(); return r.kind === "schedule" ? r.schedule : null; };
          const load = () => { const r = row(); return r.kind === "load" ? r : null; };
          const file = () => { const r = row(); return r.kind === "data" ? r.file : null; };
          const run = () => { const r = row(); return r.kind === "run" ? r.report : null; };
          const empty = () => { const r = row(); return r.kind === "empty" ? r.text : null; };
          const isActive = () => {
            const v = activeView();
            const r = row();
            return (
              (r.kind === "scenario" && v.kind === "scenario" && v.scenarioId === r.scenario.id) ||
              (r.kind === "schedule" && v.kind === "schedule" && v.scheduleId === r.schedule.id) ||
              (r.kind === "load" && v.kind === "loadtest" && v.testId === r.test.id) ||
              (r.kind === "run" && v.kind === "report" && v.runId === r.report.id)
            );
          };
          return (
            <View class="flex-col">
              {/* Group header */}
              <View class={header() ? "flex-row items-center justify-between px-1.5 pt-2 pb-1" : "hidden"}>
                <Text class="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  {header() ? `${header()!.title} · ${header()!.count}` : ""}
                </Text>
                <Button
                  testID={header() ? `testing-header-action-${header()!.group}` : undefined}
                  onPress={() => {
                    const h = header();
                    if (h) headerAction(h.group);
                  }}
                  class="rounded px-1.5 py-0.5 hover:bg-accent"
                >
                  <Text class="text-[10px] font-medium text-primary">
                    {header()?.group === "scenarios" || header()?.group === "schedules" || header()?.group === "loads"
                      ? t("common.new")
                      : header()?.group === "data"
                        ? t("topbar.import")
                        : t("common.clear")}
                  </Text>
                </Button>
              </View>

              <View class={empty() ? "px-2 py-1" : "hidden"}>
                <Text class="text-[11px] text-muted-foreground">{empty() ?? ""}</Text>
              </View>

              {/* Scenario */}
              <View class={scn() ? (isActive() ? "flex-row items-center gap-1 rounded bg-accent px-1" : "flex-row items-center gap-1 rounded px-1 hover:bg-accent/50") : "hidden"}>
                <Button
                  testID={scn() ? `testing-scenario-${index()}` : undefined}
                  onPress={() => {
                    const s = scn();
                    if (s) testing.openScenario(s.scenario.id);
                  }}
                  class="flex-row flex-1 items-center gap-1.5 py-1"
                >
                  <View class={`w-2 h-2 rounded-full ${scn()?.lastStatus ? runStatusClasses(scn()!.lastStatus!).box : "bg-muted"}`} />
                  <View class="flex-col flex-1">
                    <Text class="text-xs text-sidebar-foreground" style={{ numberOfLines: 1 }}>{scn()?.scenario.name ?? ""}</Text>
                    <Text class="text-[10px] text-muted-foreground">
                      {scn()
                        ? t("testing.countRequests", { count: countRequestSteps(scn()!.scenario.steps) })
                        : ""}
                    </Text>
                  </View>
                </Button>
                <Button
                  testID={scn() ? `testing-scenario-run-${index()}` : undefined}
                  accessibilityLabel="Run scenario"
                  onPress={() => {
                    const s = scn();
                    if (s) testing.runScenario(s.scenario.id);
                  }}
                  class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
                >
                  <Text class="text-[11px] text-emerald-400">▶</Text>
                </Button>
                <View ref={(node) => { scenarioMenuRef = node; }}>
                  <Button
                    testID={scn() ? `testing-scenario-menu-${index()}` : undefined}
                    accessibilityLabel="Scenario actions"
                    onPress={() => {
                      const s = scn();
                      if (s) menu.set({ kind: "scenario", scenario: s.scenario, anchor: scenarioMenuRef });
                    }}
                    class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
                  >
                    <Text class="text-xs text-muted-foreground">⋯</Text>
                  </Button>
                </View>
              </View>

              {/* Schedule */}
              <View class={sch() ? (isActive() ? "flex-row items-center gap-1 rounded bg-accent px-1" : "flex-row items-center gap-1 rounded px-1 hover:bg-accent/50") : "hidden"}>
                <Button
                  testID={sch() ? `testing-schedule-${index()}` : undefined}
                  onPress={() => {
                    const s = sch();
                    if (s) scheduler.openSchedule(s.id);
                  }}
                  class="flex-row flex-1 items-center gap-1.5 py-1"
                >
                  <View class={`w-2 h-2 rounded-full ${sch()?.lastStatus ? runStatusClasses(sch()!.lastStatus! as RunReport["status"]).box : "bg-muted"}`} />
                  <View class="flex-col flex-1">
                    <Text class="text-xs text-sidebar-foreground" style={{ numberOfLines: 1 }}>{sch()?.name ?? ""}</Text>
                    <Text class="text-[10px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                      {sch()
                        ? !sch()!.enabled
                          ? "Off"
                          : scheduler.prefs().paused
                            ? "Paused"
                            : sch()!.nextRunAt
                              ? `Next ${formatLocalTime(sch()!.nextRunAt!)}`
                              : "On"
                        : ""}
                    </Text>
                  </View>
                </Button>
                <Button
                  testID={sch() ? `testing-schedule-toggle-${index()}` : undefined}
                  accessibilityLabel="Turn the schedule on or off"
                  onPress={() => {
                    const s = sch();
                    if (!s) return;
                    const problem = scheduler.setEnabled(s.id, !s.enabled);
                    if (problem) {
                      ws.showToast(problem, "error");
                      scheduler.openSchedule(s.id);
                    }
                  }}
                  class={sch()?.enabled ? "rounded bg-emerald-500/20 px-1.5 py-0.5" : "rounded bg-muted px-1.5 py-0.5"}
                >
                  <Text class={sch()?.enabled ? "text-[9px] font-bold text-emerald-400" : "text-[9px] font-bold text-muted-foreground"}>
                    {sch()?.enabled ? "ON" : "OFF"}
                  </Text>
                </Button>
                <View ref={(node) => { scheduleMenuRef = node; }}>
                  <Button
                    testID={sch() ? `testing-schedule-menu-${index()}` : undefined}
                    accessibilityLabel="Schedule actions"
                    onPress={() => {
                      const s = sch();
                      if (s) menu.set({ kind: "schedule", schedule: s, anchor: scheduleMenuRef });
                    }}
                    class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
                  >
                    <Text class="text-xs text-muted-foreground">⋯</Text>
                  </Button>
                </View>
              </View>

              {/* Load test */}
              <View class={load() ? (isActive() ? "flex-row items-center gap-1 rounded bg-accent px-1" : "flex-row items-center gap-1 rounded px-1 hover:bg-accent/50") : "hidden"}>
                <Button
                  testID={load() ? `testing-load-${index()}` : undefined}
                  onPress={() => {
                    const l = load();
                    if (l) loads.openTest(l.test.id);
                  }}
                  class="flex-row flex-1 items-center gap-1.5 py-1"
                >
                  <View class="flex-col flex-1">
                    <Text class="text-xs text-sidebar-foreground" style={{ numberOfLines: 1 }}>{load()?.test.name ?? ""}</Text>
                    <Text class="text-[10px] text-muted-foreground" style={{ numberOfLines: 1 }}>{load()?.last ?? ""}</Text>
                  </View>
                </Button>
                <View ref={(node) => { loadMenuRef = node; }}>
                  <Button
                    testID={load() ? `testing-load-menu-${index()}` : undefined}
                    accessibilityLabel="Load test actions"
                    onPress={() => {
                      const l = load();
                      if (l) menu.set({ kind: "load", test: l.test, anchor: loadMenuRef });
                    }}
                    class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
                  >
                    <Text class="text-xs text-muted-foreground">⋯</Text>
                  </Button>
                </View>
              </View>

              {/* Data file */}
              <View class={file() ? "flex-row items-center gap-1 rounded px-1 hover:bg-accent/50" : "hidden"}>
                <View class="flex-col flex-1 py-1 pl-1">
                  <Text testID={file() ? `testing-data-${index()}` : undefined} class="text-xs text-sidebar-foreground" style={{ numberOfLines: 1 }}>
                    {file()?.name ?? ""}
                  </Text>
                  <Text class="text-[10px] text-muted-foreground">
                    {file() ? `${file()!.format.toUpperCase()} · ${file()!.rowCount} rows` : ""}
                  </Text>
                </View>
                <View ref={(node) => { dataMenuRef = node; }}>
                  <Button
                    testID={file() ? `testing-data-menu-${index()}` : undefined}
                    accessibilityLabel="Data file actions"
                    onPress={() => {
                      const f = file();
                      if (f) menu.set({ kind: "data", file: f, anchor: dataMenuRef });
                    }}
                    class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
                  >
                    <Text class="text-xs text-muted-foreground">⋯</Text>
                  </Button>
                </View>
              </View>

              {/* Run */}
              <Button
                testID={run() ? `testing-run-${index()}` : undefined}
                onPress={() => {
                  const r = run();
                  if (r) testing.openReport(r.id);
                }}
                class={run() ? (isActive() ? "flex-row items-center gap-1.5 rounded bg-accent px-1.5 py-1" : "flex-row items-center gap-1.5 rounded px-1.5 py-1 hover:bg-accent/50") : "hidden"}
              >
                <View class={`rounded border px-1 py-0.5 ${run() ? runStatusClasses(run()!.status).box : ""}`}>
                  <Text class={`text-[9px] font-bold uppercase ${run() ? runStatusClasses(run()!.status).text : ""}`}>
                    {run()?.status ?? ""}
                  </Text>
                </View>
                <View class="flex-col flex-1">
                  <Text class="text-xs text-sidebar-foreground" style={{ numberOfLines: 1 }}>{run()?.sourceName ?? ""}</Text>
                  <Text class="text-[10px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {run()
                      ? [
                          formatDateTime(run()!.startedAt),
                          passRate(run()!.totals) === null ? "" : `${passRate(run()!.totals)}% passed`,
                        ]
                          .filter(Boolean)
                          .join(" · ")
                      : ""}
                  </Text>
                </View>
              </Button>
            </View>
          );
        }}
      </List>

      <Overlay
        anchor={menu()?.anchor ?? null}
        placement="bottom"
        align="end"
        offset={4}
        margin={8}
        // Hidden while closed: let right clicks reach context menus (see DropdownMenu).
        closing={!menu()}
        onPressOutside={() => {
          if (menu()) menu.set(null);
        }}
        onCancel={() => {
          if (menu()) menu.set(null);
        }}
        class={menu() ? "min-w-[160px] rounded-(--radius) border border-border bg-popover p-1" : "hidden"}
      >
        <View testID="testing-action-menu" class="flex-col">
          <View class={menu()?.kind === "load" ? "flex-col" : "hidden"}>
            <Button testID="testing-action-open-load" onPress={() => menuAction("open")} class="rounded px-2.5 py-1.5 hover:bg-accent">
              <Text class="text-xs text-popover-foreground">{t("testing.open")}</Text>
            </Button>
            <Button testID="testing-action-duplicate-load" onPress={() => menuAction("duplicate")} class="rounded px-2.5 py-1.5 hover:bg-accent">
              <Text class="text-xs text-popover-foreground">{t("common.duplicate")}</Text>
            </Button>
          </View>
          <View class={menu()?.kind === "schedule" ? "flex-col" : "hidden"}>
            <Button testID="testing-action-run-schedule" onPress={() => menuAction("run")} class="rounded px-2.5 py-1.5 hover:bg-accent">
              <Text class="text-xs text-popover-foreground">{t("testing.runNow")}</Text>
            </Button>
          </View>
          <View class={menu()?.kind === "scenario" ? "flex-col" : "hidden"}>
            <Button testID="testing-action-run" onPress={() => menuAction("run")} class="rounded px-2.5 py-1.5 hover:bg-accent">
              <Text class="text-xs text-popover-foreground">{t("testing.run")}</Text>
            </Button>
            <Button testID="testing-action-rename" onPress={() => menuAction("rename")} class="rounded px-2.5 py-1.5 hover:bg-accent">
              <Text class="text-xs text-popover-foreground">{t("common.rename")}</Text>
            </Button>
            <Button testID="testing-action-duplicate" onPress={() => menuAction("duplicate")} class="rounded px-2.5 py-1.5 hover:bg-accent">
              <Text class="text-xs text-popover-foreground">{t("common.duplicate")}</Text>
            </Button>
          </View>
          <View class="h-px bg-border my-1" />
          <Button testID="testing-action-delete" onPress={() => menuAction("delete")} class="rounded px-2.5 py-1.5 hover:bg-destructive/20">
            <Text class="text-xs text-rose-400 font-medium">{t("common.delete")}</Text>
          </Button>
        </View>
      </Overlay>
    </View>
  );
}
