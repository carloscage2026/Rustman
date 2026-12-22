/**
 * A load test run: the live dashboard while it runs (tiles, per-second
 * charts, thresholds, steps, status codes, errors), then its saved result
 * with export and a comparison with another run of the same test.
 *
 * Charts are bars of fixed slots (no canvas, no animations, no deleted
 * views), as macOS 13.7.8 needs.
 */

import { computed, effect, signal, Text, untracked, View } from "nsh";
import { formatByteSize } from "../../engine/format";
import { useLoadTests } from "../../loadtest";
import type { LoadRunResult, SecondBucket } from "../../loadtest";
import { useI18n } from "../../i18n";
import { useWorkspace } from "../../types/contracts";
import { formatDateTime } from "../testing/ReportView";
import { AppButton, DropdownMenu, EmptyState, Visible } from "../ui";

const BARS = Array.from({ length: 120 }, (_, i) => i);
const STEP_SLOTS = Array.from({ length: 16 }, (_, i) => i);
const THRESHOLD_SLOTS = [0, 1, 2, 3, 4, 5] as const;

const ERROR_HINTS: Record<string, string> = {
  ports: "The Mac ran out of local ports: keep connections alive or lower the rate.",
  files: "Too many open files: lower the VUs.",
  timeout: "No response within the timeout.",
  connect: "Connections were refused or reset.",
  dns: "Host names did not resolve.",
  tls: "TLS handshakes failed.",
  denied: "Blocked by the app's network rules.",
  invalid: "A URL or header is not valid: look for {{variables}} without a value.",
  redirects: "Too many redirects.",
  bodySize: "A response was over the body limit.",
  auth: "Signing failed: check the request's auth settings.",
};

/** `points` cut to the last `BARS.length` (live) or sampled evenly (whole runs). */
function series(points: SecondBucket[], live: boolean): SecondBucket[] {
  if (points.length <= BARS.length) return points;
  if (live) return points.slice(points.length - BARS.length);
  const step = points.length / BARS.length;
  return BARS.map((i) => points[Math.floor(i * step)]);
}

function Chart(props: {
  testID: string;
  title: string;
  points: SecondBucket[];
  value: (p: SecondBucket) => number;
  /** The part of each bar's value drawn in red at its bottom (failed requests). */
  part?: (p: SecondBucket) => number;
  /** Another run's points, a marker per bar. */
  ghost?: SecondBucket[] | null;
  color: string;
  unit: string;
}) {
  const max = computed(() => Math.max(1, ...props.points.map(props.value), ...(props.ghost ?? []).map(props.value)));
  const px = (v: number) => Math.round((v / max()) * 88);
  return (
    <View testID={props.testID} class="flex-col flex-1 gap-1 rounded-(--radius) border border-border bg-card/40 p-2">
      <View class="flex-row items-center justify-between">
        <Text class="text-[10px] font-semibold uppercase text-muted-foreground">{props.title}</Text>
        <Text class="text-[10px] font-mono text-muted-foreground">{`max ${Math.round(max() * 10) / 10}${props.unit}`}</Text>
      </View>
      <View class="flex-row items-end gap-px h-[90px]">
        {BARS.map((i) => (
          <View class={props.points[i] || props.ghost?.[i] ? "flex-col flex-1 justify-end h-[90px]" : "hidden"}>
            <View
              class={props.color}
              style={{
                height: props.points[i]
                  ? Math.max(1, px(props.value(props.points[i]) - (props.part ? props.part(props.points[i]) : 0)))
                  : 0,
              }}
            />
            <View
              class={props.part ? "bg-rose-500" : "hidden"}
              style={{ height: props.points[i] && props.part ? px(props.part(props.points[i])) : 0 }}
            />
            <View
              class={props.ghost?.[i] ? "absolute left-0 right-0 h-[2px] bg-amber-300" : "hidden"}
              style={{ bottom: props.ghost?.[i] ? px(props.value(props.ghost[i])) : 0 }}
            />
          </View>
        ))}
      </View>
    </View>
  );
}

function Tile(props: { label: string; value: string; testID?: string; tone?: string }) {
  return (
    <View class="flex-col rounded-(--radius) border border-border bg-card/60 px-3 py-1.5 min-w-[96px]">
      <Text testID={props.testID} class={`text-sm font-bold ${props.tone ?? "text-foreground"}`}>{props.value}</Text>
      <Text class="text-[10px] text-muted-foreground">{props.label}</Text>
    </View>
  );
}

