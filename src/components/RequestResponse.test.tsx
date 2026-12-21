import { expect, open, test } from "nsh/test";

const APP_ENTRY = "../../App.tsx";

test("TabBar: creates, renames, duplicates, switches, and closes tabs", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
  });

  expect(app.shows("id:tab-bar")).toBe(true);
  expect(app.shows("id:tab-item-0")).toBe(true);

  // Open a fresh tab
  await app.press("id:tabbar-new-btn");
  expect(app.shows("id:tab-item-1")).toBe(true);
  expect(app.shows("id:res-state-empty")).toBe(true);

  // Rename active tab inline and verify dirty dot appears
  await app.clear("id:request-name-input");
  await app.type("id:request-name-input", "List Users");
  expect(app.texts()).toContain("List Users");
  expect(app.shows("id:tab-dirty-1")).toBe(true);

  // Duplicate active tab -> creates tab 2 with "List Users Copy"
  await app.press("id:tabbar-duplicate-btn");
  expect(app.shows("id:tab-item-2")).toBe(true);
  expect(app.texts()).toContain("List Users Copy");

  // Switch back to tab 1
  await app.press("id:tab-select-1");
  expect(app.value("id:request-name-input")).toBe("List Users");

  // Close duplicated tab 2
  await app.press("id:tab-close-2");
  expect(app.shows("id:tab-item-2")).toBe(false);
  expect(app.shows("id:tab-item-1")).toBe(true);
});

test("RequestBuilder: method select, live variable URL preview, and bidirectional Params sync", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
  });

  // Start on a clean tab
  await app.press("id:tabbar-new-btn");
  expect(app.shows("id:request-resolved-bar")).toBe(false);

  // Switch HTTP method via DropdownMenu
  await app.press("id:request-method-select");
  await app.press("id:request-method-opt-POST");
  await app.press("id:request-method-select");
  await app.press("id:request-method-opt-PATCH");

  // Unresolved variable preview warning (preserves exact variable casing)
  await app.type("id:request-url-input", "{{missingHost}}/v1/orders");
  expect(app.shows("id:request-resolved-bar")).toBe(true);
  expect(
    app.texts().some((t) => t.includes("Unresolved: missingHost")),
  ).toBe(true);

  // Resolved variable preview using active environment's {{baseUrl}}
  await app.clear("id:request-url-input");
  await app.type("id:request-url-input", "{{baseUrl}}/posts/1");
  expect(app.shows("id:request-resolved-bar")).toBe(true);
  expect(app.texts()).toContain("Resolved");
  expect(
    app.texts().some((t) => t.includes("https://") && t.includes("/posts/1")),
  ).toBe(true);

  // Literal URL with query params hides variable bar and syncs to Params table
  await app.clear("id:request-url-input");
  await app.type("id:request-url-input", "https://api.example.com/items?page=2&limit=10");
  expect(app.shows("id:request-resolved-bar")).toBe(false);
  expect(app.value("id:params-key-0")).toBe("page");
  expect(app.value("id:params-value-0")).toBe("2");
  expect(app.value("id:params-key-1")).toBe("limit");
  expect(app.value("id:params-value-1")).toBe("10");

  // Add a 3rd param via table -> syncs back into URL input
  await app.press("id:params-add");
  await app.type("id:params-key-2", "sort");
  await app.type("id:params-value-2", "desc");
  expect(app.value("id:request-url-input")).toContain("sort=desc");
});

