import { expect, open, test } from "nsh/test";

const SAMPLE_POSTMAN_COLLECTION = JSON.stringify(
  {
    info: {
      name: "Imported Billing API",
      schema:
        "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    },
    item: [
      {
        name: "Invoices",
        item: [
          {
            name: "List Invoices",
            request: {
              method: "GET",
              url: "https://billing.example.com/v1/invoices",
            },
          },
        ],
      },
    ],
  },
  null,
  2,
);

async function openRustman(network?: Record<string, unknown>) {
  return open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET https://jsonplaceholder.typicode.com/posts/1": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: { id: 1, title: "Rustman Test Post" },
      },
      ...(network ?? {}),
    },
  });
}

test("TopBar: env selector, quick env variables preview popover, Export cURL modal, and theme toggle", async () => {
  const app = await openRustman();

  expect(app.shows("id:top-bar")).toBe(true);
  expect(app.shows("id:topbar-import-btn")).toBe(true);
  expect(app.shows("id:topbar-export-curl-btn")).toBe(true);
  expect(app.shows("id:topbar-env-select")).toBe(true);
  expect(app.shows("id:topbar-env-preview-btn")).toBe(true);
  expect(app.shows("id:topbar-theme-btn")).toBe(true);

  // Quick env variables preview popover opens, shows variables, and masks secrets
  expect(app.shows("id:topbar-env-preview-popover")).toBe(false);
  await app.press("id:topbar-env-preview-btn");
  expect(app.shows("id:topbar-env-preview-popover")).toBe(true);
  const popoverTexts = app.texts();
  expect(popoverTexts.some((t) => t.includes("{{baseUrl}}"))).toBe(true);
  expect(popoverTexts.some((t) => t.includes("••••••••"))).toBe(true);

  // "Manage Environments" jumps to sidebar Environments panel & closes popover
  await app.press("id:topbar-env-preview-manage-btn");
  expect(app.shows("id:topbar-env-preview-popover")).toBe(false);
  expect(app.shows("id:sidebar-panel-environments")).toBe(true);

  // Switch active environment to No Environment via dropdown
  await app.press("id:topbar-env-select");
  await app.press("id:topbar-env-opt-__none__");
  await app.press("id:topbar-env-preview-btn");
  expect(
    app.texts().some((t) => t.includes("No Active Environment")),
  ).toBe(true);
  await app.press("id:topbar-env-preview-close");
  expect(app.shows("id:topbar-env-preview-popover")).toBe(false);

  // Export cURL shortcut -> copies to clipboard & saves to data file
  await app.press("id:topbar-export-curl-btn");
  expect(app.shows("id:export-dialog")).toBe(true);
  const exportedCurl = app.value("id:export-content-input");
  expect(exportedCurl).toContain("curl");
  await app.press("id:export-copy-btn");
  expect(app.clipboard()).toContain("curl");
  await app.press("id:export-save-file-btn");
  await app.waitFor("id:export-saved-banner");
  await app.press("id:export-close-btn");
  expect(app.shows("id:export-dialog")).toBe(false);

  // Dark/Light theme toggle flips button label
  const beforeTheme = app.texts().includes("Light") ? "Light" : "Dark";
  await app.press("id:topbar-theme-btn");
  const expectedAfter = beforeTheme === "Light" ? "Dark" : "Light";
  expect(app.texts()).toContain(expectedAfter);
});