export function LoadRunView() {
  const ws = useWorkspace();
  const loads = useLoadTests();
  const { t } = useI18n();
  const runId = computed(() => {
    const view = ws.mainView();
    return view.kind === "loadrun" ? view.runId : null;
  });
  const stored = signal<LoadRunResult | null>(null);
  const compare = signal<LoadRunResult | null>(null);
  const lastExport = signal<string | null>(null);
  const pane = signal<"steps" | "checks" | "compare">("steps");

  const liveRun = computed(() => {
    const l = loads.live();
    return l && l.runId === runId() ? l : null;
  });
  /** Changes when the run starts, ends or is saved (not with every snapshot). */
  const liveState = computed(() => {
    const l = liveRun();
    return !l ? "none" : l.savedResultId ? "saved" : "live";
  });
  effect(() => {
    const id = runId();
    const state = liveState();
    stored.set(null);
    compare.set(null);
    lastExport.set(null);
    if (state === "live" && untracked(pane) === "compare") pane.set("steps");
    if (!id || state === "live") return;
    void loads.loadResult(id).then((r) => {
      if (runId() === id) stored.set(r);
    });
  });

  const snap = computed(() => liveRun()?.snapshot ?? stored()?.snapshot ?? null);
  const points = computed(() => liveRun()?.points ?? stored()?.points ?? []);
  const isLive = computed(() => Boolean(liveRun() && !liveRun()!.savedResultId));
  const shown = computed(() => series(points(), isLive()));
  const ghost = computed(() => {
    const c = compare();
    return c ? series(c.points, false) : null;
  });
  const name = computed(() => liveRun()?.testName ?? stored()?.summary.testName ?? "");
  const testId = computed(() => liveRun()?.testId ?? stored()?.summary.testId ?? null);
  const lastSecond = computed(() => {
    const p = points();
    return p.length > 0 ? p[p.length - 1] : null;
  });
  const errorPercent = computed(() => {
    const s = snap();
    return s && s.requests > 0 ? Math.round((s.failed / s.requests) * 10000) / 100 : 0;
  });

  const otherRuns = computed(() => {
    const id = testId();
    return loads
      .runs()
      .filter((r) => r.testId === id && r.id !== runId())
      .map((r) => ({ value: r.id, label: `${formatDateTime(r.startedAt)} · ${r.rps} req/s · p95 ${r.p95} ms` }));
  });

  async function exportAs(format: "html" | "json" | "csv"): Promise<void> {
    const result = stored() ?? (runId() ? await loads.loadResult(runId()!) : null);
    if (!result) return;
    const path = await loads.exportResult(result, format);
    lastExport.set(path);
    ws.showToast(path ? `Saved ${format.toUpperCase()} to ${path}` : "There is no exports folder in this session.", path ? "success" : "error");
  }

  const comparison = computed(() => {
    const a = snap();
    const b = compare()?.snapshot;
    if (!a || !b) return [];
    const rows: [string, number, number, string][] = [
      ["Requests", a.requests, b.requests, ""],
      ["Requests per second", a.rps, b.rps, ""],
      ["Failed %", a.requests ? (a.failed / a.requests) * 100 : 0, b.requests ? (b.failed / b.requests) * 100 : 0, "%"],
      ["p50", a.latency.p50, b.latency.p50, " ms"],
      ["p95", a.latency.p95, b.latency.p95, " ms"],
      ["p99", a.latency.p99, b.latency.p99, " ms"],
      ["Max", a.latency.max, b.latency.max, " ms"],
    ];
    return rows.map(([label, x, y, unit]) => {
      const delta = y === 0 ? 0 : ((x - y) / y) * 100;
      return `${label}: ${Math.round(x * 100) / 100}${unit} vs ${Math.round(y * 100) / 100}${unit} (${delta >= 0 ? "+" : ""}${Math.round(delta * 10) / 10}%)`;
    });
  });

  return (
    <View testID="loadrun-view" class="flex-col flex-1 gap-3 p-4 bg-background">
      <View class={snap() ? "flex-col flex-1 gap-3" : "hidden"}>
        <View class="flex-row items-center gap-2">
          <View class="flex-col flex-1">
            <Text testID="loadrun-title" class="text-sm font-bold text-foreground">{name()}</Text>
            <Text testID="loadrun-phase" class="text-[11px] text-muted-foreground">
              {snap()
                ? `${snap()!.phase} · ${Math.round(snap()!.elapsedSec)} of ${Math.round(snap()!.durationSec)} s · ${formatDateTime(snap()!.startedAt)}${snap()!.stopReason ? ` · ${snap()!.stopReason}` : ""}`
                : ""}
            </Text>
          </View>
          <AppButton testID="loadrun-stop" label={t("loadrun.stop")} variant="danger" size="sm" class={isLive() ? "" : "hidden"} onPress={() => loads.stop(true)} />
          <AppButton testID="loadrun-stop-now" label={t("loadrun.stopNow")} variant="ghost" size="sm" class={isLive() ? "" : "hidden"} onPress={() => loads.stop(false)} />
          <AppButton testID="loadrun-export-html" label="HTML" variant="secondary" size="sm" disabled={isLive()} onPress={() => void exportAs("html")} />
          <AppButton testID="loadrun-export-json" label="JSON" variant="secondary" size="sm" disabled={isLive()} onPress={() => void exportAs("json")} />
          <AppButton testID="loadrun-export-csv" label="CSV" variant="secondary" size="sm" disabled={isLive()} onPress={() => void exportAs("csv")} />
          <AppButton testID="loadrun-open-test" label={t("loadrun.testSettings")} variant="ghost" size="sm"
            onPress={() => {
              const id = testId();
              if (id) loads.openTest(id);
            }} />
          <AppButton testID="loadrun-delete" label={t("common.delete")} variant="ghost" size="sm" disabled={isLive()}
            onPress={() => {
              const id = runId();
              if (id) void loads.deleteResult(id);
            }} />
        </View>
        <Text testID="loadrun-export-path" class={lastExport() ? "text-[11px] font-mono text-muted-foreground" : "hidden"}>{lastExport() ?? ""}</Text>

        <View class="flex-row flex-wrap gap-2">
          <Tile label={t("loadrun.requestsSNow")} value={String(lastSecond()?.requests ?? 0)} testID="loadrun-rps-now" />
          <Tile label={t("loadrun.requestsSOverall")} value={String(snap()?.rps ?? 0)} testID="loadrun-rps" />
          <Tile label={t("loadrun.requests")} value={String(snap()?.requests ?? 0)} testID="loadrun-requests" />
          <Tile label={t("loadrun.failed")} value={`${errorPercent()}%`} testID="loadrun-failed" tone={errorPercent() > 0 ? "text-rose-400" : "text-foreground"} />
          <Tile label="p50" value={`${snap()?.latency.p50 ?? 0} ms`} />
          <Tile label="p95" value={`${snap()?.latency.p95 ?? 0} ms`} testID="loadrun-p95" />
          <Tile label="p99" value={`${snap()?.latency.p99 ?? 0} ms`} />
          <Tile label={t("loadrun.activeVus")} value={String(snap()?.activeVus ?? 0)} testID="loadrun-vus" />
          <Tile label={t("loadrun.droppedIterations")} value={String(snap()?.droppedIterations ?? 0)} />
          <Tile label={t("loadrun.received")} value={formatByteSize(snap()?.bytes ?? 0)} />
          <Tile label={t("loadrun.checksFailed")} value={String(snap()?.checksFailed ?? 0)} />
        </View>

        <View class="flex-row gap-2">
          <Chart testID="loadrun-chart-rps" title={t("loadrun.requestsPerSecondFailedInRed")} points={shown()} value={(p) => p.requests}
            part={(p) => p.failed} ghost={ghost()} color="bg-sky-500/80" unit="" />
          <Chart testID="loadrun-chart-latency" title={t("loadrun.p95Latency")} points={shown()} value={(p) => p.p95} ghost={ghost()}
            color="bg-orange-500/80" unit=" ms" />
          <Chart testID="loadrun-chart-vus" title={t("loadrun.activeVus")} points={shown()} value={(p) => p.activeVus} ghost={ghost()}
            color="bg-violet-500/80" unit="" />
        </View>
        <Text testID="loadrun-ghost-legend" class={compare() ? "text-[10px] text-amber-300" : "hidden"}>
          {compare() ? `Amber marks: the run of ${formatDateTime(compare()!.summary.startedAt)}` : ""}
        </Text>

        {/* Tabs: the panes fit without scrolling (wheel scrolling aborts NSH 0.8.1 on macOS 13). */}
        <View class="flex-row items-center gap-1 border-b border-border pb-1">
          <AppButton testID="loadrun-tab-steps" label={t("loadrun.stepsCount", { count: snap()?.steps.length ?? 0 })} size="xs"
            variant={pane() === "steps" ? "primary" : "ghost"} onPress={() => pane.set("steps")} />
          <AppButton testID="loadrun-tab-checks" label={t("loadrun.thresholdsErrors")} size="xs"
            variant={pane() === "checks" ? "primary" : "ghost"} onPress={() => pane.set("checks")} />
          <AppButton testID="loadrun-tab-compare" label={t("loadrun.compare")} size="xs" disabled={isLive()}
            variant={pane() === "compare" ? "primary" : "ghost"} onPress={() => pane.set("compare")} />
        </View>
        <Visible when={pane() === "steps"} testID="loadrun-pane-steps" class="flex-col flex-1">
          <View class="flex-col flex-1 gap-1 rounded-(--radius) border border-border bg-card/40 p-2 self-start">
            <Text class="text-[10px] font-semibold uppercase text-muted-foreground">Steps</Text>
            {STEP_SLOTS.map((i) => (
              <Text class={snap()?.steps[i] ? "text-[11px] font-mono text-foreground" : "hidden"} style={{ numberOfLines: 1 }}>
                {snap()?.steps[i]
                  ? `${snap()!.steps[i].name}: ${snap()!.steps[i].requests} req · ${snap()!.steps[i].failed} failed · p50 ${snap()!.steps[i].latency.p50} · p95 ${snap()!.steps[i].latency.p95} · p99 ${snap()!.steps[i].latency.p99} ms · checks failed ${snap()!.steps[i].checksFailed}`
                  : ""}
              </Text>
            ))}
          </View>
          <Text class={(snap()?.steps.length ?? 0) > STEP_SLOTS.length ? "text-[10px] text-muted-foreground" : "hidden"}>
            {`${Math.max(0, (snap()?.steps.length ?? 0) - STEP_SLOTS.length)} more steps are in the exports.`}
          </Text>
        </Visible>
        <Visible when={pane() === "checks"} testID="loadrun-pane-checks" class="flex-row flex-1 gap-3">
          <View class="flex-col flex-1 gap-2">
            <View class="flex-col gap-1 rounded-(--radius) border border-border bg-card/40 p-2">
              <Text class="text-[10px] font-semibold uppercase text-muted-foreground">Thresholds</Text>
              <Text class={snap()?.thresholds.length ? "hidden" : "text-[11px] text-muted-foreground"}>None</Text>
              {THRESHOLD_SLOTS.map((i) => (
                <Text testID={`loadrun-threshold-${i}`} class={snap()?.thresholds[i] ? (snap()!.thresholds[i].ok ? "text-[11px] text-emerald-400" : "text-[11px] text-rose-400") : "hidden"}>
                  {snap()?.thresholds[i]
                    ? `${snap()!.thresholds[i].ok ? "✓" : "✗"} ${snap()!.thresholds[i].metric}${snap()!.thresholds[i].stepId ? ` (${snap()!.thresholds[i].stepId})` : ""} ${snap()!.thresholds[i].op} ${snap()!.thresholds[i].limit}: ${snap()!.thresholds[i].value === null ? "–" : Math.round(snap()!.thresholds[i].value! * 100) / 100}`
                    : ""}
                </Text>
              ))}
            </View>
            <View class="flex-col gap-1 rounded-(--radius) border border-border bg-card/40 p-2">
              <Text class="text-[10px] font-semibold uppercase text-muted-foreground">Status codes and errors</Text>
              <Text testID="loadrun-status-codes" class="text-[11px] font-mono text-foreground">
                {(snap()?.statusCodes ?? []).map(([c, n]) => `${c}: ${n}`).join(" · ") || "–"}
              </Text>
              <Text testID="loadrun-errors" class={snap()?.errors.length ? "text-[11px] text-rose-400" : "hidden"}>
                {(snap()?.errors ?? [])
                  .map(([kind, n]) => `${kind}: ${n}${ERROR_HINTS[kind] ? ` (${ERROR_HINTS[kind]})` : ""}`)
                  .join("\n")}
              </Text>
              <Text class={(liveRun()?.notes ?? stored()?.notes ?? []).length ? "text-[10px] text-amber-300" : "hidden"}>
                {(liveRun()?.notes ?? stored()?.notes ?? []).join("\n")}
              </Text>
            </View>
          </View>
        </Visible>
        <Visible when={pane() === "compare" && !isLive()} testID="loadrun-pane-compare" class="flex-col flex-1 gap-2 max-w-[720px]">
            <View class="flex-col gap-1 rounded-(--radius) border border-border bg-card/40 p-2">
              <Text class="text-[10px] font-semibold uppercase text-muted-foreground">Compare with</Text>
              <DropdownMenu
                options={otherRuns()}
                value={compare()?.summary.id ?? ""}
                placeholder={otherRuns().length > 0 ? "Another run of this test" : "No other runs"}
                onChange={(id) => void loads.loadResult(id).then((r) => compare.set(r))}
                triggerTestID="loadrun-compare"
                optionTestIDPrefix="loadrun-compare-opt"
              />
              <Text testID="loadrun-comparison" class={comparison().length ? "text-[11px] font-mono text-foreground" : "hidden"}>
                {comparison().join("\n")}
              </Text>
            </View>
        </Visible>
      </View>
      <View class={snap() ? "hidden" : "flex-1"}>
        <EmptyState
          title={isLive() || liveRun() ? "Starting…" : "Result not found"}
          subtitle={isLive() || liveRun() ? "The first numbers arrive within a second." : "It may have been deleted."}
        />
      </View>
    </View>
  );
}