test("RequestBuilder: Auth types, secret visibility toggle, and Headers presets", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
  });

  await app.press("id:tabbar-new-btn");

  // Auth tab: default No Auth
  await app.press("id:req-tab-auth");
  expect(app.shows("id:auth-pane-none")).toBe(true);
  expect(app.shows("id:auth-secret-toggle")).toBe(false);

  // Bearer Token
  await app.press("id:auth-type-select");
  await app.press("id:auth-type-opt-bearer");
  expect(app.shows("id:auth-pane-bearer")).toBe(true);
  expect(app.shows("id:req-tab-auth-badge")).toBe(true);
  expect(app.texts()).toContain("Bearer");
  await app.type("id:auth-bearer-token", "tok_secret_123");
  expect(app.value("id:auth-bearer-token")).toBe("tok_secret_123");

  // Toggle secret masking button label
  expect(app.texts()).toContain("Show Secret");
  await app.press("id:auth-secret-toggle");
  expect(app.texts()).toContain("Hide Secret");

  // Basic Auth
  await app.press("id:auth-type-select");
  await app.press("id:auth-type-opt-basic");
  expect(app.shows("id:auth-pane-basic")).toBe(true);
  await app.type("id:auth-basic-username", "alice");
  await app.type("id:auth-basic-password", "s3cr3t");
  expect(app.value("id:auth-basic-username")).toBe("alice");
  expect(app.value("id:auth-basic-password")).toBe("s3cr3t");

  // API Key (Header -> Query Params)
  await app.press("id:auth-type-select");
  await app.press("id:auth-type-opt-apikey");
  expect(app.shows("id:auth-pane-apikey")).toBe(true);
  await app.type("id:auth-apikey-value", "key_xyz");
  await app.press("id:auth-apikey-in-select");
  await app.press("id:auth-apikey-in-opt-query");
  expect(app.texts()).toContain("Query Params");

  // Headers tab: presets + custom header + delete
  await app.press("id:req-tab-headers");
  expect(app.shows("id:req-pane-headers")).toBe(true);
  await app.press("id:header-preset-json");
  expect(app.value("id:headers-key-0")).toBe("Content-Type");
  expect(app.value("id:headers-value-0")).toBe("application/json");
  expect(app.value("id:headers-key-1")).toBe("Accept");
  expect(app.value("id:headers-value-1")).toBe("application/json");

  await app.press("id:header-preset-nocache");
  expect(app.value("id:headers-key-2")).toBe("Cache-Control");
  expect(app.value("id:headers-value-2")).toBe("no-cache");

  // Delete first header row
  await app.press("id:headers-del-0");
  expect(app.value("id:headers-key-0")).toBe("Accept");
});

