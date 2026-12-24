/**
 * A schedule's settings: what it runs and in which environment, when (with
 * the next five times), what a missed time and a failure do, and who hears
 * about it. Webhook URLs and secrets are masked inputs.
 *
 * A persistent `<Visible>` pane; rows are fixed slots toggled with
 * `hidden` (macOS 13.7.8 rules).
 */

import { computed, Text, View } from "nsh";
import type { JSX } from "nsh";
import { Checkbox, Input } from "nsh/base";
import { findFolderAncestorPath } from "../../engine/collectionTree";
import { describeTrigger, formatLocalTime, MAX_WEBHOOKS, nextRuns, useScheduler } from "../../scheduler";
import type { NotifyWhen, Schedule, ScheduleTrigger, WebhookConfig, WebhookPreset } from "../../scheduler";
import { useTesting } from "../../testing";
import { useWorkspace } from "../../types/contracts";
import { useI18n } from "../../i18n";
import type { CollectionFolder } from "../../types/models";
import { createId } from "../../types/models";
import { formatDateTime, runStatusClasses } from "../testing/ReportView";
import { AppButton, DropdownMenu, EmptyState } from "../ui";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const WEBHOOK_SLOTS = Array.from({ length: MAX_WEBHOOKS }, (_, i) => i);
const HISTORY_SLOTS = Array.from({ length: 20 }, (_, i) => i);
const INPUT = "rounded border border-input bg-card px-2 py-1 text-xs text-foreground";
const MONO = "rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground";

const TRIGGER_KINDS = [
  { value: "interval", label: "Every few minutes" },
  { value: "hourly", label: "Every hour" },
  { value: "daily", label: "Every day / some weekdays" },
  { value: "cron", label: "Cron expression" },
] as const;

const WHEN_OPTIONS: { value: NotifyWhen; label: string }[] = [
  { value: "failure", label: "When it fails" },
  { value: "recovery", label: "When it passes again" },
  { value: "always", label: "After every run" },
  { value: "never", label: "Never" },
];

const PRESETS: { value: WebhookPreset; label: string }[] = [
  { value: "feishu", label: "Feishu / Lark" },
  { value: "dingtalk", label: "DingTalk" },
  { value: "wecom", label: "WeCom" },
  { value: "slack", label: "Slack" },
  { value: "generic", label: "JSON (any)" },
];

function Label(props: { text: string }) {
  return <Text class="w-[120px] text-[11px] font-medium text-muted-foreground">{props.text}</Text>;
}

function Section(props: { title: string; children: JSX.Element }) {
  return (
    <View class="flex-col gap-2 rounded-(--radius) border border-border bg-card/40 p-3">
      <Text class="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{props.title}</Text>
      {props.children}
    </View>
  );
}

