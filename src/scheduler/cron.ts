/**
 * When schedules run: five-field cron expressions (minute hour day-of-month
 * month day-of-week: lists, ranges, steps, JAN–DEC and SUN–SAT names; when
 * both day fields are restricted either may match, as cron does) and the
 * simpler triggers, in local wall-clock time.
 *
 * Daylight saving time: a wall time the clock skips runs at the first valid
 * instant after it; a wall time that happens twice runs once (the next run
 * is the first wall time after the last one, not the next instant).
 */

import type { ScheduleTrigger } from "./types";

export interface WallTime {
  year: number;
  /** 1–12. */
  month: number;
  day: number;
  hour: number;
  minute: number;
  /** 0 = Sunday. */
  weekday: number;
}

/** Converts between instants and local wall time (a fake one in tests). */
export interface WallClock {
  fields(ms: number): WallTime;
  /** The instant of a wall time; one the clock skips maps to the first valid instant after it. */
  instant(t: Omit<WallTime, "weekday">): number;
}

export const localClock: WallClock = {
  fields(ms) {
    const d = new Date(ms);
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      weekday: d.getDay(),
    };
  },
  instant(t) {
    return new Date(t.year, t.month - 1, t.day, t.hour, t.minute, 0, 0).getTime();
  },
};

export class CronError extends Error {}

export interface CronSpec {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  daysRestricted: boolean;
  weekdaysRestricted: boolean;
}

const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAY_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

interface FieldDef {
  name: string;
  min: number;
  max: number;
  names?: string[];
  /** Value of names[0]. */
  namesFrom?: number;
}

const FIELDS: FieldDef[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTH_NAMES, namesFrom: 1 },
  { name: "day of week", min: 0, max: 7, names: DAY_NAMES, namesFrom: 0 },
];

function parseValue(text: string, def: FieldDef): number {
  const upper = text.toUpperCase();
  if (def.names) {
    const idx = def.names.indexOf(upper);
    if (idx >= 0) return idx + (def.namesFrom ?? 0);
  }
  if (!/^\d+$/.test(text)) throw new CronError(`"${text}" is not a valid ${def.name}.`);
  const n = Number(text);
  if (n < def.min || n > def.max) {
    throw new CronError(`${def.name} ${n} is out of range (${def.min}–${def.max}).`);
  }
  return n;
}

function parseField(text: string, def: FieldDef): { values: Set<number>; restricted: boolean } {
  const values = new Set<number>();
  // As Vixie cron: a field starting with "*" leaves the other day field alone.
  const restricted = !text.startsWith("*") && text !== "?";
  for (const part of text.split(",")) {
    if (!part) throw new CronError(`The ${def.name} field has an empty item.`);
    const [rangeText, stepText] = part.split("/");
    if (part.split("/").length > 2) throw new CronError(`"${part}" has more than one step.`);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new CronError(`"${stepText}" is not a valid step.`);
    let from: number;
    let to: number;
    if (rangeText === "*" || rangeText === "?") {
      from = def.min;
      to = def.max === 7 ? 6 : def.max;
    } else if (rangeText.includes("-")) {
      const [a, b] = rangeText.split("-");
      from = parseValue(a, def);
      to = parseValue(b, def);
      if (from > to) throw new CronError(`The range "${rangeText}" goes backwards.`);
    } else {
      from = parseValue(rangeText, def);
      to = stepText === undefined ? from : def.max === 7 ? 6 : def.max;
    }
    for (let v = from; v <= to; v += step) values.add(def.max === 7 && v === 7 ? 0 : v);
  }
  return { values, restricted };
}

export function parseCron(expression: string): CronSpec {
  const parts = expression.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5) {
    throw new CronError("A cron expression has five fields: minute hour day-of-month month day-of-week.");
  }
  const [minutes, hours, days, months, weekdays] = parts.map((p, i) => parseField(p, FIELDS[i]));
  return {
    minutes: minutes.values,
    hours: hours.values,
    days: days.values,
    months: months.values,
    weekdays: weekdays.values,
    daysRestricted: days.restricted,
    weekdaysRestricted: weekdays.restricted,
  };
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** `HH:MM` → hour and minute, or `null`. */
export function parseTimeOfDay(text: string): { hour: number; minute: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  return hour <= 23 && minute <= 59 ? { hour, minute } : null;
}

/** The cron spec of a trigger (interval triggers have none). */
export function triggerSpec(trigger: ScheduleTrigger): CronSpec | null {
  switch (trigger.kind) {
    case "interval":
      return null;
    case "hourly":
      return parseCron(`${Math.max(0, Math.min(59, Math.floor(trigger.minute)))} * * * *`);
    case "daily": {
      const time = parseTimeOfDay(trigger.time);
      if (!time) throw new CronError(`"${trigger.time}" is not a time (HH:MM).`);
      const days = trigger.weekdays.length > 0 ? [...new Set(trigger.weekdays)].sort().join(",") : "*";
      return parseCron(`${time.minute} ${time.hour} * * ${days}`);
    }
    case "cron":
      return parseCron(trigger.expression);
  }
}