test("RequestBuilder: Body modes (Raw JSON Beautify/Minify, URL-encoded, Form-Data with Picker) & Settings", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
  });

  await app.press("id:tabbar-new-btn");
  await app.press("id:req-tab-body");
  expect(app.shows("id:body-pane-none")).toBe(true);

  // Raw JSON while method is GET shows warning
  await app.press("id:body-mode-raw");
  expect(app.shows("id:body-pane-raw")).toBe(true);
  expect(app.shows("id:body-get-warning")).toBe(true);

  // Switch method to POST -> warning disappears
  await app.press("id:request-method-select");
  await app.press("id:request-method-opt-POST");
  expect(app.shows("id:body-get-warning")).toBe(false);

  // Beautify & Minify valid JSON
  await app.type("id:body-raw-input", '{"name":"rustman","ok":true}');
  await app.press("id:body-beautify-btn");
  expect(app.value("id:body-raw-input")).toBe(
    '{\n  "name": "rustman",\n  "ok": true\n}',
  );
  await app.press("id:body-minify-btn");
  expect(app.value("id:body-raw-input")).toBe('{"name":"rustman","ok":true}');

  // Invalid JSON displays inline error
  await app.clear("id:body-raw-input");
  await app.type("id:body-raw-input", "{bad json");
  await app.press("id:body-beautify-btn");
  expect(app.shows("id:body-json-error")).toBe(true);

  // Switch raw language to XML hides Beautify/Minify
  await app.press("id:body-raw-lang-select");
  await app.press("id:body-raw-lang-opt-xml");
  expect(app.shows("id:body-beautify-btn")).toBe(false);

  // x-www-form-urlencoded mode
  await app.press("id:body-mode-urlencoded");
  expect(app.shows("id:body-pane-urlencoded")).toBe(true);
  await app.press("id:body-urlencoded-add");
  await app.type("id:body-urlencoded-key-0", "grant_type");
  await app.type("id:body-urlencoded-value-0", "client_credentials");
  expect(app.value("id:body-urlencoded-key-0")).toBe("grant_type");

  // form-data mode + Picker.pickFiles mock
  app.onPick(() => [
    {
      name: "avatar.png",
      type: "image/png",
      data: new Uint8Array([137, 80, 78, 71]),
    },
  ]);

  await app.press("id:body-mode-formdata");
  expect(app.shows("id:body-pane-formdata")).toBe(true);
  await app.press("id:formdata-add-text");
  await app.type("id:formdata-key-0", "title");
  await app.type("id:formdata-value-0", "Profile");
  expect(app.value("id:formdata-value-0")).toBe("Profile");

  await app.press("id:formdata-add-file");
  await app.type("id:formdata-key-1", "file");
  await app.press("id:formdata-pick-1");
  await app.waitUntil(() => app.texts().includes("avatar.png"));
  expect(app.texts()).toContain("avatar.png");

  // Clear attached file and delete a form-data row cleanly
  await app.press("id:formdata-clearfile-1");
  expect(app.texts()).toContain("No file chosen");
  await app.press("id:formdata-del-0");
  expect(app.shows("id:formdata-key-1")).toBe(false);
  expect(app.value("id:formdata-key-0")).toBe("file");

  // Settings tab: timeout presets + Follow Redirects Switch
  await app.press("id:req-tab-settings");
  expect(app.shows("id:req-pane-settings")).toBe(true);
  expect(app.value("id:settings-timeout-input")).toBe("30000");

  await app.press("id:settings-timeout-preset-5000");
  expect(app.value("id:settings-timeout-input")).toBe("5000");

  await app.press("id:settings-timeout-preset-0");
  expect(app.value("id:settings-timeout-input")).toBe("0");

  expect(app.texts()).toContain("ON");
  await app.press("id:settings-redirects-switch");
  expect(app.texts()).toContain("OFF");
  await app.press("id:settings-redirects-switch");
  expect(app.texts()).toContain("ON");
});

test("ResponseViewer: Pretty JSON, Raw, Headers, Cookies, Word Wrap, Clipboard copy, and Error state", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET https://api.rustman.test/v1/profile": {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-request-id": "req-abc-777",
          "set-cookie": "session_id=xyz987; Path=/; HttpOnly; Secure",
        },
        body: {
          user: "Ada Lovelace",
          role: "admin",
          visits: 42,
          active: true,
          notes: null,
        },
      },
    },
  });

  // Start on a clean tab and verify empty state
  await app.press("id:tabbar-new-btn");
  expect(app.shows("id:res-state-empty")).toBe(true);

  // Send mocked GET request
  await app.type("id:request-url-input", "https://api.rustman.test/v1/profile");
  await app.press("id:request-send-btn");

  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("Ada Lovelace")),
  );

  // Metadata badges & Pretty view
  expect(app.shows("id:res-meta-bar")).toBe(true);
  expect(app.texts().some((t) => t.includes("200"))).toBe(true);
  expect(app.shows("id:res-pane-pretty")).toBe(true);
  expect(app.shows("id:res-pretty-wrapped")).toBe(true);

  // Copy Pretty JSON body to clipboard
  await app.press("id:res-copy-body-btn");
  expect(app.clipboard()).toContain('"user": "Ada Lovelace"');

  // Toggle Word Wrap Off -> On
  expect(app.texts()).toContain("Wrap: On");
  await app.press("id:res-wordwrap-btn");
  expect(app.texts()).toContain("Wrap: Off");
  expect(app.shows("id:res-pretty-nowrap")).toBe(true);
  await app.press("id:res-wordwrap-btn");
  expect(app.texts()).toContain("Wrap: On");

  // Raw tab
  await app.press("id:res-tab-raw");
  expect(app.shows("id:res-pane-raw")).toBe(true);
  expect(app.texts().some((t) => t.includes("Ada Lovelace"))).toBe(true);
  await app.press("id:res-copy-body-btn");
  expect(app.clipboard()).toContain("Ada Lovelace");

  // Headers tab + Copy Headers & single header copy
  await app.press("id:res-tab-headers");
  expect(app.shows("id:res-pane-headers")).toBe(true);
  expect(app.texts().some((t) => t.includes("x-request-id"))).toBe(true);
  expect(app.texts().some((t) => t.includes("req-abc-777"))).toBe(true);
  await app.press("id:res-copy-headers-btn");
  expect(app.clipboard()).toContain("x-request-id: req-abc-777");

  await app.press("id:res-header-copy-0");
  expect(app.clipboard()).toContain(":");

  // Export cURL action opens export dialog with curl command
  await app.press("id:request-export-curl-btn");
  expect(app.shows("id:export-dialog")).toBe(true);
  expect(app.value("id:export-content-input")).toContain("curl");
  expect(app.value("id:export-content-input")).toContain(
    "https://api.rustman.test/v1/profile",
  );
  await app.press("id:export-close-btn");
  expect(app.shows("id:export-dialog")).toBe(false);

  // Cookies tab
  await app.press("id:res-tab-cookies");
  expect(app.shows("id:res-pane-cookies")).toBe(true);
  expect(app.texts()).toContain("session_id");
  expect(app.texts()).toContain("xyz987");

  // Error state: empty URL triggers invalid_url error
  await app.press("id:tabbar-new-btn");
  await app.press("id:request-send-btn");
  await app.waitUntil(() => app.shows("id:res-state-error"));
  expect(app.shows("id:res-retry-btn")).toBe(true);
});