function defaultTrigger(kind: ScheduleTrigger["kind"]): ScheduleTrigger {
  switch (kind) {
    case "interval":
      return { kind, everyMinutes: 15 };
    case "hourly":
      return { kind, minute: 0 };
    case "daily":
      return { kind, time: "09:00", weekdays: [] };
    case "cron":
      return { kind, expression: "0 9 * * MON-FRI" };
  }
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

export function ScheduleEditor() {
  const ws = useWorkspace();
  const testing = useTesting();
  const scheduler = useScheduler();
  const { t } = useI18n();

  const scheduleId = computed(() => {
    const view = ws.mainView();
    return view.kind === "schedule" ? view.scheduleId : null;
  });
  const schedule = computed(() => {
    const id = scheduleId();
    return id ? scheduler.schedule(id) : null;
  });

  function update(fn: (s: Schedule) => Schedule): void {
    const id = scheduleId();
    if (id) scheduler.updateSchedule(id, fn);
  }

  const targetOptions = computed(() => {
    const out: { value: string; label: string }[] = [];
    for (const s of testing.scenarios()) out.push({ value: `scenario:${s.id}`, label: `Scenario · ${s.name}` });
    for (const c of ws.collections()) {
      out.push({ value: `collection:${c.id}`, label: `Collection · ${c.name}` });
      for (const f of flattenFolders(c.folders)) {
        out.push({ value: `folder:${c.id}:${f.id}`, label: `Folder · ${c.name} / ${f.label}` });
      }
    }
    return out;
  });
  const targetValue = computed(() => {
    const t = schedule()?.target;
    if (!t) return "";
    return t.kind === "folder" ? `folder:${t.collectionId}:${t.id}` : `${t.kind}:${t.id}`;
  });
  const targetMissing = computed(() => {
    const t = schedule()?.target;
    if (!t) return false;
    if (t.kind === "scenario") return !testing.scenario(t.id);
    const col = ws.collections().find((c) => c.id === (t.kind === "collection" ? t.id : t.collectionId));
    if (!col) return true;
    return t.kind === "folder" && !findFolderAncestorPath(col.folders, t.id);
  });

  function setTarget(value: string): void {
    const [kind, a, b] = value.split(":");
    if (kind === "scenario") update((s) => ({ ...s, target: { kind: "scenario", id: a } }));
    else if (kind === "collection") update((s) => ({ ...s, target: { kind: "collection", id: a } }));
    else if (kind === "folder") update((s) => ({ ...s, target: { kind: "folder", id: b, collectionId: a } }));
  }

  const preview = computed<{ times: string[]; error: string | null }>(() => {
    const s = schedule();
    if (!s) return { times: [], error: null };
    try {
      const times = nextRuns(s.trigger, Date.now(), 5).map((ms) => formatLocalTime(ms));
      return { times, error: times.length === 0 ? "This trigger never runs." : null };
    } catch (err) {
      return { times: [], error: err instanceof Error ? err.message : String(err) };
    }
  });

  const history = computed(() => {
    const id = scheduleId();
    return id ? testing.recentReports().filter((r) => r.scheduleId === id).slice(0, 20).reverse() : [];
  });

  function setEnabled(enabled: boolean): void {
    const id = scheduleId();
    if (!id) return;
    const problem = scheduler.setEnabled(id, enabled);
    if (problem) ws.showToast(problem, "error");
  }

  function updateHook(index: number, patch: Partial<WebhookConfig>): void {
    update((s) => ({
      ...s,
      notify: { ...s.notify, webhooks: s.notify.webhooks.map((h, i) => (i === index ? { ...h, ...patch } : h)) },
    }));
  }

  const trigger = () => schedule()?.trigger;
  const hooks = () => schedule()?.notify.webhooks ?? [];

  return (
    <View testID="schedule-editor" class="flex-col flex-1 gap-3 p-4 bg-background">
      <View class={schedule() ? "flex-col flex-1 gap-3" : "hidden"}>
        {/* Header */}
        <View class="flex-row items-center gap-2">
          <Input
            testID="schedule-name"
            autoCorrect={false}
            value={schedule()?.name ?? ""}
            onChange={({ value }) => update((s) => ({ ...s, name: value }))}
            class="flex-1 rounded border border-input bg-card px-2 py-1.5 text-sm font-semibold text-foreground"
          />
          <Checkbox
            testID="schedule-enabled"
            checked={schedule()?.enabled ?? false}
            onChange={({ checked }) => setEnabled(checked)}
            accessibilityLabel="Schedule on"
            indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
            indicator={<Text class={schedule()?.enabled ? "text-[10px] font-bold text-primary-foreground" : "text-[10px] opacity-0"}>✓</Text>}
          />
          <Text class="text-xs text-foreground">{schedule()?.enabled ? t("schedule.on") : t("schedule.off")}</Text>
          <AppButton
            testID="schedule-run-now"
            label={t("testing.runNow")}
            variant="primary"
            size="sm"
            disabled={!schedule()?.target || targetMissing() || scheduler.busyIds().includes(scheduleId() ?? "")}
            onPress={() => {
              const id = scheduleId();
              if (id) void scheduler.runNow(id);
            }}
          />
          <AppButton
            testID="schedule-delete"
            label={t("common.delete")}
            variant="danger"
            size="sm"
            onPress={() => {
              const id = scheduleId();
              if (id) scheduler.deleteSchedule(id);
            }}
          />
        </View>

        <View class="flex-row gap-2 items-center">
          <Text testID="schedule-status" class="flex-1 text-[11px] text-muted-foreground">
            {(() => {
              const s = schedule();
              if (!s) return "";
              const next = s.enabled && s.nextRunAt ? `Next ${formatLocalTime(s.nextRunAt)}` : "Off";
              const paused = scheduler.prefs().paused ? " · all schedules paused" : "";
              const last = s.lastRunAt ? ` · last ${formatDateTime(s.lastRunAt)} ${s.lastStatus ?? ""}` : "";
              return `${next}${paused}${last}`;
            })()}
          </Text>
          <AppButton
            testID="schedule-open-last"
            label={t("schedule.openLastReport")}
            variant="ghost"
            size="xs"
            class={schedule()?.lastRunId ? "" : "hidden"}
            onPress={() => {
              const id = schedule()?.lastRunId;
              if (id) testing.openReport(id);
            }}
          />
          <View testID="schedule-history" class="flex-row items-end gap-0.5 h-[18px]">
            {HISTORY_SLOTS.map((slot) => (
              <View
                class={
                  history()[slot]
                    ? `w-[6px] rounded-sm border ${runStatusClasses(history()[slot].status).box}`
                    : "hidden"
                }
                style={{ height: history()[slot] && history()[slot].status === "passed" ? 18 : 10 }}
              />
            ))}
          </View>
        </View>

        <View class="flex-row flex-1 gap-3">
          <View class="flex-col flex-1 gap-3">
            <Section title={t("schedule.whatRuns")}>
              <View class="flex-row items-center gap-2">
                <Label text={t("schedule.run")} />
                <DropdownMenu
                  options={targetOptions()}
                  value={targetValue()}
                  placeholder={t("schedule.chooseAScenarioCollectionOrFolder")}
                  onChange={setTarget}
                  triggerTestID="schedule-target"
                  optionTestIDPrefix="schedule-target-opt"
                  triggerClass="min-w-[320px]"
                />
              </View>
              <Text class={targetMissing() ? "text-[11px] text-rose-400" : "hidden"}>
                {t("schedule.whatThisScheduleRanWasDeleted")}
              </Text>
              <View class="flex-row items-center gap-2">
                <Label text={t("runSettings.environment")} />
                <DropdownMenu
                  options={[{ value: "__none__", label: t("runSettings.noEnvironment") }, ...ws.environments().map((e) => ({ value: e.id, label: e.name }))]}
                  value={schedule()?.environmentId ?? "__none__"}
                  onChange={(v) => update((s) => ({ ...s, environmentId: v === "__none__" ? null : v }))}
                  triggerTestID="schedule-env"
                  optionTestIDPrefix="schedule-env-opt"
                  triggerClass="min-w-[220px]"
                />
              </View>
              <Text class="text-[11px] text-muted-foreground">
                {t("schedule.scheduledRunsKeepVariablesToThemselves")}
              </Text>
            </Section>

            <Section title={t("schedule.when")}>
              <View class="flex-row items-center gap-2">
                <Label text={t("schedule.repeat")} />
                <DropdownMenu
                  options={TRIGGER_KINDS}
                  value={trigger()?.kind ?? "daily"}
                  onChange={(v) => update((s) => ({ ...s, trigger: defaultTrigger(v as ScheduleTrigger["kind"]) }))}
                  triggerTestID="schedule-trigger-kind"
                  optionTestIDPrefix="schedule-trigger-kind-opt"
                  triggerClass="min-w-[220px]"
                />
              </View>
              <View class={trigger()?.kind === "interval" ? "flex-row items-center gap-2" : "hidden"}>
                <Label text="Every (minutes)" />
                <Input
                  testID="schedule-interval"
                  value={trigger()?.kind === "interval" ? String((trigger() as { everyMinutes: number }).everyMinutes) : ""}
                  keyboardType="number-pad"
                  onChange={({ value }) => {
                    const n = Number.parseInt(value, 10);
                    if (Number.isFinite(n)) update((s) => ({ ...s, trigger: { kind: "interval", everyMinutes: Math.max(1, Math.min(1440, n)) } }));
                  }}
                  class={`w-[90px] ${MONO}`}
                />
              </View>
              <View class={trigger()?.kind === "hourly" ? "flex-row items-center gap-2" : "hidden"}>
                <Label text="At minute" />
                <Input
                  testID="schedule-hourly-minute"
                  value={trigger()?.kind === "hourly" ? String((trigger() as { minute: number }).minute) : ""}
                  keyboardType="number-pad"
                  onChange={({ value }) => {
                    const n = Number.parseInt(value, 10);
                    if (Number.isFinite(n)) update((s) => ({ ...s, trigger: { kind: "hourly", minute: Math.max(0, Math.min(59, n)) } }));
                  }}
                  class={`w-[90px] ${MONO}`}
                />
              </View>
              <View class={trigger()?.kind === "daily" ? "flex-col gap-2" : "hidden"}>
                <View class="flex-row items-center gap-2">
                  <Label text="At (HH:MM)" />
                  <Input
                    testID="schedule-daily-time"
                    value={trigger()?.kind === "daily" ? (trigger() as { time: string }).time : ""}
                    onChange={({ value }) =>
                      update((s) => (s.trigger.kind === "daily" ? { ...s, trigger: { ...s.trigger, time: value } } : s))
                    }
                    class={`w-[90px] ${MONO}`}
                  />
                </View>
                <View class="flex-row items-center gap-1">
                  <Label text="On" />
                  {WEEKDAYS.map((name, day) => {
                    const on = () => trigger()?.kind === "daily" && (trigger() as { weekdays: number[] }).weekdays.includes(day);
                    return (
                      <AppButton
                        testID={`schedule-weekday-${day}`}
                        label={name}
                        size="xs"
                        variant={on() ? "primary" : "ghost"}
                        onPress={() =>
                          update((s) => {
                            if (s.trigger.kind !== "daily") return s;
                            const days = s.trigger.weekdays.includes(day)
                              ? s.trigger.weekdays.filter((d) => d !== day)
                              : [...s.trigger.weekdays, day];
                            return { ...s, trigger: { ...s.trigger, weekdays: days } };
                          })
                        }
                      />
                    );
                  })}
                  <Text class="text-[10px] text-muted-foreground">(none: every day)</Text>
                </View>
              </View>
              <View class={trigger()?.kind === "cron" ? "flex-row items-center gap-2" : "hidden"}>
                <Label text="Cron" />
                <Input
                  testID="schedule-cron"
                  value={trigger()?.kind === "cron" ? (trigger() as { expression: string }).expression : ""}
                  placeholder="minute hour day month weekday"
                  autoCapitalize="none"
                  autoCorrect={false}
                  onChange={({ value }) => update((s) => ({ ...s, trigger: { kind: "cron", expression: value } }))}
                  class={`flex-1 ${MONO}`}
                />
              </View>
              <Text testID="schedule-trigger-summary" class="text-[11px] text-foreground">
                {schedule() ? describeTrigger(schedule()!.trigger) : ""}
              </Text>
              <Text testID="schedule-preview-error" class={preview().error ? "text-[11px] text-rose-400" : "hidden"}>
                {preview().error ?? ""}
              </Text>
              <Text testID="schedule-preview" class={preview().times.length > 0 ? "text-[11px] font-mono text-muted-foreground" : "hidden"}>
                {`Next: ${preview().times.join(" · ")}`}
              </Text>
              <View class="flex-row items-center gap-2">
                <Label text="Missed times" />
                <DropdownMenu
                  options={[
                    { value: "skip", label: "Skip them" },
                    { value: "runOnce", label: "Run once when back" },
                  ]}
                  value={schedule()?.catchUp ?? "skip"}
                  onChange={(v) => update((s) => ({ ...s, catchUp: v as Schedule["catchUp"] }))}
                  triggerTestID="schedule-catch-up"
                  optionTestIDPrefix="schedule-catch-up-opt"
                />
              </View>
              <View class="flex-row items-center gap-2">
                <Label text="Retry a failure" />
                <Input
                  testID="schedule-retry-count"
                  value={String(schedule()?.retry.count ?? 0)}
                  keyboardType="number-pad"
                  onChange={({ value }) => {
                    const n = Number.parseInt(value, 10);
                    if (Number.isFinite(n)) update((s) => ({ ...s, retry: { ...s.retry, count: Math.max(0, Math.min(5, n)) } }));
                  }}
                  class={`w-[60px] ${MONO}`}
                />
                <Text class="text-[11px] text-muted-foreground">times, after</Text>
                <Input
                  testID="schedule-retry-delay"
                  value={String(Math.round((schedule()?.retry.delayMs ?? 0) / 1000))}
                  keyboardType="number-pad"
                  onChange={({ value }) => {
                    const n = Number.parseInt(value, 10);
                    if (Number.isFinite(n)) update((s) => ({ ...s, retry: { ...s.retry, delayMs: Math.max(0, Math.min(3600, n)) * 1000 } }));
                  }}
                  class={`w-[70px] ${MONO}`}
                />
                <Text class="text-[11px] text-muted-foreground">seconds</Text>
              </View>
            </Section>
          </View>

          <View class="flex-col w-[480px] gap-3">
            <Section title="Notify">
              <View class="flex-row items-center gap-2">
                <Checkbox
                  testID="schedule-notify-system"
                  checked={schedule()?.notify.system ?? false}
                  onChange={({ checked }) => update((s) => ({ ...s, notify: { ...s.notify, system: checked } }))}
                  accessibilityLabel="System notification"
                  indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
                  indicator={<Text class={schedule()?.notify.system ? "text-[10px] font-bold text-primary-foreground" : "text-[10px] opacity-0"}>✓</Text>}
                />
                <Text class="text-xs text-foreground">System notification</Text>
                <DropdownMenu
                  options={WHEN_OPTIONS}
                  value={schedule()?.notify.when ?? "failure"}
                  onChange={(v) => update((s) => ({ ...s, notify: { ...s.notify, when: v as NotifyWhen } }))}
                  triggerTestID="schedule-notify-when"
                  optionTestIDPrefix="schedule-notify-when-opt"
                />
              </View>
              <Text class="text-[10px] text-muted-foreground">
                Unsigned builds cannot show notifications: Rustman shows them in the app instead.
              </Text>
              {WEBHOOK_SLOTS.map((slot) => (
                <View class={hooks()[slot] ? "flex-col gap-1 rounded border border-border p-2" : "hidden"}>
                  <View class="flex-row items-center gap-1">
                    <Checkbox
                      testID={`schedule-hook-enabled-${slot}`}
                      checked={hooks()[slot]?.enabled ?? false}
                      onChange={({ checked }) => updateHook(slot, { enabled: checked })}
                      accessibilityLabel="Webhook on"
                      indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
                      indicator={<Text class={hooks()[slot]?.enabled ? "text-[10px] font-bold text-primary-foreground" : "text-[10px] opacity-0"}>✓</Text>}
                    />
                    <DropdownMenu
                      options={PRESETS}
                      value={hooks()[slot]?.preset ?? "generic"}
                      onChange={(v) => updateHook(slot, { preset: v as WebhookPreset })}
                      triggerTestID={`schedule-hook-preset-${slot}`}
                      optionTestIDPrefix={`schedule-hook-preset-${slot}-opt`}
                    />
                    <DropdownMenu
                      options={WHEN_OPTIONS.filter((o) => o.value !== "never")}
                      value={hooks()[slot]?.when ?? "failure"}
                      onChange={(v) => updateHook(slot, { when: v as WebhookConfig["when"] })}
                      triggerTestID={`schedule-hook-when-${slot}`}
                      optionTestIDPrefix={`schedule-hook-when-${slot}-opt`}
                    />
                    <View class="flex-1" />
                    <AppButton
                      testID={`schedule-hook-remove-${slot}`}
                      label="Remove"
                      size="xs"
                      variant="ghost"
                      onPress={() =>
                        update((s) => ({ ...s, notify: { ...s.notify, webhooks: s.notify.webhooks.filter((_, i) => i !== slot) } }))
                      }
                    />
                  </View>
                  <Input
                    testID={`schedule-hook-url-${slot}`}
                    value={hooks()[slot]?.url ?? ""}
                    masked
                    placeholder="Webhook URL"
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={({ value }) => updateHook(slot, { url: value })}
                    class={MONO}
                  />
                  <Input
                    testID={`schedule-hook-secret-${slot}`}
                    value={hooks()[slot]?.secret ?? ""}
                    masked
                    placeholder="Signing secret (optional)"
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChange={({ value }) => updateHook(slot, { secret: value })}
                    class={hooks()[slot] && (hooks()[slot].preset === "feishu" || hooks()[slot].preset === "dingtalk") ? MONO : "hidden"}
                  />
                </View>
              ))}
              <View class="flex-row items-center gap-2">
                <AppButton
                  testID="schedule-hook-add"
                  label="+ Webhook"
                  size="xs"
                  variant="secondary"
                  disabled={hooks().length >= MAX_WEBHOOKS}
                  onPress={() =>
                    update((s) => ({
                      ...s,
                      notify: {
                        ...s.notify,
                        webhooks: [
                          ...s.notify.webhooks,
                          { id: createId("hook"), enabled: true, preset: "feishu", url: "", when: "failure" },
                        ],
                      },
                    }))
                  }
                />
                <Text class={schedule()?.lastWebhookError ? "flex-1 text-[10px] text-rose-400" : "hidden"}>
                  {schedule()?.lastWebhookError ?? ""}
                </Text>
              </View>
              <Text class="text-[10px] text-muted-foreground">
                Messages say the schedule, pass rate, the first failed steps and the time; never bodies or secrets.
              </Text>
            </Section>
          </View>
        </View>
      </View>

      <View class={schedule() ? "hidden" : "flex-1"}>
        <EmptyState title="Schedule not found" subtitle="It may have been deleted." />
      </View>
    </View>
  );
}
