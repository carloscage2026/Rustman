import { describe, expect, test } from "nsh/test";
import { CryptoJS } from "../engine/cryptoShim";
import { createWorkspaceStore } from "../state/workspace";
import { createMemoryStoreAdapter } from "../storage/adapter";
import { createLegacyTestingRepository } from "../testing/repository";
import { createTestingStore } from "../testing/testingStore";
import type { StartedRun } from "../testing/testingStore";
import type { RunReport } from "../testing/types";
import { createDefaultScenarioSettings, createEmptyTotals } from "../testing/types";
import { createBlankRequestDraft } from "../types/models";
import type { WallClock, WallTime } from "./cron";
import { CronError, describeTrigger, nextRun, nextRuns, parseCron } from "./cron";
import { buildWebhookRequest, dingtalkSign, feishuSign, maskWebhookUrl, shouldNotify, summaryText } from "./notify";
import type { RunSummary } from "./notify";
import { createLegacyScheduleRepository } from "./repository";
import { createSchedulerStore } from "./schedulerStore";
import type { Schedule } from "./types";

// ---------------------------------------------------------------------------
// Clocks
// ---------------------------------------------------------------------------

/** A zone whose UTC offset changes at the given instants (DST without the machine's time zone). */
function zoneClock(initialOffsetMs: number, transitions: { at: number; offsetMs: number }[]): WallClock {
  const offsetAt = (ms: number) => {
    let off = initialOffsetMs;
    for (const t of transitions) if (ms >= t.at) off = t.offsetMs;
    return off;
  };
  const fields = (ms: number): WallTime => {
    const d = new Date(ms + offsetAt(ms));
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      weekday: d.getUTCDay(),
    };
  };
  const same = (a: WallTime, b: Omit<WallTime, "weekday">) =>
    a.year === b.year && a.month === b.month && a.day === b.day && a.hour === b.hour && a.minute === b.minute;
  return {
    fields,
    instant(w) {
      const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute);
      const offsets = [initialOffsetMs, ...transitions.map((t) => t.offsetMs)];
      const valid = offsets.map((off) => asUtc - off).filter((ms) => same(fields(ms), w));
      if (valid.length > 0) return Math.min(...valid);
      // Skipped by the clock: the transition that skipped it.
      const gap = transitions.find((t) => t.at > asUtc - Math.max(...offsets));
      return gap ? gap.at : asUtc - initialOffsetMs;
    },
  };
}

const utc = zoneClock(0, []);
const at = (iso: string) => Date.parse(iso);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16);

