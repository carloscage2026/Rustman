import { expect, open, test } from "nsh/test";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("DatabaseModal: opens from TopBar and StatusBar, displays stats, switches history limit, and runs integrity check", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
  });

  expect(app.shows("id:topbar-database-btn")).toBe(true);
  expect(app.shows("id:statusbar-database-btn")).toBe(true);
  expect(app.shows("id:database-dialog")).toBe(false);

  // Open from StatusBar pill
  await app.press("id:statusbar-database-btn");
  expect(app.shows("id:database-dialog")).toBe(true);

  await sleep(50);
  expect(app.shows("id:database-engine-badge")).toBe(true);
  expect(app.shows("id:database-counts-grid")).toBe(true);
  expect(app.texts().some((t) => t.includes("2,000 entries"))).toBe(true);

  // Switch history retention limit to 1,000
  await app.press("id:database-history-limit-1000");
  await sleep(50);
  expect(app.texts().some((t) => t.includes("1,000 entries"))).toBe(true);

  // Run Integrity Check
  await app.press("id:database-integrity-btn");
  await sleep(50);
  expect(app.shows("id:database-integrity-result")).toBe(true);
  expect(app.texts().some((t) => t.includes("Integrity Check Passed"))).toBe(
    true,
  );

  // Compact database
  await app.press("id:database-vacuum-btn");
  await sleep(50);
  expect(app.shows("id:database-last-artifact")).toBe(true);

  // Close modal via Close button
  await app.press("id:database-close-btn");
  expect(app.shows("id:database-dialog")).toBe(false);

  // Re-open from TopBar Storage button and close via header close button
  await app.press("id:topbar-database-btn");
  expect(app.shows("id:database-dialog")).toBe(true);
  await app.press("id:database-dialog-close");
  expect(app.shows("id:database-dialog")).toBe(false);
});
