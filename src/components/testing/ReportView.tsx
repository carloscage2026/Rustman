/**
 * A run's report: live while it runs, read back from storage afterwards.
 * Summary, step list (all, failed, or one iteration), the selected step's
 * tests, errors and request/response snapshot, export and run again.
 *
 * A persistent `<Visible>` pane; lists are recycled `<List>`s with fixed
 * heights (macOS 13.7.8 rules).
 */

import { Clipboard, computed, effect, List, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { formatByteSize, formatDuration } from "../../engine/format";
import { averageResponseMs, describeCondition, passRate, resolveStepRequest, stepLabel, useTesting } from "../../testing";
import type { ReportExportFormat, RunReport, RunStatus, StepOutcome, StepResult, StepResultDetail } from "../../testing";
import { useI18n } from "../../i18n";
import { useWorkspace } from "../../types/contracts";
import { AppButton, DropdownMenu, EmptyState, MethodBadge } from "../ui";
import { TestResultsPanel } from "../TestResultsPanel";
import type { CanvasView, StepRunStatus } from "../workflow/canvas/WorkflowCanvas";
import { WorkflowCanvas } from "../workflow/canvas/WorkflowCanvas";

const PAGE_SIZE = 500;
const ALL_ITERATIONS = "all";

export function formatDateTime(ms: number | null): string {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function runStatusClasses(status: RunStatus | StepOutcome): { box: string; text: string } {
  switch (status) {
    case "passed":
      return { box: "bg-emerald-500/15 border-emerald-500/40", text: "text-emerald-400" };
    case "failed":
      return { box: "bg-rose-500/15 border-rose-500/40", text: "text-rose-400" };
    case "error":
      return { box: "bg-orange-500/15 border-orange-500/40", text: "text-orange-400" };
    case "running":
      return { box: "bg-sky-500/15 border-sky-500/40", text: "text-sky-400" };
    default:
      return { box: "bg-muted border-border", text: "text-muted-foreground" };
  }
}

function StatusPill(props: { status: RunStatus | StepOutcome; testID?: string }) {
  return (
    <View class={`rounded-full border px-2 py-0.5 ${runStatusClasses(props.status).box}`}>
      <Text testID={props.testID} class={`text-[10px] font-bold uppercase ${runStatusClasses(props.status).text}`}>
        {props.status}
      </Text>
    </View>
  );
}

function Stat(props: { label: string; value: string; testID?: string }) {
  return (
    <View class="flex-col rounded-(--radius) border border-border bg-card/60 px-3 py-1.5 min-w-[84px]">
      <Text testID={props.testID} class="text-sm font-bold text-foreground">{props.value}</Text>
      <Text class="text-[10px] text-muted-foreground">{props.label}</Text>
    </View>
  );
}

function headersText(headers: { name: string; value: string }[]): string {
  return headers.map((h) => `${h.name}: ${h.value}`).join("\n");
}

export function ReportView() {
  const ws = useWorkspace();
  const testing = useTesting();
  const { t } = useI18n();

  const runId = computed(() => {
    const view = ws.mainView();
    return view.kind === "report" ? view.runId : null;
  });
  const live = computed(() => {
    const id = runId();
    return id ? testing.liveRun(id) : null;
  });

  const stored = signal<RunReport | null>(null);
  const storedSteps = signal<StepResult[]>([]);
  const hasMore = signal(false);
  const loading = signal(false);
  const filter = signal<"all" | "failed">("all");
  const iteration = signal<string>(ALL_ITERATIONS);
  const selectedSeq = signal<number | null>(null);
  const detail = signal<StepResultDetail | null>(null);
  const lastExport = signal<string | null>(null);
  const showConsole = signal(false);
  const asCanvas = signal(false);
  const canvasView = signal<CanvasView>({ zoom: 0.75, panX: 0, panY: 0 });

  const report = computed<RunReport | null>(() => live()?.report ?? stored());
  const isRunning = computed(() => report()?.status === "running");

  async function loadPage(reset: boolean): Promise<void> {
    const id = runId();
    if (!id) return;
    loading.set(true);
    try {
      const offset = reset ? 0 : storedSteps().length;
      const page = await testing.loadSteps(id, {
        offset,
        limit: PAGE_SIZE,
        onlyFailed: filter() === "failed",
        iteration: iteration() === ALL_ITERATIONS ? null : Number(iteration()),
      });
      if (runId() !== id) return;
      storedSteps.set(reset ? page : [...storedSteps(), ...page]);
      hasMore.set(page.length === PAGE_SIZE);
    } catch (err) {
      ws.showToast(`The steps could not be loaded: ${err instanceof Error ? err.message : String(err)}`, "error");
    } finally {
      loading.set(false);
    }
  }

  // A different report: load it (live runs come from memory).
  effect(() => {
    const id = runId();
    selectedSeq.set(null);
    detail.set(null);
    lastExport.set(null);
    filter.set("all");
    iteration.set(ALL_ITERATIONS);
    storedSteps.set([]);
    stored.set(null);
    if (!id) return;
    void testing.loadReport(id).then((r) => {
      if (runId() === id) stored.set(r);
    });
  });

  // Finished runs that are not in memory page their steps from storage.
  effect(() => {
    const id = runId();
    filter();
    iteration();
    if (!id || live()) return;
    void loadPage(true);
  });

  const steps = computed<StepResult[]>(() => {
    const l = live();
    if (!l) return storedSteps();
    const it = iteration();
    return l.results.filter(
      (s) =>
        (filter() === "all" || s.outcome === "failed" || s.outcome === "error") &&
        (it === ALL_ITERATIONS || s.iteration === Number(it)),
    );
  });

  const iterationOptions = computed(() => {
    const count = Math.max(1, report()?.totals.iterations ?? 1);
    const out = [{ value: ALL_ITERATIONS, label: "All iterations" }];
    for (let i = 0; i < Math.min(count, 500); i += 1) out.push({ value: String(i), label: `Iteration ${i + 1}` });
    return out;
  });

  /** The scenario a scenario run ran (as it is saved now), for the canvas view. */
  const canvasScenario = computed(() => {
    const r = report();
    return r && r.sourceKind === "scenario" ? testing.scenario(r.sourceId) : null;
  });
  const canvasStatus = computed(() => {
    const map = new Map<string, StepRunStatus>();
    for (const s of steps()) {
      const st = map.get(s.stepId) ?? { passed: 0, failed: 0, errors: 0, skipped: 0 };
      if (s.outcome === "passed") st.passed += 1;
      else if (s.outcome === "failed") st.failed += 1;
      else if (s.outcome === "error") st.errors += 1;
      else st.skipped += 1;
      map.set(s.stepId, st);
    }
    return map;
  });

  const selectedStep = computed(() => {
    const seq = selectedSeq();
    return seq === null ? null : (steps().find((s) => s.seq === seq) ?? null);
  });

  function select(step: StepResult): void {
    const id = runId();
    selectedSeq.set(step.seq);
    detail.set(null);
    if (!id) return;
    void testing.loadStepDetail(id, step.seq).then((d) => {
      if (selectedSeq() === step.seq) detail.set(d);
    });
  }

  function runAgain(): void {
    const r = report();
    if (!r) return;
    if (r.sourceKind === "scenario") testing.runScenario(r.sourceId);
    else if (r.sourceKind === "collection") testing.runCollection({ collectionId: r.sourceId, folderId: null });
    else if (r.collectionId) testing.runCollection({ collectionId: r.collectionId, folderId: r.sourceId });
  }

  async function exportAs(format: ReportExportFormat): Promise<void> {
    const id = runId();
    if (!id) return;
    try {
      const path = await testing.exportReport(id, format);
      if (!path) {
        ws.showToast("There is no exports folder in this session.", "error");
        return;
      }
      lastExport.set(path);
      ws.showToast(`Saved ${format.toUpperCase()} report to ${path}`, "success");
    } catch (err) {
      ws.showToast(`Export failed: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

  const progress = computed(() => {
    const l = live();
    const r = report();
    if (!r || r.status !== "running") return "";
    const current = l?.current;
    const it = `Iteration ${Math.max(1, r.totals.iterations)} of ${r.iterationCount}`;
    return current ? `${it} · ${current.path.join(" / ")}` : it;
  });

  const summary = computed(() => {
    const r = report();
    if (!r) return { rate: "–", avg: "–", duration: "" };
    const rate = passRate(r.totals);
    const avg = averageResponseMs(r.totals);
    const end = r.finishedAt ?? Date.now();
    return {
      rate: rate === null ? "–" : `${rate}%`,
      avg: avg === null ? "–" : formatDuration(avg),
      duration: formatDuration(Math.max(0, end - r.startedAt)),
    };
  });

  const consoleLines = computed(() =>
    (live()?.console ?? []).slice(-500).map((e) => {
      if (e.kind === "log") return `[${e.level}] ${e.summary}`;
      if (e.kind === "scriptError") return `[error] ${e.message}`;
      if (e.kind === "network") return `${e.method} ${e.url} → ${e.status ?? e.statusText} (${Math.round(e.elapsedMs)} ms)`;
      return `${e.event} ${e.summary}`;
    }),
  );

  return (
    <View testID="report-view" class="flex-col flex-1 gap-3 p-4 bg-background">
      <View class={report() ? "flex-col flex-1 gap-3" : "hidden"}>
        {/* Header */}
        <View class="flex-row items-start justify-between gap-3">
          <View class="flex-col flex-1 gap-1">
            <View class="flex-row items-center gap-2">
              <Text testID="report-title" class="text-sm font-bold text-foreground">{report()?.sourceName ?? ""}</Text>
              <StatusPill status={report()?.status ?? "running"} testID="report-status" />
            </View>
            <Text class="text-[11px] text-muted-foreground">
              {[
                `${report()?.trigger === "schedule" ? "Scheduled" : "Manual"} run`,
                formatDateTime(report()?.startedAt ?? null),
                summary().duration,
                `Environment: ${report()?.environmentName ?? "none"}`,
                report()?.dataFileName ? `Data: ${report()?.dataFileName}` : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
            <Text testID="report-summary" class="text-[11px] text-foreground">
              {(() => {
                const t = report()?.totals;
                if (!t) return "";
                return `${t.passed} passed · ${t.failed} failed · ${t.errors} errors · ${t.skipped} skipped · ${t.testsPassed}/${t.tests - t.testsSkipped} tests passed`;
              })()}
            </Text>
            <Text testID="report-progress" class={progress() ? "text-[11px] text-sky-400" : "hidden"}>{progress()}</Text>
            <Text testID="report-stop-reason" class={report()?.stopReason ? "text-[11px] text-amber-300" : "hidden"}>
              {report()?.stopReason ?? ""}
            </Text>
          </View>
          <View class="flex-row items-center gap-2">
            <AppButton
              testID="report-cancel-btn"
              label={t("report.stopRun")}
              variant="danger"
              size="sm"
              class={isRunning() ? "" : "hidden"}
              onPress={() => {
                const id = runId();
                if (id) testing.cancelRun(id);
              }}
            />
            <AppButton
              testID="report-rerun-btn"
              label={t("report.runAgain")}
              variant="primary"
              size="sm"
              class={isRunning() ? "hidden" : ""}
              onPress={runAgain}
            />
            <AppButton testID="report-export-html" label="HTML" variant="secondary" size="sm" disabled={isRunning()} onPress={() => void exportAs("html")} />
            <AppButton testID="report-export-junit" label="JUnit" variant="secondary" size="sm" disabled={isRunning()} onPress={() => void exportAs("junit")} />
            <AppButton testID="report-export-json" label="JSON" variant="secondary" size="sm" disabled={isRunning()} onPress={() => void exportAs("json")} />
            <AppButton
              testID="report-delete-btn"
              label={t("common.delete")}
              variant="ghost"
              size="sm"
              disabled={isRunning()}
              onPress={() => {
                const id = runId();
                if (id) void testing.deleteReport(id);
              }}
            />
          </View>
        </View>

        <View class={lastExport() ? "flex-row items-center gap-2" : "hidden"}>
          <Text testID="report-export-path" class="flex-1 text-[11px] font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
            {lastExport() ?? ""}
          </Text>
          <AppButton
            testID="report-copy-path"
            label="Copy Path"
            variant="ghost"
            size="xs"
            onPress={() => {
              const path = lastExport();
              if (path) void Clipboard.writeText(path);
            }}
          />
        </View>

        {/* Totals */}
        <View class="flex-row flex-wrap gap-2">
          <Stat label="Pass rate" value={summary().rate} testID="report-pass-rate" />
          <Stat label="Passed" value={String(report()?.totals.passed ?? 0)} testID="report-passed" />
          <Stat label="Failed" value={String(report()?.totals.failed ?? 0)} testID="report-failed" />
          <Stat label="Errors" value={String(report()?.totals.errors ?? 0)} testID="report-errors" />
          <Stat label="Skipped" value={String(report()?.totals.skipped ?? 0)} />
          <Stat
            label="Tests passed"
            value={`${report()?.totals.testsPassed ?? 0} / ${(report()?.totals.tests ?? 0) - (report()?.totals.testsSkipped ?? 0)}`}
            testID="report-tests"
          />
          <Stat label="Avg response" value={summary().avg} />
          <Stat label="Iterations" value={`${report()?.totals.iterations ?? 0} / ${report()?.iterationCount ?? 0}`} />
          <Stat label="Received" value={formatByteSize(report()?.totals.bytesReceived ?? 0)} />
        </View>

        {/* Filters */}
        <View class="flex-row items-center gap-2">
          <View class={canvasScenario() ? "flex-row rounded border border-border" : "hidden"}>
            <AppButton testID="report-view-list" label="Steps" size="xs" variant={asCanvas() ? "ghost" : "primary"} onPress={() => asCanvas.set(false)} />
            <AppButton testID="report-view-canvas" label="Canvas" size="xs" variant={asCanvas() ? "primary" : "ghost"} onPress={() => asCanvas.set(true)} />
          </View>
          <AppButton testID="report-filter-all" label="All Steps" size="xs" variant={filter() === "all" ? "primary" : "ghost"} onPress={() => filter.set("all")} />
          <AppButton testID="report-filter-failed" label="Failed & Errors" size="xs" variant={filter() === "failed" ? "primary" : "ghost"} onPress={() => filter.set("failed")} />
          <DropdownMenu
            options={iterationOptions()}
            value={iteration()}
            onChange={(v) => iteration.set(v)}
            triggerTestID="report-iteration"
            optionTestIDPrefix="report-iteration-opt"
          />
          <Text class="flex-1 text-[11px] text-muted-foreground">
            {live() && (live()?.resultCount ?? 0) > (live()?.results.length ?? 0)
              ? `Showing the newest ${live()?.results.length} of ${live()?.resultCount} steps.`
              : `${steps().length} steps`}
          </Text>
          <AppButton
            testID="report-console-toggle"
            label={showConsole() ? "Hide Run Console" : "Run Console"}
            variant="ghost"
            size="xs"
            class={live() ? "" : "hidden"}
            onPress={() => showConsole.update((v) => !v)}
          />
        </View>

        {/* The scenario's flow with each step's results (scenario runs) */}
        <View class={asCanvas() && canvasScenario() ? "flex-col h-[360px]" : "hidden"}>
          <WorkflowCanvas
            steps={canvasScenario()?.steps ?? []}
            collapsed={new Set()}
            selectedId={null}
            label={(step) => stepLabel(step, ws.collections(), testing.scenarios())}
            summary={(step) => (step.kind === "if" ? describeCondition(step.condition) : "")}
            requestInfo={(step) => resolveStepRequest(step, ws.collections())}
            status={(id) => canvasStatus().get(id) ?? null}
            runningStepId={live()?.current?.stepId ?? null}
            view={canvasView()}
            onViewChange={(v) => canvasView.set(v)}
            onSelect={(id) => {
              const first = steps().find((s) => s.stepId === id);
              if (first) select(first);
            }}
            onToggleCollapse={() => undefined}
            onInsert={() => undefined}
            onAddBranch={() => undefined}
            onMove={() => undefined}
            readOnly
          />
        </View>

        <View class="flex-row flex-1 gap-3">
          {/* Steps */}
          <View class="flex-col flex-1 gap-1">
            <View class={steps().length === 0 ? "h-[320px]" : "hidden"}>
              <EmptyState
                title={isRunning() ? "Waiting for the first step…" : loading() ? "Loading…" : "No steps"}
                subtitle={filter() === "failed" ? "No step failed." : undefined}
              />
            </View>
            <List
              testID="report-step-list"
              bounces={false}
              each={steps()}
              keyExtractor={(s) => String(s.seq)}
              estimatedItemSize={36}
              class={steps().length > 0 ? "" : "hidden"}
              style={{ height: 320 }}
              contentClass="gap-0.5"
            >
              {(step, index) => (
                <Button
                  testID={`report-step-${index()}`}
                  selected={selectedSeq() === step().seq}
                  onPress={() => select(step())}
                  class="flex-row items-center gap-2 rounded px-1.5 py-1 hover:bg-accent/50 selected:bg-accent"
                >
                  <StatusPill status={step().outcome} />
                  <MethodBadge method={step().method || "GET"} />
                  <View class="flex-col flex-1">
                    <Text class="text-xs text-foreground" style={{ numberOfLines: 1 }}>{step().path.join(" / ")}</Text>
                    <Text class="text-[10px] font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>{step().url}</Text>
                  </View>
                  <Text class="text-[10px] font-mono text-muted-foreground">
                    {step().status === null ? "–" : String(step().status)}
                  </Text>
                  <Text class="w-[64px] text-right text-[10px] font-mono text-muted-foreground">
                    {formatDuration(step().elapsedMs)}
                  </Text>
                  <Text class="w-[34px] text-right text-[10px] text-muted-foreground">#{String(step().iteration + 1)}</Text>
                </Button>
              )}
            </List>
            <AppButton
              testID="report-load-more"
              label={loading() ? "Loading…" : "Load More"}
              variant="ghost"
              size="xs"
              class={!live() && hasMore() ? "" : "hidden"}
              onPress={() => void loadPage(false)}
            />
          </View>

          {/* Step detail */}
          <View class="flex-col w-[460px] gap-2 rounded-(--radius) border border-border bg-card/40 p-3">
            <View class={selectedStep() ? "hidden" : "flex-1"}>
              <EmptyState title="Select a step" subtitle="Its tests, errors and request/response appear here." />
            </View>
            <View class={selectedStep() ? "flex-col flex-1 gap-2" : "hidden"}>
              <Text testID="report-detail-title" class="text-xs font-semibold text-foreground">
                {selectedStep()?.path.join(" / ") ?? ""}
              </Text>
              <Text class="text-[11px] text-muted-foreground">
                {selectedStep()
                  ? `${selectedStep()!.method} · ${selectedStep()!.status ?? "no response"} · ${formatDuration(selectedStep()!.elapsedMs)} · ${formatByteSize(selectedStep()!.sizeBytes)}${selectedStep()!.attempts > 1 ? ` · ${selectedStep()!.attempts} attempts` : ""}`
                  : ""}
              </Text>
              <Text testID="report-detail-error" class={selectedStep()?.errorMessage ? "text-[11px] text-rose-400" : "hidden"}>
                {selectedStep()?.errorMessage ?? ""}
              </Text>
              <Text class={selectedStep()?.warnings?.length ? "text-[11px] text-amber-300" : "hidden"}>
                {(selectedStep()?.warnings ?? []).join("\n")}
              </Text>
              <View class="flex-col h-[180px]">
                <TestResultsPanel
                  testResults={selectedStep()?.tests ?? []}
                  scriptErrors={selectedStep()?.scriptErrors ?? []}
                  testIDPrefix="report-detail"
                />
              </View>
              <Text class={detail() ? "hidden" : "text-[11px] text-muted-foreground"}>
                {report()?.settings.saveDetails === "all" || selectedStep()?.outcome === "failed" || selectedStep()?.outcome === "error"
                  ? "No request/response snapshot was saved for this step."
                  : "Snapshots are saved for failed steps (see the run settings)."}
              </Text>
              <View class={detail() ? "flex-col flex-1 gap-1" : "hidden"}>
                <Text class="text-[10px] font-semibold uppercase text-muted-foreground">Request</Text>
                <Text testID="report-detail-request" class="text-[10px] font-mono text-foreground" style={{ numberOfLines: 12 }}>
                  {detail()?.request
                    ? `${detail()!.request!.method} ${detail()!.request!.url}\n${headersText(detail()!.request!.headers)}${detail()!.request!.body ? `\n\n${detail()!.request!.body}` : ""}`
                    : "(not sent)"}
                </Text>
                <Text class="text-[10px] font-semibold uppercase text-muted-foreground">Response</Text>
                <Text testID="report-detail-response" class="text-[10px] font-mono text-foreground" style={{ numberOfLines: 18 }}>
                  {detail()?.response
                    ? `${detail()!.response!.status} ${detail()!.response!.statusText}\n${headersText(detail()!.response!.headers)}\n\n${detail()!.response!.body}${detail()!.response!.bodyOmitted ? `\n… ${detail()!.response!.bodyOmitted} more characters not saved` : ""}`
                    : "(no response)"}
                </Text>
                <Text class={detail()?.console.length ? "text-[10px] font-mono text-muted-foreground" : "hidden"} style={{ numberOfLines: 8 }}>
                  {(detail()?.console ?? []).join("\n")}
                </Text>
              </View>
            </View>
          </View>
        </View>

        {/* Run console (in-memory runs) */}
        <View class={showConsole() && live() ? "flex-col gap-1 rounded-(--radius) border border-border bg-card/40 p-2" : "hidden"}>
          <Text class="text-[10px] font-semibold uppercase text-muted-foreground">
            Run console · {String(live()?.console.length ?? 0)} entries
          </Text>
          <List
            testID="report-console-list"
            bounces={false}
            each={consoleLines()}
            keyExtractor={(_line, i) => String(i)}
            estimatedItemSize={18}
            style={{ height: 140 }}
          >
            {(line) => <Text class="text-[10px] font-mono text-foreground" style={{ numberOfLines: 2 }}>{line()}</Text>}
          </List>
        </View>
      </View>

      <View class={report() ? "hidden" : "flex-1"}>
        <EmptyState title="Report not found" subtitle="It may have been deleted or pruned." />
      </View>
    </View>
  );
}
