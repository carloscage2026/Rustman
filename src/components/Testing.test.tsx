import { expect, open, test } from "nsh/test";

const APP_ENTRY = "../../App.tsx";
const POST_URL = "https://jsonplaceholder.typicode.com/posts/1";

test("Run checked requests of a collection from its menu and read the report", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1440,
    height: 900,
    network: {
      [`PATCH ${POST_URL}`]: { status: 200, headers: { "content-type": "application/json" }, body: { id: 1 } },
      // "Script & Tests Demo" tests for 200 and an id: both fail.
      [`GET ${POST_URL}`]: { status: 500, headers: { "content-type": "application/json" }, body: {} },
    },
  });

  await app.press("id:col-menu-0");
  await app.press("id:col-action-run");
  expect(app.shows("id:runner-view")).toBe(true);
  expect(app.texts()).toContain("Run Starter APIs");
  // Folders first, depth first: the nested "Mutations" folder leads.
  expect(app.texts()).toContain("Patch Post Title");

  await app.press("id:runner-select-none");
  await app.press("id:runner-req-check-0");
  await app.press("id:runner-req-check-2");
  expect(app.texts()).toContain("Run 2 Requests");

  // Two iterations, but the first failure stops the run.
  await app.clear("id:runner-iterations");
  await app.type("id:runner-iterations", "2");
  await app.press("id:runner-on-failure");
  await app.press("id:runner-on-failure-opt-stopRun");

  await app.press("id:runner-run-btn");
  expect(app.shows("id:report-view")).toBe(true);
  await app.waitUntil(() => app.texts().includes("Run Again"));

  expect(app.requests().filter((r) => r.method === "PATCH").length).toBe(1);
  expect(app.requests().filter((r) => r.method === "GET" && r.url === POST_URL).length).toBe(1);
  expect(app.texts()).toContain("1 passed · 1 failed · 0 errors · 0 skipped · 0/2 tests passed");
  expect(app.texts()).toContain('Stopped after "Script & Tests Demo" failed.');

  await app.press("id:report-filter-failed");
  expect(app.shows("id:report-step-0")).toBe(true);
  expect(app.shows("id:report-step-1")).toBe(false);
  await app.press("id:report-step-0");
  expect(app.texts()).toContain("HTTPBin Echo & Auth / Mutations / Script & Tests Demo");
  expect(app.texts()).toContain("Status code is 200");

  // The run is listed in the Tests section.
  await app.press("id:sidebar-tab-testing");
  expect(app.shows("id:testing-sidebar")).toBe(true);
  expect(app.shows("id:testing-run-5")).toBe(true);
});

test("Create a scenario, add a request with a case variable and an assertion, run it", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1440,
    height: 900,
    network: {
      [`GET ${POST_URL}`]: { status: 200, headers: { "content-type": "application/json" }, body: { id: 1, title: "t" } },
    },
  });

  await app.press("id:sidebar-tab-testing");
  await app.press("id:testing-header-action-scenarios");
  await app.type("id:prompt-input", "Smoke");
  await app.press("id:prompt-submit-btn");
  expect(app.shows("id:scenario-editor")).toBe(true);
  expect(app.texts()).toContain("No steps yet");

  await app.press("id:scenario-add-request-btn");
  await app.type("id:scenario-picker-search", "Get Sample Post");
  await app.press("id:scenario-picker-row-0");
  expect(app.shows("id:scenario-step-0")).toBe(true);
  expect(app.texts()).toContain("1 requests");
  await app.press("id:scenario-add-request-btn");

  // The new step is selected: name it, give it a case variable and an assertion.
  await app.type("id:step-name", "Read post");
  await app.press("id:step-case-var-add");
  await app.type("id:step-case-var-key-0", "postId");
  await app.type("id:step-case-var-value-0", "1");
  await app.press("id:step-checks-assert-add");
  expect(app.texts()).toContain("1 checks · 1 vars");

  await app.press("id:scenario-run-btn");
  expect(app.shows("id:report-view")).toBe(true);
  await app.waitUntil(() => app.texts().includes("Run Again"));
  expect(app.texts()).toContain("1 passed · 0 failed · 0 errors · 0 skipped · 1/1 tests passed");
  expect(app.requests().filter((r) => r.url === POST_URL).length).toBe(1);

  // The scenario is in the sidebar.
  expect(app.shows("id:testing-scenario-1")).toBe(true);
  expect(app.texts()).toContain("Smoke");
});