test("ResponseViewer: handles XML, empty 204 responses, and preserves independent per-tab state", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET https://api.rustman.test/v1/feed.xml": {
        status: 200,
        headers: { "content-type": "application/xml" },
        body: "<feed><title>Rustman</title></feed>",
      },
      "DELETE https://api.rustman.test/v1/items/9": {
        status: 204,
        headers: {},
        body: "",
      },
    },
  });

  // Tab 1: XML response
  await app.press("id:tabbar-new-btn");
  await app.type("id:request-url-input", "https://api.rustman.test/v1/feed.xml");
  await app.press("id:request-send-btn");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("<title>Rustman</title>")),
  );
  expect(app.texts()).toContain("XML");

  // Tab 2: DELETE returning 204 empty body
  await app.press("id:tabbar-new-btn");
  await app.press("id:request-method-select");
  await app.press("id:request-method-opt-DELETE");
  await app.type("id:request-url-input", "https://api.rustman.test/v1/items/9");
  await app.press("id:request-send-btn");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("204")),
  );
  expect(app.texts().some((t) => t.includes("(Empty response body)"))).toBe(true);

  // Switch back to Tab 1 -> XML response is still intact
  await app.press("id:tab-select-1");
  expect(app.texts().some((t) => t.includes("<title>Rustman</title>"))).toBe(true);
});

