/**
 * A load test's configuration: what it sends, the load model and stages,
 * limits, HTTP options, data, thresholds; a check of what compiles (and what
 * is left out), and a confirmation naming the hosts before it starts.
 *
 * A persistent `<Visible>` pane: rows are fixed slots toggled with `hidden`
 * (macOS 13.7.8 rules).
 */

import { computed, signal, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Checkbox, Input } from "nsh/base";
import { findFolderAncestorPath, flattenRunOrder } from "../../engine/collectionTree";
import { useLoadTests } from "../../loadtest";
import type { LoadStage, LoadTestConfig, LoadThreshold, StartCheck, ThresholdMetric, ThresholdOp } from "../../loadtest";
import { childSlots, useTesting } from "../../testing";
import type { ScenarioStep } from "../../testing";
import { useWorkspace } from "../../types/contracts";
import { useI18n } from "../../i18n";
import type { CollectionFolder } from "../../types/models";
import { createId } from "../../types/models";
import { formatDateTime } from "../testing/ReportView";
import { AppButton, DropdownMenu, EmptyState, Visible } from "../ui";

const STAGE_SLOTS = [0, 1, 2, 3, 4, 5, 6, 7] as const;
const THRESHOLD_SLOTS = [0, 1, 2, 3, 4, 5] as const;
const RUN_SLOTS = [0, 1, 2, 3, 4, 5, 6, 7] as const;
const MONO = "rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground";

const METRICS: { value: ThresholdMetric; label: string }[] = [
  { value: "p95", label: "p95 latency (ms)" },
  { value: "p99", label: "p99 latency (ms)" },
  { value: "p90", label: "p90 latency (ms)" },
  { value: "p50", label: "p50 latency (ms)" },
  { value: "avg", label: "Average latency (ms)" },
  { value: "max", label: "Max latency (ms)" },
  { value: "errorRate", label: "Failed requests (%)" },
  { value: "checks", label: "Checks passed (%)" },
  { value: "rps", label: "Requests per second" },
];
const OPS: { value: ThresholdOp; label: string }[] = [
  { value: "<", label: "<" },
  { value: "<=", label: "≤" },
  { value: ">", label: ">" },
  { value: ">=", label: "≥" },
];

function Label(props: { text: string }) {
  return <Text class="w-[130px] text-[11px] font-medium text-muted-foreground">{props.text}</Text>;
}

function Section(props: { title: string; children: JSX.Element }) {
  return (
    <View class="flex-col gap-2 rounded-(--radius) border border-border bg-card/40 p-3">
      <Text class="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{props.title}</Text>
      {props.children}
    </View>
  );
}

function Toggle(props: { testID: string; checked: boolean; label: string; onChange: (v: boolean) => void }) {
  return (
    <View class="flex-row items-center gap-2">
      <Checkbox
        testID={props.testID}
        checked={props.checked}
        onChange={({ checked }) => props.onChange(checked)}
        accessibilityLabel={props.label}
        indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
        indicator={<Text class={props.checked ? "text-[10px] font-bold text-primary-foreground" : "text-[10px] opacity-0"}>✓</Text>}
      />
      <Text class="text-xs text-foreground">{props.label}</Text>
    </View>
  );
}

function NumberField(props: { testID: string; value: number; min: number; max: number; width?: string; onChange: (n: number) => void }) {
  return (
    <Input
      testID={props.testID}
      value={String(props.value)}
      keyboardType="decimal-pad"
      onChange={({ value }) => {
        const n = Number(value);
        if (value.trim() !== "" && Number.isFinite(n)) props.onChange(Math.max(props.min, Math.min(props.max, n)));
      }}
      class={`${props.width ?? "w-[90px]"} ${MONO}`}
    />
  );
}

function flattenFolders(folders: CollectionFolder[], trail: string[] = []): { id: string; label: string }[] {
  const out: { id: string; label: string }[] = [];
  for (const f of folders) {
    const path = [...trail, f.name];
    out.push({ id: f.id, label: path.join(" / ") });
    out.push(...flattenFolders(f.folders, path));
  }
  return out;
}

