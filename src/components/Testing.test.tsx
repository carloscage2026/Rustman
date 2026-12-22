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
  expect(app.shows("id:testing-run-7")).toBe(true);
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
  // A new scenario opens on the canvas: Start, an empty slot, End.
  expect(app.shows("id:workflow-canvas")).toBe(true);
  expect(app.texts()).toContain("+ Add step");

  await app.type("id:scenario-picker-search", "Get Sample Post");
  await app.press("id:scenario-picker-row-0");
  expect(app.texts()).toContain("1 requests");
  expect(app.texts().filter((t) => t === "Get Sample Post").length > 0).toBe(true);

  // The new step is selected: name it, give it a case variable and an assertion.
  await app.type("id:step-name", "Read post");
  await app.press("id:step-case-var-add");
  await app.type("id:step-case-var-key-0", "postId");
  await app.type("id:step-case-var-value-0", "1");
  await app.press("id:scenario-side-checks");
  await app.press("id:step-checks-assert-add");
  await app.press("id:scenario-view-list");
  expect(app.shows("id:scenario-step-0")).toBe(true);
  expect(app.texts()).toContain("1 checks · 1 vars");

  await app.press("id:scenario-run-btn");
  expect(app.shows("id:report-view")).toBe(true);
  await app.waitUntil(() => app.texts().includes("Run Again"));
  expect(app.texts()).toContain("1 passed · 0 failed · 0 errors · 0 skipped · 1/1 tests passed");
  expect(app.requests().filter((r) => r.url === POST_URL).length).toBe(1);

  // A scenario run's report also shows the flow with each step's results.
  await app.press("id:report-view-canvas");
  expect(app.shows("id:report-view >> id:workflow-canvas")).toBe(true);
  expect(app.shows("id:report-view >> text:✓ 1")).toBe(true);
  await app.press("id:report-view-list");

  // The scenario is in the sidebar.
  expect(app.shows("id:testing-scenario-1")).toBe(true);
  expect(app.texts()).toContain("Smoke");
});

test("Canvas: insert an If block at a + point, fill its Yes branch, drag a step out and undo", async () => {
  const LIST_URL = "https://jsonplaceholder.typicode.com/posts?userId=1";
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1440,
    height: 900,
    network: {
      [`GET ${POST_URL}`]: { status: 200, headers: { "content-type": "application/json" }, body: { id: 1 } },
      [`GET ${LIST_URL}`]: { status: 200, headers: { "content-type": "application/json" }, body: [] },
    },
  });
  await app.press("id:sidebar-tab-testing");
  await app.press("id:testing-header-action-scenarios");
  await app.type("id:prompt-input", "Flow");
  await app.press("id:prompt-submit-btn");

  await app.type("id:scenario-picker-search", "Get Sample Post");
  await app.press("id:scenario-picker-row-0");

  // + after the request → If / Else; its condition always holds.
  await app.press("id:canvas-insert-root:root:1");
  expect(app.shows("id:canvas-insert-menu")).toBe(true);
  await app.press("id:canvas-insert-opt-if");
  // Branch labels are drawn upper case.
  expect(app.texts()).toContain("YES");
  expect(app.texts()).toContain("NO");
  await app.type("id:if-left-0", "1");
  await app.type("id:if-right-0", "1");

  // The Yes branch's empty slot → Request… → pick from the picker.
  await app.press("text:+ Add step >> nth=0");
  await app.press("id:canvas-insert-opt-request");
  expect(app.texts()).toContain("Adds at the + you chose on the canvas.");
  await app.clear("id:scenario-picker-search");
  await app.type("id:scenario-picker-search", "List Posts");
  await app.press("id:scenario-picker-row-0");
  expect(app.texts()).toContain("2 requests");

  await app.press("id:scenario-run-btn");
  await app.waitUntil(() => app.texts().includes("Run Again"));
  expect(app.texts()).toContain("2 passed · 0 failed · 0 errors · 0 skipped · 0/0 tests passed");
  expect(app.requests().some((r) => r.url === LIST_URL)).toBe(true);

  // Back in the editor: drag the Yes branch's request to the top of the flow.
  await app.press("id:sidebar-tab-testing");
  await app.press("id:testing-scenario-1");
  const from = app.layout("id:workflow-canvas >> text:List Posts by User");
  const to = app.layout("id:canvas-insert-root:root:0");
  expect(from === null || to === null).toBe(false);
  await app.drag("id:workflow-canvas >> text:List Posts by User", {
    x: to!.x + to!.width / 2 - (from!.x + from!.width / 2),
    y: to!.y + to!.height / 2 - (from!.y + from!.height / 2),
  });
  await app.press("id:scenario-view-list");
  const row = (i: number, text: string) => app.shows(`id:scenario-step-${i} >> text:${text}`);
  expect(row(0, "List Posts by User")).toBe(true);
  expect(row(1, "Get Sample Post")).toBe(true);
  expect(row(2, "If 1 eq 1")).toBe(true);
  await app.press("id:scenario-undo-btn");
  expect(row(0, "Get Sample Post")).toBe(true);
  expect(row(1, "If 1 eq 1")).toBe(true);
  await app.press("id:scenario-redo-btn");
  expect(row(0, "List Posts by User")).toBe(true);
});
