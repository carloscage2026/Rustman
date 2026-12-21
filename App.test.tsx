import { expect, open, test } from "nsh/test";

test("mounts Rustman workspace shell, exercises dropdown/modal/tabs, and sends a stubbed GET request", async () => {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET https://jsonplaceholder.typicode.com/posts/1": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: { id: 1, title: "Hello Rustman", completed: true },
      },
    },
  });

  expect(app.shows("id:rustman-root")).toBe(true);
  expect(app.shows("id:top-bar")).toBe(true);
  expect(app.shows("id:topbar-app-icon")).toBe(true);
  expect(app.shows("id:sidebar")).toBe(true);
  expect(app.shows("id:tab-bar")).toBe(true);
  expect(app.shows("id:request-builder")).toBe(true);
  expect(app.shows("id:response-viewer")).toBe(true);

  // Method dropdown round-trip
  await app.press("id:request-method-select");
  await app.press("id:request-method-opt-POST");
  await app.press("id:request-method-select");
  await app.press("id:request-method-opt-GET");

  // Import modal open & close
  await app.press("id:topbar-import-btn");
  expect(app.shows("id:import-dialog")).toBe(true);
  await app.press("id:import-dialog-close");

  // Sub-tab switch
  await app.press("id:req-tab-headers");
  await app.press("id:req-tab-params");

  // Execute HTTP GET request
  await app.press("id:request-send-btn");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("Hello Rustman")),
  );

  expect(app.texts().some((t) => t.includes("200"))).toBe(true);

  // Single-instance reopen lifecycle (macOS Dock click / Windows & Linux second launch)
  await app.reopen();
  expect(app.shows("id:rustman-root")).toBe(true);
});
