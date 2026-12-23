import { expect, open, test } from "nsh/test";

// `Visible`, `ModalDialog` and `DropdownMenu` make their content the first time
// it shows and keep it: hidden content costs nothing until used, and nothing
// is torn down on a toggle (macOS 13 aborts when views are deleted).

async function openFixture() {
  return open("./LazyMount.fixture.tsx", { platform: "windows", width: 900, height: 600 });
}

test("Visible makes its children on first show and keeps them hidden afterwards", async () => {
  const app = await openFixture();
  expect(app.texts()).toContain("pane made 0 disposed 0");
  expect(app.shows("id:pane-probe")).toBe(false);

  await app.press("id:toggle-pane");
  expect(app.shows("id:pane-probe")).toBe(true);
  expect(app.texts()).toContain("pane made 1 disposed 0");

  await app.press("id:toggle-pane");
  expect(app.shows("id:pane-probe")).toBe(false);
  await app.press("id:toggle-pane");
  expect(app.shows("id:pane-probe")).toBe(true);
  expect(app.texts()).toContain("pane made 1 disposed 0");
});

test("ModalDialog makes its content on first open and keeps it while closed", async () => {
  const app = await openFixture();
  expect(app.texts()).toContain("dialog made 0 disposed 0");
  expect(app.shows("id:dialog")).toBe(false);

  await app.press("id:toggle-dialog");
  expect(app.shows("id:dialog")).toBe(true);
  expect(app.shows("id:dialog-probe")).toBe(true);
  expect(app.texts()).toContain("dialog made 1 disposed 0");

  await app.press("id:dialog-close");
  expect(app.shows("id:dialog")).toBe(false);
  await app.press("id:toggle-dialog");
  expect(app.shows("id:dialog-probe")).toBe(true);
  expect(app.texts()).toContain("dialog made 1 disposed 0");
});

test("DropdownMenu builds its options on first open and still picks after reopening", async () => {
  const app = await openFixture();
  expect(app.shows("id:menu-opt-b")).toBe(false);

  await app.press("id:menu");
  expect(app.count("id:menu-opt-b")).toBe(1);
  await app.press("id:menu-opt-b");
  expect(app.texts()).toContain("choice b");
  expect(app.shows("id:menu-opt-a")).toBe(false);

  await app.press("id:menu");
  expect(app.count("id:menu-opt-a")).toBe(1);
  await app.press("id:menu-opt-a");
  expect(app.texts()).toContain("choice a");
});