export function LoadTestEditor() {
  const ws = useWorkspace();
  const testing = useTesting();
  const loads = useLoadTests();
  const { t } = useI18n();
  const check = signal<StartCheck | null>(null);
  const checkError = signal<string | null>(null);
  const confirming = signal(false);
  const authorized = signal(false);
  const tab = signal<"setup" | "thresholds" | "results">("setup");

  const testId = computed(() => {
    const view = ws.mainView();
    return view.kind === "loadtest" ? view.testId : null;
  });
  const test = computed(() => {
    const id = testId();
    return id ? loads.test(id) : null;
  });

  function update(fn: (t: LoadTestConfig) => LoadTestConfig): void {
    const id = testId();
    if (!id) return;
    loads.updateTest(id, fn);
    check.set(null);
    confirming.set(false);
  }

  const sourceOptions = computed(() => {
    const out: { value: string; label: string }[] = [];
    for (const s of testing.scenarios()) out.push({ value: `scenario:${s.id}`, label: `Scenario · ${s.name}` });
    for (const c of ws.collections()) {
      out.push({ value: `collection:${c.id}`, label: `Collection · ${c.name}` });
      for (const f of flattenFolders(c.folders)) out.push({ value: `folder:${c.id}:${f.id}`, label: `Folder · ${c.name} / ${f.label}` });
    }
    return out;
  });
  const sourceValue = computed(() => {
    const s = test()?.source;
    if (!s) return "";
    if (s.kind === "scenario") return `scenario:${s.scenarioId}`;
    return s.folderId ? `folder:${s.collectionId}:${s.folderId}` : `collection:${s.collectionId}`;
  });
  function setSource(value: string): void {
    const [kind, a, b] = value.split(":");
    update((t) => ({
      ...t,
      source:
        kind === "scenario"
          ? { kind: "scenario", scenarioId: a }
          : { kind: "collection", collectionId: a, folderId: kind === "folder" ? b : null },
    }));
  }

  /** Request steps of the source (threshold targets). */
  const stepOptions = computed(() => {
    const s = test()?.source;
    const out: { value: string; label: string }[] = [{ value: "", label: "All requests" }];
    if (!s) return out;
    if (s.kind === "collection") {
      const col = ws.collections().find((c) => c.id === s.collectionId);
      if (col && (!s.folderId || findFolderAncestorPath(col.folders, s.folderId))) {
        for (const e of flattenRunOrder(col, s.folderId)) out.push({ value: e.item.id, label: e.item.name });
      }
      return out;
    }
    const walk = (steps: ScenarioStep[]) => {
      for (const step of steps) {
        if (step.kind === "request") out.push({ value: step.id, label: step.name || step.ref?.requestId || "Request" });
        for (const slot of childSlots(step)) walk(slot.steps);
      }
    };
    walk(testing.scenario(s.scenarioId)?.steps ?? []);
    return out;
  });

  const stages = () => test()?.stages ?? [];
  const thresholds = () => test()?.thresholds ?? [];
  const peak = computed(() => stages().reduce((m, s) => Math.max(m, s.target), 0));
  const totalSec = computed(() => stages().reduce((n, s) => n + s.durationSec, 0));

  function setStage(i: number, patch: Partial<LoadStage>): void {
    update((t) => ({ ...t, stages: t.stages.map((s, j) => (j === i ? { ...s, ...patch } : s)) }));
  }
  function setThreshold(i: number, patch: Partial<LoadThreshold>): void {
    update((t) => ({ ...t, thresholds: t.thresholds.map((s, j) => (j === i ? { ...s, ...patch } : s)) }));
  }

  async function runCheck(): Promise<StartCheck | null> {
    const id = testId();
    if (!id) return null;
    checkError.set(null);
    try {
      const result = await loads.prepare(id);
      check.set(result);
      return result;
    } catch (err) {
      check.set(null);
      checkError.set(err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  async function askToStart(): Promise<void> {
    const result = await runCheck();
    if (!result || result.problems.length > 0) return;
    authorized.set(false);
    confirming.set(true);
  }

  async function start(): Promise<void> {
    const id = testId();
    const c = check();
    if (!id || !c) return;
    if (c.publicHosts.length > 0 && !authorized()) return;
    confirming.set(false);
    await loads.start(id, c, { authorized: authorized() });
  }

  const pastRuns = computed(() => {
    const id = testId();
    return id ? loads.runs().filter((r) => r.testId === id).slice(0, RUN_SLOTS.length) : [];
  });

  return (
    <View testID="loadtest-editor" class="flex-col flex-1 gap-3 p-4 bg-background">
      <View class={test() ? "flex-col flex-1 gap-3" : "hidden"}>
        {/* Header */}
        <View class="flex-row items-center gap-2">
          <Input
            testID="loadtest-name"
            autoCorrect={false}
            value={test()?.name ?? ""}
            onChange={({ value }) => update((t) => ({ ...t, name: value }))}
            class="flex-1 rounded border border-input bg-card px-2 py-1.5 text-sm font-semibold text-foreground"
          />
          <Text class="text-[11px] text-muted-foreground">
            {`peak ${peak()} ${test()?.model === "arrival" ? "iterations/s" : "VUs"} · ${Math.round(totalSec())} s`}
          </Text>
          <AppButton testID="loadtest-check" label={t("loadtest.check")} variant="secondary" size="sm" onPress={() => void runCheck()} />
          <AppButton
            testID="loadtest-duplicate"
            label={t("common.duplicate")}
            variant="ghost"
            size="sm"
            onPress={() => {
              const id = testId();
              const copy = id ? loads.duplicateTest(id) : null;
              if (copy) loads.openTest(copy.id);
            }}
          />
          <AppButton
            testID="loadtest-delete"
            label={t("common.delete")}
            variant="danger"
            size="sm"
            onPress={() => {
              const id = testId();
              if (id) loads.deleteTest(id);
            }}
          />
          <AppButton
            testID="loadtest-start"
            label={loads.running() ? t("loadtest.aTestIsRunning") : t("loadtest.start")}
            variant="primary"
            size="sm"
            disabled={loads.running() || !test()?.source || !loads.available()}
            onPress={() => void askToStart()}
          />
        </View>
        <Text class={loads.available() ? "hidden" : "text-[11px] text-amber-300"}>
          Load tests need Rustman's native module, which this build does not have.
        </Text>

        {/* Confirmation */}
        <View
          testID="loadtest-confirm"
          class={confirming() && check() ? "flex-col gap-2 rounded-(--radius) border border-amber-500/50 bg-amber-500/10 p-3" : "hidden"}
        >
          <Text class="text-xs font-semibold text-foreground">
            {check()
              ? `Send up to ${check()!.peak} ${test()?.model === "arrival" ? "iterations per second" : "virtual users"} for ${Math.round(totalSec())} s to: ${check()!.compiled.hosts.join(", ")}`
              : ""}
          </Text>
          <View class={check() && check()!.publicHosts.length > 0 ? "flex-row items-center gap-2" : "hidden"}>
            <Checkbox
              testID="loadtest-authorized"
              checked={authorized()}
              onChange={({ checked }) => authorized.set(checked)}
              accessibilityLabel="Authorized"
              indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
              indicator={<Text class={authorized() ? "text-[10px] font-bold text-primary-foreground" : "text-[10px] opacity-0"}>✓</Text>}
            />
            <Text class="flex-1 text-xs text-foreground">
              {check() ? `I am authorized to load test ${check()!.publicHosts.join(", ")}.` : ""}
            </Text>
          </View>
          <View class="flex-row items-center gap-2">
            <AppButton
              testID="loadtest-confirm-start"
              label="Start Load Test"
              variant="primary"
              size="sm"
              disabled={Boolean(check() && check()!.publicHosts.length > 0 && !authorized())}
              onPress={() => void start()}
            />
            <AppButton testID="loadtest-confirm-cancel" label="Cancel" variant="ghost" size="sm" onPress={() => confirming.set(false)} />
          </View>
        </View>

        {/* Check results */}
        <View class={checkError() || (check() && (check()!.problems.length > 0 || check()!.compiled.notes.length > 0)) ? "flex-col gap-1 rounded-(--radius) border border-border bg-card/40 p-3" : "hidden"}>
          <Text testID="loadtest-check-error" class={checkError() ? "text-[11px] text-rose-400" : "hidden"}>{checkError() ?? ""}</Text>
          <Text testID="loadtest-problems" class={check()?.problems.length ? "text-[11px] text-rose-400" : "hidden"}>
            {(check()?.problems ?? []).join(" ")}
          </Text>
          <Text testID="loadtest-notes" class={check()?.compiled.notes.length ? "text-[11px] text-amber-300" : "hidden"}>
            {(check()?.compiled.notes ?? []).join("\n")}
          </Text>
          <Text class={check() ? "text-[11px] text-muted-foreground" : "hidden"}>
            {check() ? `${check()!.compiled.requestSteps.length} requests · hosts ${check()!.compiled.hosts.join(", ")}` : ""}
          </Text>
        </View>

        {/* Tabs: the panes fit without scrolling (wheel scrolling aborts NSH 0.8.1 on macOS 13). */}
        <View class="flex-row items-center gap-1 border-b border-border pb-2">
          <AppButton testID="loadtest-tab-setup" label={t("loadtest.tabSetup")} size="xs" variant={tab() === "setup" ? "primary" : "ghost"}
            onPress={() => tab.set("setup")} />
          <AppButton testID="loadtest-tab-thresholds" label={t("loadtest.tabThresholds", { count: thresholds().length })} size="xs"
            variant={tab() === "thresholds" ? "primary" : "ghost"} onPress={() => tab.set("thresholds")} />
          <AppButton testID="loadtest-tab-results" label={t("loadtest.tabResults", { count: pastRuns().length })} size="xs"
            variant={tab() === "results" ? "primary" : "ghost"} onPress={() => tab.set("results")} />
        </View>
        <Visible when={tab() === "setup"} testID="loadtest-pane-setup" class="flex-row flex-1 gap-3">
          <View class="flex-col flex-1 gap-3">
            <Section title={t("loadtest.whatRuns")}>
              <View class="flex-row items-center gap-2">
                <Label text={t("loadtest.send")} />
                <DropdownMenu
                  options={sourceOptions()}
                  value={sourceValue()}
                  placeholder={t("loadtest.chooseTarget")}
                  onChange={setSource}
                  triggerTestID="loadtest-source"
                  optionTestIDPrefix="loadtest-source-opt"
                  triggerClass="min-w-[320px]"
                />
              </View>
              <View class="flex-row items-center gap-2">
                <Label text={t("loadtest.environment")} />
                <DropdownMenu
                  options={[{ value: "__none__", label: t("loadtest.noEnvironment") }, ...ws.environments().map((e) => ({ value: e.id, label: e.name }))]}
                  value={test()?.environmentId ?? "__none__"}
                  onChange={(v) => update((t) => ({ ...t, environmentId: v === "__none__" ? null : v }))}
                  triggerTestID="loadtest-env"
                  optionTestIDPrefix="loadtest-env-opt"
                />
              </View>
              <View class="flex-row items-center gap-2">
                <Label text={t("loadtest.dataFile")} />
                <DropdownMenu
                  options={[{ value: "__none__", label: t("common.none") }, ...testing.dataFiles().map((f) => ({ value: f.id, label: t("loadtest.dataFileOption", { name: f.name, rows: f.rowCount }) }))]}
                  value={test()?.dataFileId ?? "__none__"}
                  onChange={(v) => update((t) => ({ ...t, dataFileId: v === "__none__" ? null : v }))}
                  triggerTestID="loadtest-data"
                  optionTestIDPrefix="loadtest-data-opt"
                />
                <DropdownMenu
                  options={[
                    { value: "sequential", label: "Rows in order" },
                    { value: "random", label: "Random rows" },
                    { value: "unique", label: "Each row once" },
                  ]}
                  value={test()?.dataMode ?? "sequential"}
                  onChange={(v) => update((t) => ({ ...t, dataMode: v as LoadTestConfig["dataMode"] }))}
                  triggerTestID="loadtest-data-mode"
                  optionTestIDPrefix="loadtest-data-mode-opt"
                />
              </View>
              <Text class="text-[10px] text-muted-foreground">
                Scripts, conditions and parallel blocks are left out; assertions and extractors run per request.
              </Text>
            </Section>

            <Section title="HTTP">
              <View class="flex-row items-center gap-2">
                <Label text="Timeout (ms)" />
                <NumberField testID="loadtest-timeout" value={test()?.http.timeoutMs ?? 30000} min={100} max={600000}
                  onChange={(n) => update((t) => ({ ...t, http: { ...t.http, timeoutMs: Math.round(n) } }))} />
              </View>
              <Toggle testID="loadtest-keep-alive" checked={test()?.http.keepAlive ?? true} label="Keep connections alive"
                onChange={(v) => update((t) => ({ ...t, http: { ...t.http, keepAlive: v } }))} />
              <Text class={test()?.http.keepAlive === false ? "text-[10px] text-amber-300" : "hidden"}>
                Without keep-alive every request opens a connection: at high rates the Mac's ~16,000 local ports can run out.
              </Text>
              <Toggle testID="loadtest-redirects" checked={test()?.http.followRedirects ?? true} label="Follow redirects"
                onChange={(v) => update((t) => ({ ...t, http: { ...t.http, followRedirects: v } }))} />
              <Toggle testID="loadtest-cookies" checked={test()?.http.perVuCookies ?? false} label="A cookie jar per virtual user"
                onChange={(v) => update((t) => ({ ...t, http: { ...t.http, perVuCookies: v } }))} />
            </Section>
          </View>
          <View class="flex-col flex-1 gap-3">
            <Section title="Load">
              <View class="flex-row items-center gap-2">
                <Label text="Model" />
                <AppButton testID="loadtest-model-vus" label="Virtual users" size="xs" variant={test()?.model === "vus" ? "primary" : "ghost"}
                  onPress={() => update((t) => ({ ...t, model: "vus" }))} />
                <AppButton testID="loadtest-model-arrival" label="Arrival rate" size="xs" variant={test()?.model === "arrival" ? "primary" : "ghost"}
                  onPress={() => update((t) => ({ ...t, model: "arrival" }))} />
              </View>
              <Text class="text-[10px] text-muted-foreground">
                {test()?.model === "arrival"
                  ? "Iterations start at the stages' rate whatever the server's speed; latency counts from when each was due."
                  : "Each virtual user loops the requests; targets ramp linearly from the previous stage."}
              </Text>
              {STAGE_SLOTS.map((slot) => (
                <View class={stages()[slot] ? "flex-row items-center gap-2" : "hidden"}>
                  <Label text={`Stage ${slot + 1}`} />
                  <NumberField testID={`loadtest-stage-duration-${slot}`} value={stages()[slot]?.durationSec ?? 0} min={1} max={7200}
                    onChange={(n) => setStage(slot, { durationSec: n })} />
                  <Text class="text-[11px] text-muted-foreground">s to</Text>
                  <NumberField testID={`loadtest-stage-target-${slot}`} value={stages()[slot]?.target ?? 0} min={0} max={100000}
                    onChange={(n) => setStage(slot, { target: Math.round(n) })} />
                  <Text class="text-[11px] text-muted-foreground">{test()?.model === "arrival" ? "per s" : "VUs"}</Text>
                  <View class="flex-1 h-[10px] rounded bg-muted">
                    <View class="h-[10px] rounded bg-sky-500/70"
                      style={{ width: `${peak() > 0 ? Math.round(((stages()[slot]?.target ?? 0) / peak()) * 100) : 0}%` }} />
                  </View>
                  <AppButton testID={`loadtest-stage-remove-${slot}`} label="×" size="xs" variant="ghost"
                    disabled={stages().length <= 1}
                    onPress={() => update((t) => ({ ...t, stages: t.stages.filter((_, i) => i !== slot) }))} />
                </View>
              ))}
              <View class="flex-row">
                <AppButton testID="loadtest-stage-add" label="+ Stage" size="xs" variant="secondary"
                  disabled={stages().length >= STAGE_SLOTS.length}
                  onPress={() => update((t) => ({ ...t, stages: [...t.stages, { durationSec: 30, target: t.stages[t.stages.length - 1]?.target ?? 10 }] }))} />
              </View>
              <View class={test()?.model === "arrival" ? "flex-row items-center gap-2" : "hidden"}>
                <Label text="VUs ready / at most" />
                <NumberField testID="loadtest-pre-vus" value={test()?.preAllocatedVus ?? 10} min={1} max={10000}
                  onChange={(n) => update((t) => ({ ...t, preAllocatedVus: Math.round(n) }))} />
                <NumberField testID="loadtest-max-vus" value={test()?.maxVus ?? 100} min={1} max={10000}
                  onChange={(n) => update((t) => ({ ...t, maxVus: Math.round(n) }))} />
              </View>
              <View class="flex-row items-center gap-2">
                <Label text="Think time (ms)" />
                <NumberField testID="loadtest-think" value={test()?.thinkTimeMs ?? 0} min={0} max={600000}
                  onChange={(n) => update((t) => ({ ...t, thinkTimeMs: Math.round(n) }))} />
                <Label text="Stop after iterations" />
                <NumberField testID="loadtest-max-iterations" value={test()?.maxIterations ?? 0} min={0} max={1e9}
                  onChange={(n) => update((t) => ({ ...t, maxIterations: n > 0 ? Math.round(n) : null }))} />
              </View>
              <View class="flex-row items-center gap-2">
                <Label text="Graceful stop (s)" />
                <NumberField testID="loadtest-graceful" value={test()?.gracefulStopSec ?? 10} min={0} max={30}
                  onChange={(n) => update((t) => ({ ...t, gracefulStopSec: n }))} />
              </View>
            </Section>
          </View>
        </Visible>
        <Visible when={tab() === "thresholds"} testID="loadtest-pane-thresholds" class="flex-col flex-1 gap-3 max-w-[760px]">
            <Section title="Thresholds">
              {THRESHOLD_SLOTS.map((slot) => (
                <View class={thresholds()[slot] ? "flex-col gap-1" : "hidden"}>
                  <View class="flex-row items-center gap-1">
                    <DropdownMenu options={METRICS} value={thresholds()[slot]?.metric ?? "p95"}
                      onChange={(v) => setThreshold(slot, { metric: v as ThresholdMetric })}
                      triggerTestID={`loadtest-threshold-metric-${slot}`} optionTestIDPrefix={`loadtest-threshold-metric-${slot}-opt`} />
                    <DropdownMenu options={OPS} value={thresholds()[slot]?.op ?? "<"}
                      onChange={(v) => setThreshold(slot, { op: v as ThresholdOp })}
                      triggerTestID={`loadtest-threshold-op-${slot}`} optionTestIDPrefix={`loadtest-threshold-op-${slot}-opt`} />
                    <NumberField testID={`loadtest-threshold-value-${slot}`} value={thresholds()[slot]?.value ?? 0} min={0} max={1e9}
                      width="w-[80px]" onChange={(n) => setThreshold(slot, { value: n })} />
                    <AppButton testID={`loadtest-threshold-remove-${slot}`} label="×" size="xs" variant="ghost"
                      onPress={() => update((t) => ({ ...t, thresholds: t.thresholds.filter((_, i) => i !== slot) }))} />
                  </View>
                  <View class="flex-row items-center gap-2">
                    <DropdownMenu options={stepOptions()} value={thresholds()[slot]?.stepId ?? ""}
                      onChange={(v) => setThreshold(slot, { stepId: v || null })}
                      triggerTestID={`loadtest-threshold-step-${slot}`} optionTestIDPrefix={`loadtest-threshold-step-${slot}-opt`} />
                    <Toggle testID={`loadtest-threshold-abort-${slot}`} checked={thresholds()[slot]?.abortOnFail ?? false}
                      label="Stop the test when it fails" onChange={(v) => setThreshold(slot, { abortOnFail: v })} />
                  </View>
                </View>
              ))}
              <View class="flex-row">
                <AppButton testID="loadtest-threshold-add" label="+ Threshold" size="xs" variant="secondary"
                  disabled={thresholds().length >= THRESHOLD_SLOTS.length}
                  onPress={() => update((t) => ({ ...t, thresholds: [...t.thresholds, { id: createId("thr"), metric: "p95", stepId: null, op: "<", value: 500, abortOnFail: false }] }))} />
              </View>
            </Section>
        </Visible>
        <Visible when={tab() === "results"} testID="loadtest-pane-results" class="flex-col flex-1 gap-3 max-w-[760px]">
            <Section title="Results">
              <Text class={pastRuns().length === 0 ? "text-[11px] text-muted-foreground" : "hidden"}>No runs yet.</Text>
              {RUN_SLOTS.map((slot) => (
                <View class={pastRuns()[slot] ? "flex-row items-center gap-2" : "hidden"}>
                  <Text class={pastRuns()[slot]?.thresholdsOk ? "text-[10px] font-bold text-emerald-400" : "text-[10px] font-bold text-rose-400"}>
                    {pastRuns()[slot] ? (pastRuns()[slot].thresholdsOk ? "PASS" : "FAIL") : ""}
                  </Text>
                  <Text class="flex-1 text-[11px] text-foreground">
                    {pastRuns()[slot]
                      ? `${formatDateTime(pastRuns()[slot].startedAt)} · ${pastRuns()[slot].rps} req/s · p95 ${pastRuns()[slot].p95} ms · ${pastRuns()[slot].requests} requests`
                      : ""}
                  </Text>
                  <AppButton testID={`loadtest-run-open-${slot}`} label="Open" size="xs" variant="ghost"
                    onPress={() => {
                      const r = pastRuns()[slot];
                      if (r) loads.openRun(r.id);
                    }} />
                </View>
              ))}
            </Section>
        </Visible>
      </View>

      <View class={test() ? "hidden" : "flex-1"}>
        <EmptyState title="Load test not found" subtitle="It may have been deleted." />
      </View>
    </View>
  );
}
