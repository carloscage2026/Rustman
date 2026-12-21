import { expect, open, test } from "nsh/test";

const APP_ENTRY = "../../App.tsx";

test("Settings switches the HTTP engine and the Cookies pane edits the workspace jar", async () => {
  const app = await open(APP_ENTRY, { platform: "macos", width: 1280, height: 820 });

  // Headless runs have no data directory, so `auto` uses the system stack.
  await app.press("id:topbar-cookies-btn");
  expect(app.shows("id:workspace-cookies-pane")).toBe(true);
  // The request pane stays laid out (see App.tsx) and the Cookies pane covers it.
  const requestPane = app.layout("id:workspace-request-pane");
  const cookiesPane = app.layout("id:workspace-cookies-pane");
  expect(cookiesPane?.x).toBe(requestPane?.x);
  expect(cookiesPane?.y).toBe(requestPane?.y);
  expect(cookiesPane?.width).toBe(requestPane?.width);
  expect(cookiesPane?.height).toBe(requestPane?.height);
  expect(app.shows("id:cookies-system-notice")).toBe(true);

  await app.press("id:cookies-open-settings-btn");
  expect(app.shows("id:workspace-settings-pane")).toBe(true);
  expect(app.texts().some((t) => t.includes("system network stack"))).toBe(true);
  await app.press("id:settings-engine-native");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Requests now use Rustman's HTTP engine.")));

  await app.press("id:topbar-cookies-btn");
  expect(app.shows("id:cookies-system-notice")).toBe(false);
  // The engine's jar outlives one app in the test process; start from empty.
  if (!app.shows("id:cookies-empty")) {
    await app.press("id:cookies-clear-all-btn");
  }
  await app.waitFor("id:cookies-empty");

  await app.type("id:cookies-add-url", "https://api.rustman.test/");
  await app.type("id:cookies-add-value", "session=abc123; Path=/; HttpOnly");
  await app.press("id:cookies-add-btn");
  await app.waitUntil(() => app.texts().some((t) => t.includes("session")));
  expect(app.texts().some((t) => t.includes("api.rustman.test  (1)"))).toBe(true);
  expect(app.texts().some((t) => t.includes("abc123"))).toBe(true);
  expect(app.texts().some((t) => t.includes("HttpOnly"))).toBe(true);

  // A rejected cookie shows the engine's reason.
  await app.clear("id:cookies-add-value");
  await app.type("id:cookies-add-value", "x=1; Domain=other.test");
  await app.press("id:cookies-add-btn");
  await app.waitFor("id:cookies-error");

  // Row 0 is the domain header, row 1 its cookie.
  await app.press("id:cookies-delete-1");
  await app.waitFor("id:cookies-empty");

  await app.press("id:cookies-back-btn");
  expect(app.shows("id:workspace-request-pane")).toBe(true);
});

test("Selecting a request tab leaves the Cookies and Settings panes", async () => {
  const app = await open(APP_ENTRY, { platform: "macos", width: 1280, height: 820 });
  await app.press("id:topbar-settings-btn");
  expect(app.shows("id:workspace-settings-pane")).toBe(true);
  await app.press("id:tabbar-new-btn");
  expect(app.shows("id:workspace-settings-pane")).toBe(false);
  expect(app.shows("id:workspace-request-pane")).toBe(true);
});

test("Responses from Rustman's engine show a timing breakdown", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
    modules: {
      "rustman/native": {
        "HttpEngine.execute": (init: { url: string }) => ({
          status: 200,
          statusText: "OK",
          url: init.url,
          redirected: false,
          redirects: [],
          httpVersion: "HTTP/2",
          headers: [
            { name: "content-type", value: "application/json" },
            { name: "content-encoding", value: "gzip" },
          ],
          body: new TextEncoder().encode('{"timed":true}'),
          wireBytes: 40,
          timings: {
            dnsMs: 3,
            connectMs: 12,
            ttfbMs: 41,
            downloadMs: 2,
            totalMs: 58,
            reusedConnection: false,
          },
        }),
      },
    },
  });

  await app.press("id:topbar-settings-btn");
  await app.press("id:settings-engine-native");
  await app.press("id:settings-back-btn");
  await app.press("id:tabbar-new-btn");
  await app.type("id:request-url-input", "https://api.rustman.test/timed");
  await app.press("id:request-send-btn");
  await app.waitUntil(() => app.texts().some((t) => t.includes("timed")));

  expect(app.shows("id:res-timing-breakdown")).toBe(false);
  await app.press("id:res-meta-timing-btn");
  expect(app.shows("id:res-timing-breakdown")).toBe(true);
  expect(app.value("id:res-timing-dns") ?? app.texts().find((t) => t === "3 ms")).toBeTruthy();
  expect(app.texts()).toContain("41 ms");
  expect(app.texts()).toContain("HTTP/2");
  expect(app.texts()).toContain("40 B → 14 B");
});
