import { expect, open, test } from "nsh/test";

const SAMPLE_POSTMAN_DUMP = JSON.stringify(
  {
    version: 1,
    collections: [
      {
        id: "col-payments-v1",
        name: "Payments API",
        order: ["req-health"],
        folders: [
          {
            id: "fld-charges",
            name: "Charges",
            order: ["req-create-charge"],
          },
        ],
        requests: [
          {
            id: "req-health",
            name: "Health Check",
            method: "GET",
            url: "https://payments.example.com/health",
          },
          {
            id: "req-create-charge",
            name: "Create Charge",
            method: "POST",
            url: "https://payments.example.com/v1/charges",
            folder: "fld-charges",
            events: [
              {
                listen: "test",
                script: {
                  exec: ["pm.test('ok', () => pm.response.to.have.status(200));"],
                },
              },
            ],
          },
        ],
      },
      {
        id: "col-legacy-v1",
        name: "Legacy Unused API",
        order: ["req-old"],
        folders: [],
        requests: [
          {
            id: "req-old",
            name: "Old Endpoint",
            method: "GET",
            url: "https://legacy.example.com/old",
          },
        ],
      },
    ],
    environments: [
      {
        id: "env-prod",
        name: "Production Env",
        values: [
          { key: "apiHost", value: "https://payments.example.com", enabled: true },
          { key: "apiSecret", value: "shhh", enabled: true, type: "secret" },
        ],
      },
      {
        id: "env-staging",
        name: "Staging Env",
        values: [
          { key: "apiHost", value: "https://staging.example.com", enabled: true },
        ],
      },
    ],
    globals: [
      { key: "orgId", value: "acme-123", enabled: true },
      { key: "region", value: "us-west", enabled: true },
    ],
    history: [
      {
        id: "hist-1",
        method: "GET",
        url: "https://payments.example.com/health",
        name: "Recent Health",
      },
    ],
  },
  null,
  2,
);

const SAMPLE_V21_COLLECTION = JSON.stringify(
  {
    info: {
      name: "Starter APIs",
      schema:
        "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    },
    item: [
      {
        name: "Ping Service",
        request: {
          method: "GET",
          url: "https://ping.example.com/v1/ping",
        },
      },
    ],
  },
  null,
  2,
);

const SAMPLE_ENV_JSON = JSON.stringify(
  {
    name: "Migrated QA",
    _postman_variable_scope: "environment",
    values: [{ key: "qaToken", value: "tok-999", enabled: true }],
  },
  null,
  2,
);

async function openRustman() {
  return open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
  });
}

test("MigrationWizard: opens from TopBar and Import modal Postman tab (not duplicated in Sidebar header)", async () => {
  const app = await openRustman();

  // Duplicate Migrate button is removed from Sidebar Collections header
  expect(app.shows("id:sidebar-migrate-postman-btn")).toBe(false);
  expect(app.shows("id:sidebar-import-postman-btn")).toBe(false);

  // 1. Open from TopBar & close via Cancel
  expect(app.shows("id:migration-wizard-dialog")).toBe(false);
  await app.press("id:topbar-migrate-btn");
  expect(app.shows("id:migration-wizard-dialog")).toBe(true);
  expect(app.shows("id:migration-step-1")).toBe(true);
  await app.press("id:migration-cancel-btn");
  expect(app.shows("id:migration-wizard-dialog")).toBe(false);

  // 2. Open from TopBar & close via dialog X
  await app.press("id:topbar-migrate-btn");
  expect(app.shows("id:migration-wizard-dialog")).toBe(true);
  await app.press("id:migration-wizard-dialog-close");
  expect(app.shows("id:migration-wizard-dialog")).toBe(false);

  // 3. Open from Import modal -> Postman tab -> Migration Wizard link
  await app.press("id:topbar-import-btn");
  expect(app.shows("id:import-dialog")).toBe(true);
  await app.press("id:import-tab-postman");
  await app.press("id:import-open-migration-wizard-btn");
  expect(app.shows("id:import-dialog")).toBe(false);
  expect(app.shows("id:migration-wizard-dialog")).toBe(true);
  await app.press("id:migration-cancel-btn");
  expect(app.shows("id:migration-wizard-dialog")).toBe(false);
});