test("Scripts, Test Results & ConsoleDrawer: edits scripts, inserts snippets, runs assertions, and inspects console logs/network", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET https://api.rustman.test/v1/script-demo": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: { ok: true, id: 77 },
      },
    },
  });

  await app.press("id:tabbar-new-btn");
  await app.type("id:request-url-input", "https://api.rustman.test/v1/script-demo");

  // Switch to Scripts tab, insert Pre-request snippet, then switch to Post-response and insert assertions
  await app.press("id:req-tab-scripts");
  expect(app.shows("id:req-pane-scripts")).toBe(true);
  await app.press("id:script-snippet-pre-log");
  await app.press("id:script-phase-post");
  await app.press("id:script-snippet-test-status-200");
  await app.press("id:script-snippet-test-json-prop");

  // Execute request
  await app.press("id:request-send-btn");
  await app.waitUntil(() => app.texts().some((t) => t.includes("200")));

  // Switch to Test Results tab
  await app.press("id:res-tab-tests");
  expect(app.shows("id:res-pane-tests")).toBe(true);
  expect(app.texts().some((t) => t.includes("2/2 passed"))).toBe(true);
  expect(app.texts().some((t) => t.includes("Status code is 200"))).toBe(true);

  // Open Console Drawer via StatusBar toggle
  expect(app.shows("id:console-drawer")).toBe(false);
  await app.press("id:statusbar-console-toggle");
  expect(app.shows("id:console-drawer")).toBe(true);
  expect(app.texts().some((t) => t.includes("Sending:"))).toBe(true);

  // Expand network entry details & filter
  await app.press("id:console-filter-network");
  expect(app.texts().some((t) => t.includes("script-demo"))).toBe(true);
  await app.press("id:console-entry-toggle-0");
  expect(app.shows("id:console-entry-details-0")).toBe(true);
  expect(app.texts().some((t) => /request headers/i.test(t))).toBe(true);

  // Switch back to All, search, and Clear
  await app.press("id:console-filter-all");
  await app.type("id:console-search-input", "Sending:");
  expect(app.texts().some((t) => t.includes("Sending:"))).toBe(true);
  await app.press("id:console-clear-btn");
  expect(app.shows("id:console-empty-state")).toBe(true);
});

test("RequestBuilder Cookies tab & ResponseViewer Use in Request: add, parse raw Cookie string, send, and apply response cookies", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET https://api.rustman.test/v1/cookie-echo": {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": "server_tok=xyz789; Path=/; HttpOnly",
        },
        body: { ok: true },
      },
    },
  });

  await app.press("id:tabbar-new-btn");
  await app.type("id:request-url-input", "https://api.rustman.test/v1/cookie-echo");

  // Switch to Cookies sub-tab
  await app.press("id:req-tab-cookies");
  expect(app.shows("id:req-pane-cookies")).toBe(true);
  expect(app.shows("id:req-tab-cookies-badge")).toBe(false);

  // Paste raw Cookie string and parse
  await app.type("id:cookies-raw-input", "Cookie: sid=abc123; theme=dark");
  await app.press("id:cookies-raw-parse-btn");
  expect(app.value("id:cookies-key-0")).toBe("sid");
  expect(app.value("id:cookies-value-0")).toBe("abc123");
  expect(app.value("id:cookies-key-1")).toBe("theme");
  expect(app.value("id:cookies-value-1")).toBe("dark");
  expect(app.shows("id:req-tab-cookies-badge")).toBe(true);
  expect(app.shows("id:cookies-preview-bar")).toBe(true);
  expect(app.texts()).toContain("sid=abc123; theme=dark");

  // Headers tab shows Auto: Cookie hint
  await app.press("id:req-tab-headers");
  expect(app.texts().some((t) => t.includes("Auto:") && t.includes("Cookie"))).toBe(
    true,
  );

  // Send request and inspect response Cookies -> click Use in Request
  await app.press("id:request-send-btn");
  await app.waitUntil(() => app.texts().some((t) => t.includes("200")));

  await app.press("id:res-tab-cookies");
  expect(app.shows("id:res-pane-cookies")).toBe(true);
  expect(app.shows("id:res-apply-cookies-btn")).toBe(true);
  await app.press("id:res-apply-cookies-btn");

  // Verify response cookie was upserted into Request Cookies tab
  await app.press("id:req-tab-cookies");
  expect(app.value("id:cookies-key-2")).toBe("server_tok");
  expect(app.value("id:cookies-value-2")).toBe("xyz789");

  // Clear All clears all cookies
  await app.press("id:cookies-clear-btn");
  expect(app.shows("id:req-tab-cookies-badge")).toBe(false);
  expect(app.shows("id:cookies-preview-bar")).toBe(false);
});