test("Sidebar Collections: default collapsed, nested folder expand/collapse, search filter, create/rename/export/delete via Prompt & Export modals", async () => {
  const app = await openRustman();

  expect(app.shows("id:sidebar-panel-collections")).toBe(true);
  expect(app.texts()).toContain("Starter APIs");

  // Collections and nested folders start collapsed by default
  expect(app.texts()).not.toContain("HTTPBin Echo & Auth");
  expect(app.texts()).not.toContain("Mutations");
  expect(app.texts()).not.toContain("Patch Post Title");
  expect(app.shows("label:Open request Get Sample Post")).toBe(false);

  // Expanding a collection reveals its direct requests and folders (folders still collapsed by default)
  await app.press("label:Toggle collection Starter APIs");
  expect(app.shows("label:Open request Get Sample Post")).toBe(true);
  expect(app.texts()).toContain("HTTPBin Echo & Auth");
  expect(app.texts()).not.toContain("Mutations");
  expect(app.texts()).not.toContain("Patch Post Title");

  // Expanding parent folder reveals nested subfolder (still collapsed by default)
  await app.press("label:Toggle folder HTTPBin Echo & Auth");
  expect(app.texts()).toContain("Mutations");
  expect(app.texts()).not.toContain("Patch Post Title");

  // Expanding nested folder reveals its child request; collapsing hides it again
  await app.press("label:Toggle folder Mutations");
  expect(app.texts()).toContain("Patch Post Title");
  await app.press("label:Toggle folder Mutations");
  expect(app.texts()).not.toContain("Patch Post Title");

  // Collapse HTTPBin Echo & Auth before testing search auto-expand & restore
  await app.press("label:Toggle folder HTTPBin Echo & Auth");
  expect(app.texts()).not.toContain("Bearer Auth Check");

  // Live search filter temporarily expands matching collapsed folders & clear button restores remembered state
  await app.type("id:sidebar-search-input", "Bearer Auth");
  expect(app.texts()).toContain("Bearer Auth Check");
  expect(app.shows("label:Open request Get Sample Post")).toBe(false);
  expect(app.texts()).not.toContain("Create Post (JSON)");
  await app.press("id:sidebar-search-clear");
  expect(app.shows("label:Open request Get Sample Post")).toBe(true);
  expect(app.texts()).toContain("Create Post (JSON)");
  expect(app.texts()).not.toContain("Bearer Auth Check");

  // Create new collection via Prompt modal (including empty-name validation)
  await app.press("id:sidebar-new-collection-btn");
  expect(app.shows("id:prompt-dialog")).toBe(true);
  await app.press("id:prompt-submit-btn");
  expect(app.shows("id:prompt-error")).toBe(true);
  await app.type("id:prompt-input", "Payments Service");
  await app.press("id:prompt-submit-btn");
  expect(app.shows("id:prompt-dialog")).toBe(false);
  expect(app.texts()).toContain("Payments Service");

  // Collection action menu: New Folder via Prompt modal
  await app.press("label:Collection actions for Payments Service");
  expect(app.shows("id:sidebar-action-menu")).toBe(true);
  await app.press("id:col-action-new-folder");
  expect(app.shows("id:prompt-dialog")).toBe(true);
  await app.type("id:prompt-input", "Checkout");
  await app.press("id:prompt-submit-btn");
  expect(app.texts()).toContain("Checkout");

  // Folder action menu: New Subfolder, Add Request, Rename Folder, Delete Folder
  await app.press("label:Folder actions for Checkout");
  await app.press("id:fld-action-new-folder");
  await app.type("id:prompt-input", "Webhooks");
  await app.press("id:prompt-submit-btn");
  expect(app.texts()).toContain("Webhooks");

  await app.press("label:Folder actions for Webhooks");
  await app.press("id:fld-action-new-request");
  expect(app.shows("label:Open request Untitled Request")).toBe(true);

  // Request action menu: Rename, Duplicate, Delete
  await app.press("label:Request actions for Untitled Request");
  await app.press("id:req-action-rename");
  await app.clear("id:prompt-input");
  await app.type("id:prompt-input", "Verify Signature");
  await app.press("id:prompt-submit-btn");
  expect(app.shows("label:Open request Verify Signature")).toBe(true);

  await app.press("label:Request actions for Verify Signature");
  await app.press("id:req-action-duplicate");
  expect(app.shows("label:Open request Verify Signature Copy")).toBe(true);

  await app.press("label:Request actions for Verify Signature Copy");
  await app.press("id:req-action-delete");
  expect(app.shows("label:Open request Verify Signature Copy")).toBe(false);

  // Rename & delete subfolder
  await app.press("label:Folder actions for Webhooks");
  await app.press("id:fld-action-rename");
  await app.clear("id:prompt-input");
  await app.type("id:prompt-input", "Hooks V2");
  await app.press("id:prompt-submit-btn");
  expect(app.texts()).toContain("Hooks V2");

  await app.press("label:Folder actions for Hooks V2");
  await app.press("id:fld-action-delete");
  expect(app.texts()).not.toContain("Hooks V2");

  // Collection action menu: Rename collection via Prompt modal
  await app.press("label:Collection actions for Payments Service");
  await app.press("id:col-action-rename");
  expect(app.shows("id:prompt-dialog")).toBe(true);
  await app.clear("id:prompt-input");
  await app.type("id:prompt-input", "Payments V2");
  await app.press("id:prompt-submit-btn");
  expect(app.texts()).toContain("Payments V2");

  // Collection action menu: Export Postman v2.1 JSON
  await app.press("label:Collection actions for Payments V2");
  await app.press("id:col-action-export");
  expect(app.shows("id:export-dialog")).toBe(true);
  const exportedJson = app.value("id:export-content-input");
  expect(exportedJson).toContain("Payments V2");
  expect(exportedJson).toContain("v2.1.0");
  await app.press("id:export-copy-btn");
  expect(app.clipboard()).toContain("Payments V2");
  await app.press("id:export-close-btn");

  // Collection action menu: Delete collection
  await app.press("label:Collection actions for Payments V2");
  await app.press("id:col-action-delete");
  expect(app.texts()).not.toContain("Payments V2");
});

