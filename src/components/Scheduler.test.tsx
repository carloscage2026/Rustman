import { expect, open, test } from "nsh/test";

const APP_ENTRY = "../../App.tsx";
const POST_URL = "https://jsonplaceholder.typicode.com/posts/1";

test("Create a schedule, preview its times, turn it on and run it now", async () => {
  const ok = { status: 200, headers: { "content-type": "application/json" }, body: { id: 1, title: "t" } };
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1440,
    height: 900,
    network: { [`GET ${POST_URL}`]: ok, [`PATCH ${POST_URL}`]: ok, [`DELETE ${POST_URL}`]: ok },
  });

  await app.press("id:sidebar-tab-testing");
  await app.press("id:testing-header-action-schedules");
  expect(app.shows("id:schedule-editor")).toBe(true);
  expect(app.texts()).toContain("Every day at 09:00");
  // Off until it has something to run.
  await app.press("id:schedule-enabled");
  expect(app.texts()).toContain("Choose what the schedule runs first.");

  await app.press("id:schedule-target");
  await app.press("text:Folder · Starter APIs / HTTPBin Echo & Auth / Mutations");

  await app.press("id:schedule-trigger-kind");
  await app.press("id:schedule-trigger-kind-opt-cron");
  await app.clear("id:schedule-cron");
  await app.type("id:schedule-cron", "61 * * * *");
  expect(app.texts()).toContain("minute 61 is out of range (0–59).");
  await app.clear("id:schedule-cron");
  await app.type("id:schedule-cron", "*/30 * * * *");
  expect(app.texts().some((t) => t.startsWith("Next: "))).toBe(true);

  await app.press("id:schedule-trigger-kind");
  await app.press("id:schedule-trigger-kind-opt-interval");
  expect(app.texts()).toContain("Every 15 minutes");

  await app.press("id:schedule-enabled");
  expect(app.texts()).toContain("On");
  expect(app.texts().some((t) => t.startsWith("Next 20"))).toBe(true);
  expect(app.shows("id:testing-schedule-toggle-3 >> text:ON")).toBe(true);

  await app.press("id:schedule-run-now");
  await app.waitUntil(() => app.texts().some((t) => / · last .* passed$/.test(t)));
  expect(app.requests().filter((r) => r.url === POST_URL).length).toBe(3);

  await app.press("id:schedule-open-last");
  expect(app.shows("id:report-view")).toBe(true);
  expect(app.texts().some((t) => t.startsWith("Scheduled run · "))).toBe(true);

  // Settings: keep running in the menu bar, pause all.
  await app.press("id:topbar-settings-btn");
  expect(app.shows("id:settings-scheduling")).toBe(true);
  await app.press("id:settings-pause-schedules");
  expect(app.texts()).toContain("Resume All Schedules");
  expect(app.texts().some((t) => t.endsWith("schedules on · paused"))).toBe(true);
});
