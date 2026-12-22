/**
 * Runs schedules while the app runs. Timers wait at most a minute and then
 * check the clock again (timers drift, and stop while the Mac sleeps); a
 * wake checks at once. A time more than two minutes past counts as missed
 * (recorded, and run once when the schedule catches up). A schedule whose
 * last run is still going skips its turn; at most two scheduled runs go at
 * once, the rest wait in order. Failed runs retry before they count.
 */

import { batch, computed, effect, signal } from "nsh";
import type { RunReport } from "../testing/types";
import type { ScheduledRunRequest, StartedRun, TestingStore } from "../testing/testingStore";
import type { StoreAdapter, WorkspaceStore } from "../types/contracts";
import { createId } from "../types/models";
import type { WallClock } from "./cron";
import { localClock, nextRun, validateTrigger } from "./cron";
import { buildWebhookRequest, shouldNotify, summarizeRun, summaryText, summaryTitle } from "./notify";
import type { RunSummary } from "./notify";
import type {
  Schedule,
  ScheduleRepository,
  ScheduleRunStatus,
  SchedulerPreferences,
} from "./types";
import { MAX_SCHEDULED_RUNS_AT_ONCE, MAX_TIMER_MS, MISSED_GRACE_MS, createDefaultSchedule } from "./types";

export const SCHEDULER_PREFS_KEY = "scheduler-prefs";

export interface NotificationsBridge {
  show(options: { id: string; title: string; body?: string | null }): Promise<boolean>;
}

export interface SchedulerStoreOptions {
  repository: ScheduleRepository;
  testing: Pick<TestingStore, "runForSchedule" | "recordScheduleEvent" | "loadSteps" | "ready">;
  workspace: Pick<WorkspaceStore, "ready" | "showToast" | "openMainView" | "mainView" | "showRequestView">;
  /** The fetch webhooks go through. */
  fetchImpl?: () => typeof fetch;
  notifications?: NotificationsBridge | null;
  prefsAdapter: StoreAdapter;
  /** Wakes from sleep (`wakeCount`). */
  wakeCount?: () => number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => number;
  clearTimer?: (id: number) => void;
  sleep?: (ms: number) => Promise<void>;
  clock?: WallClock;
  skipHydration?: boolean;
}

export interface SchedulerStore {
  ready(): boolean;
  schedules(): Schedule[];
  schedule(scheduleId: string): Schedule | null;
  prefs(): SchedulerPreferences;
  /** Schedules running or waiting their turn. */
  busyIds(): string[];
  /** The next enabled schedule to run (for the tray), or `null`. */
  nextUp(): { schedule: Schedule; at: number } | null;
  createSchedule(overrides?: Partial<Schedule>): Schedule;
  updateSchedule(scheduleId: string, updater: (s: Schedule) => Schedule): void;
  /** Turns a schedule on (from now) or off. Rejects a trigger that does not parse. */
  setEnabled(scheduleId: string, enabled: boolean): string | null;
  deleteSchedule(scheduleId: string): void;
  runNow(scheduleId: string): Promise<RunReport | null>;
  setPaused(paused: boolean): void;
  setKeepRunningInTray(keep: boolean): void;
  openSchedule(scheduleId: string): void;
  /** Checks the clock now (timers and wakes call it). */
  tick(): Promise<void>;
  /** Stops the timers (tests, shutdown). */
  stop(): void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

export function createSchedulerStore(options: SchedulerStoreOptions): SchedulerStore {
  const repo = options.repository;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number);
  const clearTimer = options.clearTimer ?? ((id: number) => clearTimeout(id));
  const sleep = options.sleep ?? defaultSleep;
  const clock = options.clock ?? localClock;
  const ws = options.workspace;
  const testing = options.testing;

