import { expect, open, test } from "nsh/test";

async function openRustman() {
  return open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET https://jsonplaceholder.typicode.com/posts/1": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: { id: 1, title: "Hello Rustman" },
      },
    },
  });
}

test("Sidebar: 4 section tabs do not overlap or clip outside sidebar bounds in EN and ZH", async () => {
  const app = await openRustman();

  function assertNoTabOverlap() {
    const sidebar = app.layout("id:sidebar");
    expect(sidebar).not.toBeNull();
    const ids = [
      "id:sidebar-tab-collections",
      "id:sidebar-tab-history",
      "id:sidebar-tab-environments",
      "id:sidebar-tab-testing",
    ];
    const rects = ids.map((sel) => {
      const r = app.layout(sel);
      expect(r).not.toBeNull();
      return r!;
    });

    // All tabs stay within sidebar horizontal boundaries
    expect(rects[0].x).toBeGreaterThanOrEqual(sidebar!.x - 0.5);
    const last = rects[rects.length - 1];
    expect(last.x + last.width).toBeLessThanOrEqual(sidebar!.x + sidebar!.width + 0.5);

    // Adjacent tabs do not overlap horizontally
    for (let i = 0; i < rects.length - 1; i++) {
      expect(rects[i].width).toBeGreaterThan(20);
      expect(rects[i].x + rects[i].width).toBeLessThanOrEqual(rects[i + 1].x + 0.5);
    }
  }

  // Trigger a request so History badge count also renders
  await app.press("id:request-send-btn");
  await app.waitUntil(() => app.texts().some((t) => t.includes("200")));

  // Verify English tab geometry
  assertNoTabOverlap();

  // Switch to Chinese and verify Chinese tab geometry too
  await app.press("id:topbar-locale-btn");
  expect(app.texts()).toContain("集合");
  expect(app.texts()).toContain("历史");
  expect(app.texts()).toContain("环境");
  expect(app.texts()).toContain("测试");
  assertNoTabOverlap();
});

test("Sidebar: collapses and expands via TopBar toggle button and auto-expands from Manage Environments", async () => {
  const app = await openRustman();

  expect(app.shows("id:sidebar-container")).toBe(true);
  const initialMain = app.layout("id:workspace-main-pane");
  expect(initialMain).not.toBeNull();
  expect(initialMain!.x).toBeGreaterThanOrEqual(240);

  // Collapse sidebar -> main pane shifts to x=0 and widens to cover sidebar
  await app.press("id:topbar-sidebar-toggle-btn");
  expect(app.shows("id:workspace-request-pane")).toBe(true);
  const expandedMain = app.layout("id:workspace-main-pane");
  expect(expandedMain).not.toBeNull();
  expect(expandedMain!.x).toBeLessThanOrEqual(1);
  expect(expandedMain!.width).toBeGreaterThan(initialMain!.width + 200);

  // Expand sidebar back -> main pane shifts back to right of sidebar
  await app.press("id:topbar-sidebar-toggle-btn");
  const restoredMain = app.layout("id:workspace-main-pane");
  expect(restoredMain).not.toBeNull();
  expect(restoredMain!.x).toBeGreaterThanOrEqual(240);

  // Collapse again, then click Manage Environments from TopBar env preview -> should auto-expand
  await app.press("id:topbar-sidebar-toggle-btn");
  expect(app.layout("id:workspace-main-pane")!.x).toBeLessThanOrEqual(1);
  await app.press("id:topbar-env-preview-btn");
  await app.press("id:topbar-env-preview-manage-btn");
  expect(app.layout("id:workspace-main-pane")!.x).toBeGreaterThanOrEqual(240);
  expect(app.shows("id:sidebar-panel-environments")).toBe(true);
});