test("Sidebar History: records sent request, replays on click, deletes individual item & clears history", async () => {
  const app = await openRustman();

  // Send two requests so history has multiple entries
  await app.press("id:request-send-btn");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("Rustman Test Post")),
  );
  await app.press("id:request-send-btn");
  await app.waitUntil(() => app.shows("id:sidebar-tab-history"));

  // Switch to History tab
  await app.press("id:sidebar-tab-history");
  expect(app.shows("id:sidebar-panel-history")).toBe(true);
  expect(app.shows("id:history-list")).toBe(true);
  expect(app.shows("id:history-item-0")).toBe(true);
  expect(app.shows("id:history-item-1")).toBe(true);
  expect(app.texts()).toContain("200");

  // Click history item to replay in a new tab
  await app.press("id:history-item-0");

  // Delete single entry
  await app.press("id:history-del-0");
  expect(app.shows("id:history-item-0")).toBe(true);
  expect(app.shows("id:history-item-1")).toBe(false);

  // Clear remaining history
  await app.press("id:history-clear-btn");
  expect(app.shows("id:history-empty-state")).toBe(true);
});

test("Sidebar Environments: create, rename, activate, edit inline variables with checkbox & secret toggle, delete", async () => {
  const app = await openRustman();

  await app.press("id:sidebar-tab-environments");
  expect(app.shows("id:sidebar-panel-environments")).toBe(true);
  expect(app.texts()).toContain("Starter Env");

  // Create new environment via Prompt modal
  await app.press("id:env-new-btn");
  expect(app.shows("id:prompt-dialog")).toBe(true);
  await app.type("id:prompt-input", "Staging");
  await app.press("id:prompt-submit-btn");
  expect(app.texts()).toContain("Staging");

  // Add variable to Staging (auto-selected on creation)
  await app.press("id:env-add-var-btn");
  expect(app.shows("id:env-var-key-0")).toBe(true);
  await app.type("id:env-var-key-0", "authSecret");
  await app.type("id:env-var-value-0", "top-secret-value");
  expect(app.value("id:env-var-key-0")).toBe("authSecret");
  expect(app.value("id:env-var-value-0")).toBe("top-secret-value");

  // Toggle secret mask on variable ("abc" -> "•••")
  expect(app.texts()).toContain("abc");
  await app.press("id:env-var-secret-0");
  expect(app.texts()).toContain("•••");

  // Toggle enabled checkbox
  await app.press("id:env-var-check-0");
  await app.press("id:env-var-check-0");

  // Activate Staging environment and confirm TopBar env preview reflects it & masks secret
  await app.press("label:Activate Staging");
  await app.press("id:topbar-env-preview-btn");
  expect(app.texts()).toContain("{{authSecret}}");
  expect(app.texts()).toContain("••••••••");
  await app.press("id:topbar-env-preview-close");

  // Delete variable
  await app.press("id:env-var-del-0");
  expect(app.shows("id:env-vars-empty-state")).toBe(true);

  // Rename Staging -> QA via Prompt modal
  await app.press("label:Rename Staging");
  expect(app.shows("id:prompt-dialog")).toBe(true);
  await app.clear("id:prompt-input");
  await app.type("id:prompt-input", "QA Env");
  await app.press("id:prompt-submit-btn");
  expect(app.texts()).toContain("QA Env");

  // Delete QA Env
  await app.press("label:Delete QA Env");
  expect(app.texts()).not.toContain("QA Env");
});