describe("cron", () => {
  test("parses lists, ranges, steps and names; explains bad fields", () => {
    const spec = parseCron("*/15 9-17 * * MON-FRI");
    expect([...spec.minutes]).toEqual([0, 15, 30, 45]);
    expect([...spec.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...spec.weekdays]).toEqual([1, 2, 3, 4, 5]);
    expect([...parseCron("0 0 * jan,Jul 7").weekdays]).toEqual([0]);
    expect([...parseCron("5/20 * * * *").minutes]).toEqual([5, 25, 45]);
    const bad = (expr: string) => {
      try {
        parseCron(expr);
        return "";
      } catch (err) {
        expect(err instanceof CronError).toBe(true);
        return (err as Error).message;
      }
    };
    expect(bad("61 * * * *")).toBe("minute 61 is out of range (0–59).");
    expect(bad("* * *")).toContain("five fields");
    expect(bad("5-1 * * * *")).toBe('The range "5-1" goes backwards.');
    expect(bad("* * * * FUNDAY")).toBe('"FUNDAY" is not a valid day of week.');
  });

  test("finds the next runs in wall-clock time", () => {
    // 2026-12-22 is a Tuesday.
    const from = at("2026-12-22T08:07:00Z");
    expect(nextRuns({ kind: "cron", expression: "*/15 9-17 * * MON-FRI" }, from, 3, utc).map(iso)).toEqual([
      "2026-12-22T09:00",
      "2026-12-22T09:15",
      "2026-12-22T09:30",
    ]);
    // Friday 17:45, then Monday 09:00.
    expect(iso(nextRun({ kind: "cron", expression: "*/15 9-17 * * MON-FRI" }, at("2026-12-25T17:45:00Z"), utc)!)).toBe(
      "2026-12-28T09:00",
    );
    // Both day fields restricted: either matches.
    expect(nextRuns({ kind: "cron", expression: "0 0 1 * MON" }, at("2026-12-22T00:00:00Z"), 3, utc).map(iso)).toEqual([
      "2026-12-28T00:00",
      "2027-01-01T00:00",
      "2027-01-04T00:00",
    ]);
    expect(nextRuns({ kind: "interval", everyMinutes: 15 }, from, 2, utc).map(iso)).toEqual([
      "2026-12-22T08:15",
      "2026-12-22T08:30",
    ]);
    expect(nextRuns({ kind: "hourly", minute: 5 }, from, 2, utc).map(iso)).toEqual(["2026-12-22T09:05", "2026-12-22T10:05"]);
    expect(nextRuns({ kind: "daily", time: "07:30", weekdays: [0, 6] }, from, 2, utc).map(iso)).toEqual([
      "2026-12-26T07:30",
      "2026-12-27T07:30",
    ]);
    expect(nextRun({ kind: "cron", expression: "0 0 31 2 *" }, from, utc)).toBe(null);
    expect(describeTrigger({ kind: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] })).toBe("Mon–Fri at 09:00");
    expect(describeTrigger({ kind: "interval", everyMinutes: 30 })).toBe("Every 30 minutes");
  });

  test("daylight saving: a skipped time runs after the jump, a repeated time runs once", () => {
    const hour = 3600_000;
    // +01:00, then +02:00 from 2027-03-28 01:00 UTC (02:00 local jumps to 03:00),
    // then +01:00 again from 2027-10-31 01:00 UTC (03:00 local falls back to 02:00).
    const springAt = at("2027-03-28T01:00:00Z");
    const fallAt = at("2027-10-31T01:00:00Z");
    const zone = zoneClock(hour, [
      { at: springAt, offsetMs: 2 * hour },
      { at: fallAt, offsetMs: hour },
    ]);
    const daily = { kind: "daily" as const, time: "02:30", weekdays: [] };
    // 02:30 does not exist on 2027-03-28: it runs at the jump (03:00 local).
    expect(nextRun(daily, at("2027-03-27T12:00:00Z"), zone)).toBe(springAt);
    // 02:30 happens twice on 2027-10-31: the first one, then the next day's.
    const first = nextRun(daily, at("2027-10-30T12:00:00Z"), zone)!;
    expect(first).toBe(at("2027-10-31T00:30:00Z"));
    expect(nextRun(daily, first, zone)).toBe(at("2027-11-01T01:30:00Z"));
  });
});

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

const summary: RunSummary = {
  scheduleName: "Nightly",
  sourceName: "Shop",
  status: "failed",
  passRate: 80,
  steps: 10,
  failedSteps: 2,
  failures: [{ name: "Auth / Login", message: "expected 500 to equal 200" }],
  durationMs: 12_300,
  startedAt: at("2026-12-22T01:00:00Z"),
  reportId: "run_1",
};