  const loaded = signal(Boolean(options.skipHydration));
  const schedules = signal<Schedule[]>([]);
  const prefs = signal<SchedulerPreferences>({ keepRunningInTray: true, paused: false });
  const running = signal<string[]>([]);
  const queued = signal<string[]>([]);
  let timer: number | undefined;
  let stopped = false;
  let ticking = false;

  const byId = computed(() => new Map(schedules().map((s) => [s.id, s])));
  const ready = computed(() => loaded() && ws.ready() && testing.ready());

  function persist(schedule: Schedule): void {
    const index = schedules().findIndex((s) => s.id === schedule.id);
    void repo.upsertSchedule(schedule, Math.max(0, index)).catch((err: unknown) => {
      ws.showToast(`Failed to save the schedule: ${err instanceof Error ? err.message : String(err)}`, "error");
    });
  }

  function replace(scheduleId: string, fn: (s: Schedule) => Schedule, save = true): Schedule | null {
    let updated: Schedule | null = null;
    schedules.update((list) =>
      list.map((s) => {
        if (s.id !== scheduleId) return s;
        updated = { ...fn(s), id: s.id, updatedAt: now() };
        return updated;
      }),
    );
    if (updated && save) persist(updated);
    return updated;
  }

  /** The schedule's next time from `from`, or `null` when it is off or its trigger does not parse. */
  function computeNext(s: Schedule, from: number): number | null {
    if (!s.enabled || !s.target) return null;
    try {
      return nextRun(s.trigger, from, clock);
    } catch {
      return null;
    }
  }

  function requestOf(s: Schedule): ScheduledRunRequest | null {
    if (!s.target) return null;
    return {
      scheduleId: s.id,
      scheduleName: s.name,
      target: { ...s.target },
      environmentId: s.environmentId,
    };
  }