test("TabBar: right-click context menu supports Duplicate, Close Current, and Close Others", async () => {
  const app = await openRustman();

  // With only 1 tab open, Close Other Tabs is disabled
  await app.rightClick("id:tab-item-0");
  const singleMenu = app.menu();
  expect(singleMenu).not.toBeNull();
  expect(singleMenu!.map((m) => m.label)).toEqual([
    "Duplicate Tab",
    "Close Tab",
    "Close Other Tabs",
  ]);
  expect(singleMenu!.find((m) => m.label === "Close Other Tabs")?.disabled).toBe(true);
  await app.closeMenu();

  // Create 2 more tabs (total 3 tabs; tab 2 is active)
  await app.press("id:tabbar-new-btn");
  await app.press("id:tabbar-new-btn");
  expect(app.shows("id:tab-item-0")).toBe(true);
  expect(app.shows("id:tab-item-1")).toBe(true);
  expect(app.shows("id:tab-item-2")).toBe(true);

  // Right-click non-active tab 0 and Duplicate -> now 4 tabs
  await app.rightClick("id:tab-item-0");
  const multiMenu = app.menu();
  expect(multiMenu).not.toBeNull();
  expect(multiMenu!.find((m) => m.label === "Close Other Tabs")?.disabled).toBe(false);
  await app.chooseMenuItem("Duplicate Tab");
  expect(app.shows("id:tab-item-3")).toBe(true);

  // Right-click tab 1 and Close Tab -> now 3 tabs
  await app.rightClick("id:tab-item-1");
  await app.chooseMenuItem("Close Tab");
  expect(app.shows("id:tab-item-3")).toBe(false);
  expect(app.shows("id:tab-item-2")).toBe(true);

  // Right-click tab 0 and Close Other Tabs -> only 1 tab remains
  await app.rightClick("id:tab-item-0");
  await app.chooseMenuItem("Close Other Tabs");
  expect(app.shows("id:tab-item-0")).toBe(true);
  expect(app.shows("id:tab-item-1")).toBe(false);
});

test("UI i18n: switches between English and Chinese across TopBar, TabBar menu, RequestBuilder, and Settings", async () => {
  const app = await openRustman();

  // Default English
  expect(app.texts()).toContain("Import");
  expect(app.texts()).toContain("Settings");
  expect(app.texts()).toContain("Collections");

  // Switch to Chinese via TopBar quick toggle
  await app.press("id:topbar-locale-btn");
  const zhTexts = app.texts();
  expect(zhTexts).toContain("导入");
  expect(zhTexts).toContain("迁移");
  expect(zhTexts).toContain("导出 cURL");
  expect(zhTexts).toContain("设置");
  expect(zhTexts).toContain("集合");
  expect(zhTexts).toContain("发送");
  expect(zhTexts).toContain("保存");

  // Right-click tab menu is also localized to Chinese
  await app.rightClick("id:tab-item-0");
  const zhMenu = app.menu();
  expect(zhMenu).not.toBeNull();
  expect(zhMenu!.map((m) => m.label)).toEqual([
    "复制标签页",
    "关闭当前",
    "关闭其他",
  ]);
  await app.closeMenu();

  // Open Settings panel and switch back to English via Settings language buttons
  await app.press("id:topbar-settings-btn");
  expect(app.shows("id:settings-panel")).toBe(true);
  expect(app.texts()).toContain("界面语言");

  await app.press("id:settings-locale-en");
  expect(app.texts()).toContain("Language");
  expect(app.texts()).toContain("Settings");
  expect(app.texts()).toContain("Import");
});

test("Tooltips: hovering shows the text, with Cmd in shortcuts on macOS", async () => {
  const app = await openRustman();

  await app.hover("id:topbar-sidebar-toggle-btn");
  await app.wait(600);
  expect(app.texts()).toContain("Collapse Sidebar (Cmd+B)");

  await app.hover("id:tabbar-new-btn");
  await app.wait(600);
  expect(app.texts()).toContain("New HTTP Request Tab (Cmd+T)");
  expect(app.texts()).not.toContain("Collapse Sidebar (Cmd+B)");

  // Localized, as the rest of the UI
  await app.press("id:topbar-locale-btn");
  await app.hover("id:topbar-sidebar-toggle-btn");
  await app.wait(600);
  expect(app.texts()).toContain("收起侧边栏 (Cmd+B)");
});

test("Tooltips: shortcuts read Ctrl on Windows", async () => {
  const app = await open("../../App.tsx", { platform: "windows", width: 1280, height: 820 });

  await app.hover("id:topbar-sidebar-toggle-btn");
  await app.wait(600);
  expect(app.texts()).toContain("Collapse Sidebar (Ctrl+B)");
});
