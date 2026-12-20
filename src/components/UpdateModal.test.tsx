import { expect, open, test } from "nsh/test";

test("UpdateModal: opens from TopBar and StatusBar, switches Stable/Beta channel, toggles auto-check, and checks cleanly in dev host", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
  });

  expect(app.shows("id:topbar-update-btn")).toBe(true);
  expect(app.shows("id:statusbar-update-btn")).toBe(true);
  expect(app.shows("id:update-dialog")).toBe(false);

  // Open from TopBar
  await app.press("id:topbar-update-btn");
  expect(app.shows("id:update-dialog")).toBe(true);
  expect(app.texts().some((t) => t.toUpperCase().includes("STABLE CHANNEL"))).toBe(true);

  // Switch to Beta channel
  await app.press("id:update-channel-beta");
  expect(app.texts().some((t) => t.toUpperCase().includes("BETA CHANNEL"))).toBe(true);
  expect(app.texts().some((t) => t.includes("Dev · Beta"))).toBe(true);

  // Toggle startup auto-check checkbox
  await app.press("id:update-autocheck-checkbox");
  await app.press("id:update-autocheck-checkbox");

  // Manual check in headless/dev host shows dev-mode info cleanly
  await app.press("id:update-check-now-btn");
  expect(app.shows("id:update-status-devmode")).toBe(true);

  // Switch back to Stable channel
  await app.press("id:update-channel-stable");
  expect(app.texts().some((t) => t.toUpperCase().includes("STABLE CHANNEL"))).toBe(true);
  expect(app.texts().some((t) => t.includes("Dev · Stable"))).toBe(true);

  // Close modal
  await app.press("id:update-close-btn");
  expect(app.shows("id:update-dialog")).toBe(false);

  // Re-open from StatusBar version/channel badge
  await app.press("id:statusbar-update-btn");
  expect(app.shows("id:update-dialog")).toBe(true);
  await app.press("id:update-dialog-close");
  expect(app.shows("id:update-dialog")).toBe(false);
});