test("MigrationWizard: full 4-step selective migration from pasted Postman dump with step navigation, options, report, and workspace state update", async () => {
  const app = await openRustman();

  await app.press("id:topbar-migrate-btn");
  expect(app.shows("id:migration-step-1")).toBe(true);

  // Empty & invalid JSON validation
  await app.press("id:migration-scan-paste-btn");
  expect(app.shows("id:migration-source-error")).toBe(true);

  await app.type("id:migration-paste-input", "{ invalid json");
  await app.press("id:migration-scan-paste-btn");
  expect(app.shows("id:migration-source-error")).toBe(true);
  expect(app.shows("id:migration-step-1")).toBe(true);

  // Paste valid Postman dump JSON & scan -> Step 2
  await app.clear("id:migration-paste-input");
  await app.type("id:migration-paste-input", SAMPLE_POSTMAN_DUMP);
  await app.press("id:migration-scan-paste-btn");

  expect(app.shows("id:migration-step-2")).toBe(true);
  expect(app.texts()).toContain("Payments API");
  expect(app.texts()).toContain("Legacy Unused API");
  expect(app.texts()).toContain("Production Env");
  expect(app.texts()).toContain("Staging Env");
  expect(app.shows("id:migration-globals-row")).toBe(true);
  expect(app.shows("id:migration-history-row")).toBe(true);

  // Select None -> Select All -> Uncheck Legacy Unused API and Staging Env
  await app.press("id:migration-select-none-btn");
  await app.press("id:migration-select-all-btn");

  await app.press("label:Toggle collection Legacy Unused API");
  await app.press("label:Toggle environment Staging Env");

  // Toggle globals off and back on, toggle history off and back on
  await app.press("id:migration-globals-check");
  await app.press("id:migration-globals-check");
  await app.press("id:migration-history-check");
  await app.press("id:migration-history-check");

  // Advance to Step 3 (Options)
  await app.press("id:migration-step2-next-btn");
  expect(app.shows("id:migration-step-3")).toBe(true);

  // Jump back to Step 2 via stepper tab, then return to Step 3
  await app.press("id:migration-step-tab-2");
  expect(app.shows("id:migration-step-2")).toBe(true);
  await app.press("id:migration-step2-next-btn");
  expect(app.shows("id:migration-step-3")).toBe(true);

  // Choose conflict strategy & verify preview updates
  await app.press("id:migration-conflict-overwrite");
  expect(
    app.texts().some((t) => t.includes("Overwrite existing")),
  ).toBe(true);
  await app.press("id:migration-conflict-skip");

  // Toggle preserve folder hierarchy off & back on
  await app.press("id:migration-opt-folders");
  expect(app.texts().some((t) => t.includes("Folders: Flattened"))).toBe(true);
  await app.press("id:migration-opt-folders");
  expect(app.texts().some((t) => t.includes("Folders: Nested"))).toBe(true);

  // Start Migration -> Step 4 Report
  await app.press("id:migration-start-btn");
  expect(app.shows("id:migration-step-4")).toBe(true);
  expect(app.texts()).toContain("Payments API");
  expect(app.shows("id:migration-report-active-env")).toBe(true);
  expect(
    app.texts().some((t) => t.includes("Active Env: Production Env")),
  ).toBe(true);

  // Close wizard with Done
  await app.press("id:migration-done-btn");
  expect(app.shows("id:migration-wizard-dialog")).toBe(false);

  // Verify workspace state: Payments API is in sidebar, Legacy Unused API is NOT
  expect(app.texts()).toContain("Payments API");
  expect(app.texts()).not.toContain("Legacy Unused API");

  // Verify Production Env is active in TopBar preview & Staging Env was NOT imported
  await app.press("id:topbar-env-preview-btn");
  expect(app.texts()).toContain("Production Env");
  expect(app.texts()).toContain("{{apiHost}}");
  await app.press("id:topbar-env-preview-close");

  // Verify Globals in Sidebar Envs
  await app.press("id:sidebar-tab-environments");
  expect(app.texts()).toContain("Production Env");
  expect(app.texts()).not.toContain("Staging Env");
  await app.press("id:env-select-globals");
  expect(app.texts().some((t) => t.includes("Globals: 2"))).toBe(true);

  // Verify History in Sidebar History
  await app.press("id:sidebar-tab-history");
  expect(app.shows("id:history-list")).toBe(true);
  expect(app.shows("id:history-item-0")).toBe(true);
});

test("MigrationWizard: multi-file picker with keep-both conflict strategy renames duplicate collection", async () => {
  const app = await openRustman();

  app.onPick(() => [
    {
      name: "starter-duplicate.postman_collection.json",
      type: "application/json",
      data: new TextEncoder().encode(SAMPLE_V21_COLLECTION),
    },
    {
      name: "qa.postman_environment.json",
      type: "application/json",
      data: new TextEncoder().encode(SAMPLE_ENV_JSON),
    },
  ]);

  await app.press("id:topbar-migrate-btn");
  await app.press("id:migration-pick-files-btn");
  await app.waitFor("id:migration-step-2");

  expect(app.texts()).toContain("Starter APIs");
  expect(app.texts()).toContain("Migrated QA");

  await app.press("id:migration-step2-next-btn");
  expect(app.shows("id:migration-step-3")).toBe(true);

  // Select "Keep both with suffix" so duplicate "Starter APIs" is renamed rather than skipped
  await app.press("id:migration-conflict-keep-both");
  await app.press("id:migration-start-btn");

  expect(app.shows("id:migration-step-4")).toBe(true);
  expect(
    app.texts().some((t) => t.toLowerCase().includes("renamed")),
  ).toBe(true);

  await app.press("id:migration-done-btn");
  expect(app.shows("id:migration-wizard-dialog")).toBe(false);
});