test("ResponseViewer: JSON and XML folding, Fold All / Unfold All, search navigation, case sensitivity, and auto-unfold", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET https://api.rustman.test/v1/nested.json": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: {
          service: "payments",
          details: {
            owner: "Ada Lovelace",
            region: "us-west-2",
            tags: ["Alpha", "alpha", "beta"],
          },
          ok: true,
        },
      },
      "GET https://api.rustman.test/v1/catalog.xml": {
        status: 200,
        headers: { "content-type": "application/xml" },
        body: '<catalog version="2"><items><item id="101"><name>Widget</name></item><item id="102"><name>Gadget</name></item></items></catalog>',
      },
    },
  });

  // 1. JSON response: folding + search + auto-unfold
  await app.press("id:tabbar-new-btn");
  await app.type(
    "id:request-url-input",
    "https://api.rustman.test/v1/nested.json",
  );
  await app.press("id:request-send-btn");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("Ada Lovelace")),
  );

  expect(app.shows("id:res-fold-all-btn")).toBe(true);
  expect(app.shows("id:res-search-toggle-btn")).toBe(true);
  expect(app.shows("id:res-search-bar")).toBe(false);

  // Fold the "details" object (line 2: `  "details": {`)
  await app.press("id:res-fold-toggle-2");
  expect(app.texts().some((t) => t.includes("Ada Lovelace"))).toBe(false);
  expect(app.texts().some((t) => t.includes("3 keys"))).toBe(true);

  // Copy Body still copies the full pretty JSON even while folded
  await app.press("id:res-copy-body-btn");
  expect(app.clipboard()).toContain('"owner": "Ada Lovelace"');

  // Fold All collapses root; Unfold All restores everything
  await app.press("id:res-fold-all-btn");
  expect(app.texts().some((t) => t.includes("payments"))).toBe(false);
  await app.press("id:res-unfold-all-btn");
  expect(app.texts().some((t) => t.includes("Ada Lovelace"))).toBe(true);

  // Fold All, then open Search and search for a nested value -> auto-unfolds ancestors!
  await app.press("id:res-fold-all-btn");
  expect(app.texts().some((t) => t.includes("Ada Lovelace"))).toBe(false);

  await app.press("id:res-search-toggle-btn");
  expect(app.shows("id:res-search-bar")).toBe(true);
  await app.type("id:res-search-input", "alpha");
  // Case-insensitive finds both "Alpha" and "alpha" and auto-unfolds ancestors
  expect(app.texts()).toContain("1 / 2");
  expect(app.texts().some((t) => t.includes("Ada Lovelace"))).toBe(true);

  // Next / Prev match navigation cycles through matches
  await app.press("id:res-search-next-btn");
  expect(app.texts()).toContain("2 / 2");
  await app.press("id:res-search-next-btn");
  expect(app.texts()).toContain("1 / 2");
  await app.press("id:res-search-prev-btn");
  expect(app.texts()).toContain("2 / 2");

  // Case-sensitive toggle narrows to exact lowercase "alpha" (1 match)
  await app.press("id:res-search-case-btn");
  expect(app.texts()).toContain("1 / 1");

  // Close search bar clears query and hides bar
  await app.press("id:res-search-close-btn");
  expect(app.shows("id:res-search-bar")).toBe(false);

  // 2. XML response: folding + search + auto-unfold
  await app.press("id:tabbar-new-btn");
  await app.type(
    "id:request-url-input",
    "https://api.rustman.test/v1/catalog.xml",
  );
  await app.press("id:request-send-btn");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Gadget")));

  expect(app.shows("id:res-fold-all-btn")).toBe(true);
  await app.press("id:res-fold-all-btn");
  expect(app.texts().some((t) => t.includes("Gadget"))).toBe(false);
  expect(app.texts().some((t) => t.includes("</catalog>"))).toBe(true);

  // Search inside folded XML auto-unfolds to reveal "Gadget"
  await app.press("id:res-search-toggle-btn");
  await app.type("id:res-search-input", "Gadget");
  expect(app.texts()).toContain("1 / 1");
  expect(app.texts().some((t) => t.includes("Gadget"))).toBe(true);
});