/** Throws a `CronError` saying what is wrong with a trigger, or returns. */
export function validateTrigger(trigger: ScheduleTrigger): void {
  if (trigger.kind === "interval") {
    if (!Number.isInteger(trigger.everyMinutes) || trigger.everyMinutes < 1 || trigger.everyMinutes > 24 * 60) {
      throw new CronError("Run every 1 to 1440 minutes.");
    }
    return;
  }
  triggerSpec(trigger);
}

function compareWall(a: Omit<WallTime, "weekday">, b: Omit<WallTime, "weekday">): number {
  return (
    a.year - b.year || a.month - b.month || a.day - b.day || a.hour - b.hour || a.minute - b.minute
  );
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function weekdayOf(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function dayMatches(spec: CronSpec, year: number, month: number, day: number): boolean {
  const domOk = spec.days.has(day);
  const dowOk = spec.weekdays.has(weekdayOf(year, month, day));
  if (spec.daysRestricted && spec.weekdaysRestricted) return domOk || dowOk;
  if (spec.daysRestricted) return domOk;
  if (spec.weekdaysRestricted) return dowOk;
  return true;
}

/** The first instant after `afterMs` whose wall time matches `spec`, within five years, else `null`. */
export function nextCronRun(spec: CronSpec, afterMs: number, clock: WallClock = localClock): number | null {
  const after = clock.fields(afterMs);
  let year = after.year;
  let month = after.month;
  let day = after.day;
  let firstDay = true;
  for (let i = 0; i < 366 * 5 + 31; i += 1) {
    if (!spec.months.has(month) || day > daysInMonth(year, month)) {
      month += 1;
      if (month > 12) {
        month = 1;
        year += 1;
      }
      day = 1;
      firstDay = false;
      if (year > after.year + 5) return null;
      continue;
    }
    if (dayMatches(spec, year, month, day)) {
      for (let hour = 0; hour < 24; hour += 1) {
        if (!spec.hours.has(hour)) continue;
        if (firstDay && hour < after.hour) continue;
        for (let minute = 0; minute < 60; minute += 1) {
          if (!spec.minutes.has(minute)) continue;
          const wall = { year, month, day, hour, minute };
          // Strictly after the last wall time: a repeated hour runs once.
          if (compareWall(wall, after) <= 0) continue;
          const ms = clock.instant(wall);
          if (ms > afterMs) return ms;
        }
      }
    }
    day += 1;
    firstDay = false;
  }
  return null;
}

/** The next run of a trigger after `afterMs`, or `null` when it never runs. */
export function nextRun(trigger: ScheduleTrigger, afterMs: number, clock: WallClock = localClock): number | null {
  if (trigger.kind === "interval") {
    const step = Math.max(1, Math.floor(trigger.everyMinutes)) * 60_000;
    return (Math.floor(afterMs / step) + 1) * step;
  }
  return nextCronRun(triggerSpec(trigger)!, afterMs, clock);
}

/** The next `count` runs after `fromMs` (fewer when it stops). */
export function nextRuns(
  trigger: ScheduleTrigger,
  fromMs: number,
  count = 5,
  clock: WallClock = localClock,
): number[] {
  const out: number[] = [];
  let at = fromMs;
  for (let i = 0; i < count; i += 1) {
    const next = nextRun(trigger, at, clock);
    if (next === null) break;
    out.push(next);
    at = next;
  }
  return out;
}

const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** A trigger in words ("Every 15 minutes", "Mon–Fri at 09:00"). */
export function describeTrigger(trigger: ScheduleTrigger): string {
  switch (trigger.kind) {
    case "interval":
      return trigger.everyMinutes === 1 ? "Every minute" : `Every ${trigger.everyMinutes} minutes`;
    case "hourly":
      return `Every hour at :${pad(trigger.minute)}`;
    case "daily": {
      const days = [...new Set(trigger.weekdays)].sort();
      if (days.length === 0 || days.length === 7) return `Every day at ${trigger.time}`;
      if (days.join(",") === "1,2,3,4,5") return `Mon–Fri at ${trigger.time}`;
      if (days.join(",") === "0,6") return `Weekends at ${trigger.time}`;
      return `${days.map((d) => WEEKDAY_LABELS[d]).join(", ")} at ${trigger.time}`;
    }
    case "cron":
      return `cron ${trigger.expression.trim()}`;
  }
}

/** `2026-12-22 09:00` in local time. */
export function formatLocalTime(ms: number, clock: WallClock = localClock): string {
  const t = clock.fields(ms);
  return `${t.year}-${pad(t.month)}-${pad(t.day)} ${pad(t.hour)}:${pad(t.minute)}`;
}
