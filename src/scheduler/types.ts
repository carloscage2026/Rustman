/**
 * Schedules: a scenario, collection or folder run at set times, while the
 * app runs (in the menu bar / tray once its window closes).
 */

import type { RunStatus } from "../testing/types";

export type ScheduleTrigger =
  /** Every N minutes, on multiples of N since the Unix epoch (every 15 minutes: :00, :15, :30, :45). */
  | { kind: "interval"; everyMinutes: number }
  /** Every hour at minute M. */
  | { kind: "hourly"; minute: number }
  /** Every day (or the listed weekdays, 0 = Sunday) at HH:MM local time. */
  | { kind: "daily"; time: string; weekdays: number[] }
  /** A five-field cron expression in local time. */
  | { kind: "cron"; expression: string };

export type ScheduleTargetKind = "scenario" | "collection" | "folder";

export interface ScheduleTarget {
  kind: ScheduleTargetKind;
  /** The scenario, collection or folder id. */
  id: string;
  /** The folder's collection. */
  collectionId?: string;
}

export type WebhookPreset = "generic" | "feishu" | "dingtalk" | "wecom" | "slack";
export type NotifyWhen = "failure" | "recovery" | "always" | "never";

export interface WebhookConfig {
  id: string;
  enabled: boolean;
  preset: WebhookPreset;
  /** A secret: shown masked, never logged. */
  url: string;
  /** Feishu / DingTalk signing secret. */
  secret?: string;
  when: Exclude<NotifyWhen, "never">;
}

export interface ScheduleNotify {
  /** A system notification (an in-app notice where the build cannot show them). */
  system: boolean;
  when: NotifyWhen;
  webhooks: WebhookConfig[];
}

export type ScheduleRunStatus = RunStatus | "missed" | "skipped";

export interface Schedule {
  id: string;
  name: string;
  enabled: boolean;
  target: ScheduleTarget | null;
  /** The environment runs use (not the active one); `null`: none. */
  environmentId: string | null;
  trigger: ScheduleTrigger;
  /** What a time missed while the app was not running (or asleep) does. */
  catchUp: "skip" | "runOnce";
  retry: { count: number; delayMs: number };
  notify: ScheduleNotify;
  lastRunAt: number | null;
  lastStatus: ScheduleRunStatus | null;
  lastRunId: string | null;
  nextRunAt: number | null;
  lastWebhookError?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduleRepository {
  listSchedules(): Promise<Schedule[]>;
  upsertSchedule(schedule: Schedule, sortOrder: number): Promise<void>;
  deleteSchedule(scheduleId: string): Promise<void>;
}

export interface SchedulerPreferences {
  /** Keep running in the menu bar / tray when the window closes while schedules are on. */
  keepRunningInTray: boolean;
  /** No schedule runs while paused. */
  paused: boolean;
}

/** A run that waits past this after its time counts as missed (the app slept or was not running). */
export const MISSED_GRACE_MS = 2 * 60 * 1000;
/** Timers are cut into pieces of at most this, then the time is checked again. */
export const MAX_TIMER_MS = 60 * 1000;
export const MAX_SCHEDULED_RUNS_AT_ONCE = 2;
export const MAX_WEBHOOKS = 3;

export function createDefaultSchedule(overrides?: Partial<Schedule>): Schedule {
  const now = Date.now();
  return {
    id: "",
    name: "New schedule",
    enabled: false,
    target: null,
    environmentId: null,
    trigger: { kind: "daily", time: "09:00", weekdays: [] },
    catchUp: "skip",
    retry: { count: 0, delayMs: 60_000 },
    notify: { system: true, when: "failure", webhooks: [] },
    lastRunAt: null,
    lastStatus: null,
    lastRunId: null,
    nextRunAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}