test("Modals: Import cURL, Import Postman JSON paste & Picker.pickFiles (valid + error), and Save Request with collection/folder pickers", async () => {
  const app = await openRustman();

  // 1. Import cURL: empty error -> valid import
  await app.press("id:topbar-import-btn");
  expect(app.shows("id:import-dialog")).toBe(true);
  await app.press("id:import-submit-btn");
  expect(app.shows("id:import-error")).toBe(true);

  await app.type(
    "id:import-curl-input",
    "curl -X POST https://api.example.com/v1/orders -H 'Accept: application/json'",
  );
  await app.press("id:import-submit-btn");
  expect(app.shows("id:import-dialog")).toBe(false);
  expect(app.value("id:request-url-input")).toContain(
    "https://api.example.com/v1/orders",
  );

  // 2. Import Postman v2.1 JSON paste: invalid error -> valid import
  await app.press("id:topbar-import-btn");
  await app.press("id:import-tab-postman");
  await app.type("id:import-postman-input", "{ not valid json");
  await app.press("id:import-submit-btn");
  expect(app.shows("id:import-error")).toBe(true);

  await app.clear("id:import-postman-input");
  await app.type("id:import-postman-input", SAMPLE_POSTMAN_COLLECTION);
  await app.press("id:import-submit-btn");
  expect(app.shows("id:import-dialog")).toBe(false);
  expect(app.texts()).toContain("Imported Billing API");

  // Sidebar Collections header should not render duplicate Migrate / Import buttons (already in TopBar)
  expect(app.shows("id:sidebar-import-postman-btn")).toBe(false);
  expect(app.shows("id:sidebar-migrate-postman-btn")).toBe(false);

  // 3. Import Postman v2.1 via Picker.pickFiles: invalid file -> live error; valid file -> imports
  app.onPick(() => [
    {
      name: "broken.json",
      type: "application/json",
      data: new TextEncoder().encode("{ broken"),
    },
  ]);
  await app.press("id:topbar-import-btn");
  expect(app.shows("id:import-dialog")).toBe(true);
  await app.press("id:import-tab-postman");
  await app.press("id:import-postman-file-btn");
  await app.waitFor("id:import-error");
  expect(app.texts().some((t) => t.includes("broken.json"))).toBe(true);

  const fileCollection = JSON.stringify({
    info: {
      name: "Picked File API",
      schema:
        "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    },
    item: [],
  });
  app.onPick(() => [
    {
      name: "picked.postman_collection.json",
      type: "application/json",
      data: new TextEncoder().encode(fileCollection),
    },
  ]);
  await app.press("id:import-postman-file-btn");
  await app.waitUntil(() => !app.shows("id:import-dialog"));
  expect(app.texts()).toContain("Picked File API");

  // 4. Save Request modal: open on unsaved tab, pick collection & nested folder, save
  await app.press("id:tabbar-new-btn");
  await app.press("id:request-save-btn");
  expect(app.shows("id:save-dialog")).toBe(true);

  // Validation on empty name
  await app.clear("id:save-name-input");
  await app.press("id:save-submit-btn");
  expect(app.shows("id:save-error")).toBe(true);

  // Enter valid name & choose nested folder via Folder dropdown
  await app.type("id:save-name-input", "Saved Health Check");
  await app.press("id:save-folder-select");
  await app.press("text:HTTPBin Echo & Auth / Mutations");
  await app.press("id:save-submit-btn");
  expect(app.shows("id:save-dialog")).toBe(false);
  expect(app.texts()).toContain("Saved Health Check");

  // 5. Save Request modal inline quick-create collection
  await app.press("id:tabbar-new-btn");
  await app.press("id:request-save-btn");
  expect(app.shows("id:save-dialog")).toBe(true);
  await app.press("id:save-new-col-toggle");
  expect(app.shows("id:save-new-col-row")).toBe(true);
  await app.type("id:save-new-col-input", "Quick Created API");
  await app.press("id:save-new-col-create-btn");
  await app.clear("id:save-name-input");
  await app.type("id:save-name-input", "Ping Endpoint");
  await app.press("id:save-submit-btn");
  expect(app.shows("id:save-dialog")).toBe(false);
  expect(app.texts()).toContain("Quick Created API");
  expect(app.texts()).toContain("Ping Endpoint");
});

test("Sidebar Globals & ScopeInspector: edits global vars and collection/folder scripts & collection vars", async () => {
  const app = await openRustman();

  // 1. Open Collection ScopeInspector via collection action menu
  await app.press("id:col-menu-0");
  expect(app.shows("id:sidebar-action-menu")).toBe(true);
  await app.press("id:col-action-scripts");
  expect(app.shows("id:workspace-scope-inspector-pane")).toBe(true);
  expect(app.shows("id:scope-inspector")).toBe(true);

  await app.press("id:scope-script-snippet-pre-log");
  await app.press("id:scope-tab-variables");
  expect(app.shows("id:scope-pane-variables")).toBe(true);
  await app.press("id:col-var-add-btn");
  await app.type("id:col-var-key-1", "myColVar");
  await app.type("id:col-var-value-1", "colValue123");

  // Return to Request view
  await app.press("id:scope-inspector-back-btn");
  expect(app.shows("id:workspace-request-pane")).toBe(true);

  // 2. Edit Globals in Sidebar Environments section
  await app.press("id:sidebar-tab-environments");
  await app.press("id:env-select-globals");
  expect(app.texts()).toContain("Global Variables");
  await app.press("id:env-add-var-btn");
  await app.type("id:env-var-key-0", "globalHost");
  await app.type("id:env-var-value-0", "https://global.example.com");
  expect(app.texts().some((t) => t.includes("Globals: 1"))).toBe(true);
});