describe("notifications", () => {
  test("when to notify, and what the text says", () => {
    expect(shouldNotify("failure", "failed", "passed")).toBe(true);
    expect(shouldNotify("failure", "passed", "failed")).toBe(false);
    expect(shouldNotify("recovery", "passed", "error")).toBe(true);
    expect(shouldNotify("recovery", "passed", "passed")).toBe(false);
    expect(shouldNotify("always", "missed", null)).toBe(true);
    expect(shouldNotify("never", "failed", null)).toBe(false);
    expect(summaryText(summary)).toBe(
      "Nightly (Shop) failed · 80% passed · 2 of 10 steps failed · 12.3 s\n✗ Auth / Login: expected 500 to equal 200",
    );
  });

  test("webhook presets and signing", () => {
    // RFC 4231 test case 2: the HMAC the signers use.
    expect(CryptoJS.HmacSHA256("what do ya want for nothing?", "Jefe").toString(CryptoJS.enc.Base64)).toBe(
      "W9zBRr9gdU5qBCQmCJV1x1oAPwidJzmDnexYuWTsOEM=",
    );
    const now = 1_766_368_800_123;
    const hook = (preset: "generic" | "feishu" | "dingtalk" | "wecom" | "slack", secret?: string) => ({
      id: "w",
      enabled: true,
      preset,
      url: `https://hooks.test/${preset}?token=t`,
      when: "always" as const,
      ...(secret ? { secret } : {}),
    });
    const feishu = buildWebhookRequest(hook("feishu", "s3cret"), summary, now);
    const feishuBody = JSON.parse(feishu.body);
    expect(feishuBody.msg_type).toBe("text");
    expect(feishuBody.timestamp).toBe("1766368800");
    expect(feishuBody.sign).toBe(feishuSign(1766368800, "s3cret"));
    expect(feishuBody.sign).toBe(CryptoJS.HmacSHA256("", "1766368800\ns3cret").toString(CryptoJS.enc.Base64));

    const ding = buildWebhookRequest(hook("dingtalk", "s3cret"), summary, now);
    expect(ding.url).toBe(
      `https://hooks.test/dingtalk?token=t&timestamp=${now}&sign=${encodeURIComponent(dingtalkSign(now, "s3cret"))}`,
    );
    expect(JSON.parse(ding.body).text.content.startsWith("Rustman · Nightly (Shop) failed")).toBe(true);
    expect(JSON.parse(buildWebhookRequest(hook("wecom"), summary, now).body).msgtype).toBe("text");
    expect(JSON.parse(buildWebhookRequest(hook("slack"), summary, now).body).text).toContain("2 of 10 steps failed");
    const generic = JSON.parse(buildWebhookRequest(hook("generic"), summary, now).body);
    expect(generic.event).toBe("rustman.scheduledRun");
    expect(generic.failures).toEqual(summary.failures);
    expect(maskWebhookUrl("https://open.feishu.cn/open-apis/bot/v2/hook/abcd1234")).toBe("https://open.feishu.cn/…1234");
  });
});

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

function fakeTimers(start: number) {
  let t = start;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => t,
    set(ms: number) {
      t = ms;
    },
    setTimer(fn: () => void, ms: number) {
      seq += 1;
      timers.set(seq, { at: t + ms, fn });
      return seq;
    },
    clearTimer(id: number) {
      timers.delete(id);
    },
    pending: () => timers.size,
  };
}

function report(status: RunReport["status"], startedAt: number, id = `run_${Math.random()}`): RunReport {
  return {
    id,
    sourceKind: "scenario",
    sourceId: "scn1",
    sourceName: "Smoke",
    trigger: "schedule",
    environmentName: null,
    dataFileName: null,
    status,
    startedAt,
    finishedAt: startedAt + 1000,
    iterationCount: 1,
    totals: { ...createEmptyTotals(), steps: 1, passed: status === "passed" ? 1 : 0, failed: status === "failed" ? 1 : 0 },
    settings: createDefaultScenarioSettings(),
  };
}