  async function sendNotifications(s: Schedule, summary: RunSummary, previous: ScheduleRunStatus | null): Promise<void> {
    if (s.notify.system && shouldNotify(s.notify.when, summary.status, previous)) {
      let shown = false;
      try {
        shown = (await options.notifications?.show({
          id: summary.reportId ? `run:${summary.reportId}` : `schedule:${s.id}`,
          title: `Rustman · ${summaryTitle(summary)}`,
          body: summaryText(summary).split("\n").slice(0, 4).join("\n"),
        })) ?? false;
      } catch {
        shown = false;
      }
      if (!shown) {
        ws.showToast(summaryText(summary).split("\n")[0], summary.status === "passed" ? "success" : "error");
      }
    }
    const fetchImpl = options.fetchImpl?.();
    const errors: string[] = [];
    for (const hook of s.notify.webhooks) {
      if (!hook.enabled || !hook.url.trim()) continue;
      if (!shouldNotify(hook.when, summary.status, previous)) continue;
      const request = buildWebhookRequest(hook, summary, now());
      try {
        const resp = await (fetchImpl ?? fetch)(request.url, {
          method: "POST",
          headers: request.headers,
          body: request.body,
        });
        if (!resp.ok) errors.push(`${hook.preset} webhook answered ${resp.status}`);
      } catch (err) {
        errors.push(`${hook.preset} webhook failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    replace(s.id, (x) => ({ ...x, lastWebhookError: errors.length > 0 ? errors.join("; ") : null }));
  }

  /** Records what happened to a turn of a schedule and notifies. */
  async function finishTurn(scheduleId: string, report: RunReport): Promise<void> {
    const before = byId().get(scheduleId);
    if (!before) return;
    const previous = before.lastStatus;
    const updated = replace(scheduleId, (s) => ({
      ...s,
      lastRunAt: report.startedAt,
      lastStatus: report.status,
      lastRunId: report.id,
    }));
    if (!updated) return;
    let failedSteps: Awaited<ReturnType<TestingStore["loadSteps"]>> = [];
    if (report.status === "failed" || report.status === "error") {
      try {
        failedSteps = await testing.loadSteps(report.id, { onlyFailed: true, limit: 5 });
      } catch {
        failedSteps = [];
      }
    }
    await sendNotifications(updated, summarizeRun(updated.name, report, failedSteps), previous);
  }

  async function execute(scheduleId: string): Promise<RunReport | null> {
    const s = byId().get(scheduleId);
    const request = s ? requestOf(s) : null;
    if (!s || !request) return null;
    running.update((ids) => [...ids, scheduleId]);
    let report: RunReport | null = null;
    try {
      const attempts = 1 + Math.max(0, Math.min(5, Math.floor(s.retry.count)));
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const started = testing.runForSchedule(request);
        if (!("runId" in started)) {
          report = await testing.recordScheduleEvent(request, started.status, started.error, now());
          break;
        }
        report = await (started as StartedRun).done;
        if (report.status === "passed" || report.status === "cancelled" || attempt === attempts) break;
        await sleep(Math.max(0, s.retry.delayMs));
        if (stopped) break;
      }
    } finally {
      running.update((ids) => ids.filter((id) => id !== scheduleId));
    }
    if (report) await finishTurn(scheduleId, report);
    pump();
    return report;
  }

  /** Starts queued turns while there is room. */
  function pump(): void {
    while (running().length < MAX_SCHEDULED_RUNS_AT_ONCE && queued().length > 0) {
      const [next, ...rest] = queued();
      queued.set(rest);
      void execute(next);
    }
  }

  async function enqueue(scheduleId: string, at: number): Promise<void> {
    const s = byId().get(scheduleId);
    const request = s ? requestOf(s) : null;
    if (!s || !request) return;
    if (running().includes(scheduleId) || queued().includes(scheduleId)) {
      const report = await testing.recordScheduleEvent(
        request,
        "skipped",
        "The previous run of this schedule was still going.",
        at,
      );
      await finishTurn(scheduleId, report);
      return;
    }
    queued.update((ids) => [...ids, scheduleId]);
    pump();
  }

  function armTimer(): void {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
    if (stopped) return;
    const t = now();
    const upcoming = schedules()
      .map((s) => (s.enabled ? s.nextRunAt : null))
      .filter((x): x is number => typeof x === "number");
    const soonest = upcoming.length > 0 ? Math.min(...upcoming) : t + MAX_TIMER_MS;
    const wait = Math.max(250, Math.min(MAX_TIMER_MS, soonest - t));
    timer = setTimer(() => {
      timer = undefined;
      void store.tick();
    }, wait);
  }

  const store: SchedulerStore = {
    ready,
    schedules,
    schedule: (id) => byId().get(id) ?? null,
    prefs,
    busyIds: () => [...running(), ...queued()],

    nextUp() {
      let best: { schedule: Schedule; at: number } | null = null;
      for (const s of schedules()) {
        if (!s.enabled || s.nextRunAt === null) continue;
        if (!best || s.nextRunAt < best.at) best = { schedule: s, at: s.nextRunAt };
      }
      return best;
    },

    createSchedule(overrides) {
      const schedule = createDefaultSchedule({ id: createId("sch"), ...overrides });
      schedules.update((list) => [...list, schedule]);
      persist(schedule);
      return schedule;
    },

    updateSchedule(scheduleId, updater) {
      replace(scheduleId, (s) => {
        const next = updater(s);
        // A changed trigger or target counts from now.
        const nextRunAt = next.enabled ? computeNext(next, now()) : null;
        return { ...next, nextRunAt };
      });
      armTimer();
    },

    setEnabled(scheduleId, enabled) {
      const s = byId().get(scheduleId);
      if (!s) return "The schedule was deleted.";
      if (enabled) {
        if (!s.target) return "Choose what the schedule runs first.";
        try {
          validateTrigger(s.trigger);
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      }
      replace(scheduleId, (x) => ({ ...x, enabled, nextRunAt: enabled ? computeNext({ ...x, enabled }, now()) : null }));
      armTimer();
      return null;
    },

    deleteSchedule(scheduleId) {
      schedules.update((list) => list.filter((s) => s.id !== scheduleId));
      queued.update((ids) => ids.filter((id) => id !== scheduleId));
      void repo.deleteSchedule(scheduleId).catch(() => undefined);
      const view = ws.mainView();
      if (view.kind === "schedule" && view.scheduleId === scheduleId) ws.showRequestView();
      armTimer();
    },

    async runNow(scheduleId) {
      const s = byId().get(scheduleId);
      if (!s || !s.target) return null;
      if (running().includes(scheduleId)) {
        ws.showToast(`"${s.name}" is already running.`, "info");
        return null;
      }
      return execute(scheduleId);
    },

    setPaused(paused) {
      prefs.update((p) => ({ ...p, paused }));
      void options.prefsAdapter.writeJson(SCHEDULER_PREFS_KEY, prefs()).catch(() => undefined);
      if (!paused) {
        // Resuming starts from now: what came due while paused is not run.
        const t = now();
        batch(() => {
          for (const s of schedules()) {
            if (s.enabled) replace(s.id, (x) => ({ ...x, nextRunAt: computeNext(x, t) }));
          }
        });
      }
      armTimer();
    },

    setKeepRunningInTray(keep) {
      prefs.update((p) => ({ ...p, keepRunningInTray: keep }));
      void options.prefsAdapter.writeJson(SCHEDULER_PREFS_KEY, prefs()).catch(() => undefined);
    },

    openSchedule(scheduleId) {
      ws.openMainView({ kind: "schedule", scheduleId });
    },

    async tick() {
      if (ticking || stopped) return;
      ticking = true;
      try {
        if (!ready() || prefs().paused) return;
        const t = now();
        for (const s of schedules()) {
          if (!s.enabled || !s.target || s.nextRunAt === null || s.nextRunAt > t) continue;
          const dueAt = s.nextRunAt;
          const missed = t - dueAt > MISSED_GRACE_MS;
          replace(s.id, (x) => ({ ...x, nextRunAt: computeNext(x, t) }));
          const request = requestOf(s);
          if (missed && request) {
            const report = await testing.recordScheduleEvent(
              request,
              "missed",
              `Missed the run due ${new Date(dueAt).toLocaleString()}: the app was not running or the Mac was asleep.`,
              dueAt,
            );
            await finishTurn(s.id, report);
            if (s.catchUp === "runOnce") await enqueue(s.id, t);
          } else {
            await enqueue(s.id, t);
          }
        }
      } finally {
        ticking = false;
        armTimer();
      }
    },

    stop() {
      stopped = true;
      if (timer !== undefined) clearTimer(timer);
      timer = undefined;
    },
  };

  // A wake checks at once (timers do not run while the Mac sleeps).
  if (options.wakeCount) {
    let lastWake = options.wakeCount();
    effect(() => {
      const count = options.wakeCount!();
      if (count !== lastWake) {
        lastWake = count;
        void store.tick();
      }
    });
  }

  // Start once the workspace, the tests and the schedules are loaded.
  let started = false;
  effect(() => {
    if (!ready() || started) return;
    started = true;
    void store.tick();
  });

  if (!options.skipHydration) {
    void (async () => {
      try {
        const [list, savedPrefs] = await Promise.all([
          repo.listSchedules(),
          options.prefsAdapter.readJson<Partial<SchedulerPreferences>>(SCHEDULER_PREFS_KEY).catch(() => null),
        ]);
        batch(() => {
          schedules.update((current) => [...list, ...current.filter((c) => !list.some((l) => l.id === c.id))]);
          if (savedPrefs) {
            prefs.set({
              keepRunningInTray: savedPrefs.keepRunningInTray !== false,
              paused: savedPrefs.paused === true,
            });
          }
        });
      } catch {
        // Start with none.
      } finally {
        loaded.set(true);
      }
    })();
  }

  return store;
}