function harness(start = at("2026-12-22T08:00:00Z")) {
  const clock = fakeTimers(start);
  const runs: { scheduleId: string; resolve: (r: RunReport) => void }[] = [];
  const events: { status: string; reason: string }[] = [];
  const shown: { title: string; body?: string | null }[] = [];
  const posts: { url: string; body: string }[] = [];
  let outcomes: RunReport["status"][] = [];
  const testing = {
    ready: () => true,
    runForSchedule: (req: { scheduleId: string }): StartedRun => {
      let resolve!: (r: RunReport) => void;
      const done = new Promise<RunReport>((r) => (resolve = r));
      const next = outcomes.shift();
      if (next) resolve(report(next, clock.now()));
      else runs.push({ scheduleId: req.scheduleId, resolve });
      return { runId: `run_${runs.length}`, done };
    },
    recordScheduleEvent: async (_req: unknown, status: "missed" | "skipped" | "error", reason: string, when?: number) => {
      events.push({ status, reason });
      return report(status, when ?? clock.now());
    },
    loadSteps: async () => [],
  };
  const toasts: string[] = [];
  const store = createSchedulerStore({
    repository: createLegacyScheduleRepository(createMemoryStoreAdapter()),
    testing,
    workspace: {
      ready: () => true,
      showToast: (text: string) => toasts.push(text),
      openMainView: () => undefined,
      mainView: () => ({ kind: "request" }),
      showRequestView: () => undefined,
    },
    notifications: { show: async (o) => (shown.push(o), true) },
    fetchImpl: () =>
      (async (url: string | URL | Request, init?: RequestInit) => {
        posts.push({ url: String(url), body: String(init?.body ?? "") });
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    prefsAdapter: createMemoryStoreAdapter(),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    sleep: async () => undefined,
    clock: utc,
    skipHydration: true,
  });
  const make = (overrides: Partial<Schedule>) => {
    const s = store.createSchedule({
      name: overrides.name ?? "Nightly",
      target: { kind: "scenario", id: "scn1" },
      trigger: { kind: "interval", everyMinutes: 15 },
      ...overrides,
    });
    expect(store.setEnabled(s.id, true)).toBe(null);
    return store.schedule(s.id)!;
  };
  const flush = async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };
  return {
    clock,
    store,
    runs,
    events,
    shown,
    posts,
    toasts,
    make,
    flush,
    setOutcomes(list: RunReport["status"][]) {
      outcomes = list;
    },
  };
}

describe("scheduler", () => {
  test("runs when due and moves to the next time; a late wake records a miss and can catch up", async () => {
    const h = harness();
    const s = h.make({});
    expect(iso(s.nextRunAt!)).toBe("2026-12-22T08:15");
    await h.store.tick();
    expect(h.runs.length).toBe(0);

    h.clock.set(at("2026-12-22T08:15:30Z"));
    await h.store.tick();
    expect(h.runs.length).toBe(1);
    expect(iso(h.store.schedule(s.id)!.nextRunAt!)).toBe("2026-12-22T08:30");
    h.runs[0].resolve(report("passed", h.clock.now()));
    await h.flush();
    expect(h.store.schedule(s.id)!.lastStatus).toBe("passed");

    // Asleep from 08:30 to 09:10: the 08:30 run is missed; catching up runs once.
    h.store.updateSchedule(s.id, (x) => ({ ...x, catchUp: "runOnce" }));
    h.store.updateSchedule(s.id, (x) => ({ ...x, nextRunAt: at("2026-12-22T08:30:00Z") }));
    const updated = h.store.schedule(s.id)!;
    expect(iso(updated.nextRunAt!)).toBe("2026-12-22T08:30");
    h.clock.set(at("2026-12-22T09:10:00Z"));
    await h.store.tick();
    expect(h.events.map((e) => e.status)).toEqual(["missed"]);
    expect(h.runs.length).toBe(2);
    expect(iso(h.store.schedule(s.id)!.nextRunAt!)).toBe("2026-12-22T09:15");
  });

  test("a turn whose previous run is still going is skipped; at most two runs go at once", async () => {
    const h = harness();
    const a = h.make({ name: "A" });
    h.make({ name: "B" });
    h.make({ name: "C" });
    h.clock.set(at("2026-12-22T08:15:10Z"));
    await h.store.tick();
    expect(h.runs.length).toBe(2);
    expect(h.store.busyIds().length).toBe(3);
    h.runs[0].resolve(report("passed", h.clock.now()));
    await h.flush();
    expect(h.runs.length).toBe(3);

    // At 08:30 B and C are still running: their turns are skipped; A waits for room.
    h.clock.set(at("2026-12-22T08:30:05Z"));
    await h.store.tick();
    const skipped = h.events.filter((e) => e.status === "skipped");
    expect(skipped.length).toBe(2);
    expect(skipped[0].reason).toBe("The previous run of this schedule was still going.");
    expect(h.store.schedule(a.id)!.lastStatus).toBe("passed");
  });

  test("failed runs retry; notifications go out on failure and on recovery", async () => {
    const h = harness();
    const s = h.make({
      retry: { count: 1, delayMs: 10 },
      notify: {
        system: true,
        when: "failure",
        webhooks: [{ id: "w1", enabled: true, preset: "slack", url: "https://hooks.test/slack", when: "recovery" }],
      },
    });
    h.setOutcomes(["failed", "failed"]);
    h.clock.set(at("2026-12-22T08:15:01Z"));
    await h.store.tick();
    await h.flush();
    expect(h.store.schedule(s.id)!.lastStatus).toBe("failed");
    expect(h.shown.length).toBe(1);
    expect(h.shown[0].title).toBe("Rustman · Nightly: failed");
    expect(h.posts.length).toBe(0);

    h.setOutcomes(["failed", "passed"]);
    h.clock.set(at("2026-12-22T08:30:01Z"));
    await h.store.tick();
    await h.flush();
    expect(h.store.schedule(s.id)!.lastStatus).toBe("passed");
    expect(h.shown.length).toBe(1);
    expect(h.posts.length).toBe(1);
    expect(JSON.parse(h.posts[0].body).text).toContain("Nightly (Smoke) passed");
  });

  test("paused schedules do not run; resuming counts from now; bad triggers cannot be enabled", async () => {
    const h = harness();
    const s = h.make({});
    h.store.setPaused(true);
    h.clock.set(at("2026-12-22T09:01:00Z"));
    await h.store.tick();
    expect(h.runs.length).toBe(0);
    h.store.setPaused(false);
    expect(iso(h.store.schedule(s.id)!.nextRunAt!)).toBe("2026-12-22T09:15");
    expect(h.store.nextUp()?.schedule.id).toBe(s.id);

    const bad = h.store.createSchedule({ target: { kind: "scenario", id: "x" }, trigger: { kind: "cron", expression: "61 * * * *" } });
    expect(h.store.setEnabled(bad.id, true)).toBe("minute 61 is out of range (0–59).");
    const noTarget = h.store.createSchedule({});
    expect(h.store.setEnabled(noTarget.id, true)).toBe("Choose what the schedule runs first.");
    h.store.stop();
  });

  test("scheduled runs of a collection use the schedule's settings and are reported as scheduled", async () => {
    const ws = createWorkspaceStore(createMemoryStoreAdapter(), { skipHydration: true });
    const col = ws.createCollection("API");
    ws.addRequestToCollection(col.id, null, createBlankRequestDraft({ name: "Ping", url: "https://api.test/ping" }));
    const calls: string[] = [];
    const testing = createTestingStore({
      repository: createLegacyTestingRepository(createMemoryStoreAdapter()),
      workspace: ws,
      storeAdapter: createMemoryStoreAdapter(),
      openRunSession: async () => ({
        fetchImpl: (async (url: string | URL | Request) => {
          calls.push(String(url));
          return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
        }) as typeof fetch,
        dispose: async () => undefined,
      }),
      skipHydration: true,
    });
    const started = testing.runForSchedule({
      scheduleId: "sch1",
      scheduleName: "Nightly",
      target: { kind: "collection", id: col.id },
      environmentId: null,
    });
    expect("runId" in started).toBe(true);
    const done = await (started as StartedRun).done;
    expect(done.trigger).toBe("schedule");
    expect(done.scheduleId).toBe("sch1");
    expect(done.settings.persistVariables).toBe(false);
    expect(done.settings.cookieMode).toBe("isolated");
    expect(calls).toEqual(["https://api.test/ping"]);
    expect(ws.mainView().kind).toBe("request");

    const missed = await testing.recordScheduleEvent(
      { scheduleId: "sch1", scheduleName: "Nightly", target: { kind: "collection", id: col.id }, environmentId: null },
      "missed",
      "The app was not running.",
    );
    expect(missed.status).toBe("missed");
    expect(testing.recentReports()[0].id).toBe(missed.id);
  });
});
