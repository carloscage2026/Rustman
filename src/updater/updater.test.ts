import { expect, test } from "nsh/test";
import type { AppUpdate, ShellInfo, UpdateCheckOptions, UpdateProgress } from "nsh/updater";
import { createMemoryStoreAdapter } from "../storage/adapter";
import {
  createUpdaterStore,
  formatDownloadBytes,
  GITHUB_RELEASES_URL,
  inferDefaultChannel,
  isPrereleaseVersion,
  UPDATER_PREFS_STORAGE_KEY,
} from "./updaterStore";
import type { UpdaterBridge } from "./types";

function createMockBridge(overrides?: Partial<{
  shell: ShellInfo;
  checkResult: AppUpdate | null | ((opts?: UpdateCheckOptions | null) => Promise<AppUpdate | null>);
  downloadImpl: (onProgress?: ((p: UpdateProgress) => void) | null) => Promise<void>;
  installRestartImpl: () => Promise<void>;
  installQuitImpl: () => Promise<void>;
  openUrlImpl: (url: string) => Promise<void>;
}>) {
  const calls = {
    checkOptions: [] as Array<UpdateCheckOptions | null | undefined>,
    downloadCount: 0,
    installRestartCount: 0,
    installQuitCount: 0,
    openedUrls: [] as string[],
  };

  const bridge: UpdaterBridge = {
    shellInfo: () =>
      overrides?.shell ?? {
        version: "1.1.0",
        build: 2,
        nshVersion: "0.8.1",
        packages: false,
      },
    checkForUpdate: async (opts) => {
      calls.checkOptions.push(opts);
      if (typeof overrides?.checkResult === "function") {
        return overrides.checkResult(opts);
      }
      return overrides?.checkResult ?? null;
    },
    downloadUpdate: async (onProgress) => {
      calls.downloadCount += 1;
      if (overrides?.downloadImpl) {
        await overrides.downloadImpl(onProgress);
        return;
      }
      onProgress?.({ received: 512_000, total: 1_024_000 });
      onProgress?.({ received: 1_024_000, total: 1_024_000 });
    },
    installAndRestart: async () => {
      calls.installRestartCount += 1;
      if (overrides?.installRestartImpl) {
        await overrides.installRestartImpl();
      }
    },
    installOnQuit: async () => {
      calls.installQuitCount += 1;
      if (overrides?.installQuitImpl) {
        await overrides.installQuitImpl();
      }
    },
    openUrl: async (url: string) => {
      calls.openedUrls.push(url);
      if (overrides?.openUrlImpl) {
        await overrides.openUrlImpl(url);
      }
    },
  };

  return { bridge, calls };
}

test("version helpers infer default channel and format download bytes", () => {
  expect(isPrereleaseVersion("1.2.0-beta.1")).toBe(true);
  expect(isPrereleaseVersion("1.2.0-rc.2")).toBe(true);
  expect(isPrereleaseVersion("1.2.0")).toBe(false);
  expect(isPrereleaseVersion(null)).toBe(false);

  expect(inferDefaultChannel("1.2.0-beta.1")).toBe("beta");
  expect(inferDefaultChannel("1.2.0")).toBe("stable");
  expect(inferDefaultChannel(null)).toBe("stable");

  expect(formatDownloadBytes(512)).toBe("512 B");
  expect(formatDownloadBytes(2048)).toBe("2.0 KB");
  expect(formatDownloadBytes(5 * 1024 * 1024)).toBe("5.0 MB");
});

test("defaults to beta channel on prerelease shell and persists preferences across restarts", async () => {
  const mem = createMemoryStoreAdapter();
  const { bridge } = createMockBridge({
    shell: { version: "1.2.0-beta.1", build: 10, nshVersion: "0.8.1", packages: false },
  });

  const store1 = createUpdaterStore({ bridge, storeAdapter: mem, startupDelayMs: 0 });
  await store1.waitUntilReady();

  expect(store1.channel()).toBe("beta");
  expect(store1.autoCheckOnStartup()).toBe(true);
  expect(store1.currentVersionLabel()).toBe("v1.2.0-beta.1");

  store1.setChannel("stable");
  store1.setAutoCheckOnStartup(false);

  // Re-create store with same backing adapter
  const store2 = createUpdaterStore({ bridge, storeAdapter: mem, startupDelayMs: 0 });
  await store2.waitUntilReady();

  expect(store2.channel()).toBe("stable");
  expect(store2.autoCheckOnStartup()).toBe(false);
  expect(mem.data.has(UPDATER_PREFS_STORAGE_KEY)).toBe(true);
});

test("dispatches Stable vs Beta channel options to nsh/updater bridge", async () => {
  const mem = createMemoryStoreAdapter();
  const betaUpdate: AppUpdate = {
    version: "1.2.0-beta.2",
    notes: "Beta improvements",
    url: "https://github.com/carloscage2026/Rustman/releases/download/v1.2.0-beta.2/Rustman.tar.gz",
    canInstall: true,
    shell: false,
  };

  const { bridge, calls } = createMockBridge({
    checkResult: async (opts) => (opts?.channel === "beta" ? betaUpdate : null),
  });

  const store = createUpdaterStore({ bridge, storeAdapter: mem, skipHydration: true });

  // Stable check -> undefined options -> up to date
  const stableRes = await store.checkForUpdates({ quiet: false });
  expect(stableRes).toBe(null);
  expect(calls.checkOptions[0]).toBe(undefined);
  expect(store.status()).toBe("up-to-date");

  // Switch to beta channel -> calls with { channel: "beta" }
  store.setChannel("beta");
  const betaRes = await store.checkForUpdates({ quiet: false });
  expect(betaRes?.version).toBe("1.2.0-beta.2");
  expect(calls.checkOptions[1]).toEqual({ channel: "beta" });
  expect(store.status()).toBe("available");
  expect(store.hasActionableUpdate()).toBe(true);
});

test("quiet startup check respects skippedVersion, stays silent on errors, and notifies on new update", async () => {
  const notifications: Array<{ text: string; kind?: string }> = [];
  const update: AppUpdate = {
    version: "1.2.0",
    notes: "Stable 1.2.0",
    url: "https://github.com/carloscage2026/Rustman/releases/download/v1.2.0/Rustman.tar.gz",
    canInstall: true,
    shell: false,
  };

  // 1. New update -> notifies and sets available
  const mem1 = createMemoryStoreAdapter();
  const { bridge: b1 } = createMockBridge({ checkResult: update });
  const store1 = createUpdaterStore({
    bridge: b1,
    storeAdapter: mem1,
    startupDelayMs: 0,
    onNotify: (text, kind) => notifications.push({ text, kind }),
  });

  await store1.runStartupCheck();
  expect(store1.status()).toBe("available");
  expect(notifications.some((n) => n.text.includes("1.2.0"))).toBe(true);

  // Skip version and verify subsequent quiet startup check ignores it
  store1.skipAvailableVersion();
  expect(store1.skippedVersion()).toBe("1.2.0");
  expect(store1.status()).toBe("idle");

  const notifications2: string[] = [];
  const store2 = createUpdaterStore({
    bridge: b1,
    storeAdapter: mem1,
    startupDelayMs: 0,
    onNotify: (text) => notifications2.push(text),
  });
  await store2.runStartupCheck();
  expect(store2.status()).toBe("idle");
  expect(store2.availableUpdate()).toBe(null);
  expect(notifications2.length).toBe(0);

  // Manual check still surfaces previously skipped version
  const manual = await store2.checkForUpdates({ quiet: false });
  expect(manual?.version).toBe("1.2.0");
  expect(store2.status()).toBe("available");
  expect(store2.skippedVersion()).toBe(null);

  // 2. Quiet startup error stays silent
  const { bridge: errBridge } = createMockBridge({
    checkResult: async () => {
      throw new Error("Network offline");
    },
  });
  const errStore = createUpdaterStore({
    bridge: errBridge,
    storeAdapter: createMemoryStoreAdapter(),
    startupDelayMs: 0,
  });
  await errStore.runStartupCheck();
  expect(errStore.status()).toBe("idle");
  expect(errStore.errorMessage()).toBe(null);

  // Manual check surfaces error
  await errStore.checkForUpdates({ quiet: false });
  expect(errStore.status()).toBe("error");
  expect(errStore.errorMessage()).toBe("Network offline");
});

test("download progress, installOnQuit, installAndRestart, and non-installable openUrl fallback", async () => {
  const update: AppUpdate = {
    version: "1.3.0",
    notes: "Major release",
    url: "https://github.com/carloscage2026/Rustman/releases/download/v1.3.0/Rustman.tar.gz",
    canInstall: true,
    shell: false,
  };

  const progressSnapshots: number[] = [];
  const { bridge, calls } = createMockBridge({
    checkResult: update,
    downloadImpl: async (onProgress) => {
      onProgress?.({ received: 250, total: 1000 });
      progressSnapshots.push(25);
      onProgress?.({ received: 1000, total: 1000 });
      progressSnapshots.push(100);
    },
  });

  const store = createUpdaterStore({
    bridge,
    storeAdapter: createMemoryStoreAdapter(),
    skipHydration: true,
  });

  await store.checkForUpdates({ quiet: false });
  expect(store.status()).toBe("available");

  const ok = await store.downloadAvailableUpdate();
  expect(ok).toBe(true);
  expect(calls.downloadCount).toBe(1);
  expect(progressSnapshots).toEqual([25, 100]);
  expect(store.status()).toBe("downloaded");
  expect(store.downloadProgress()?.percent).toBe(100);

  // Stage install on quit
  const staged = await store.scheduleInstallOnQuit();
  expect(staged).toBe(true);
  expect(calls.installQuitCount).toBe(1);
  expect(store.status()).toBe("scheduled-on-quit");

  // Can still trigger installAndRestartNow after staging
  const restarted = await store.installAndRestartNow();
  expect(restarted).toBe(true);
  expect(calls.installRestartCount).toBe(1);

  // Non-installable update falls back to openUrl
  const readonlyUpdate: AppUpdate = { ...update, canInstall: false };
  const { bridge: b2, calls: c2 } = createMockBridge({ checkResult: readonlyUpdate });
  const store2 = createUpdaterStore({
    bridge: b2,
    storeAdapter: createMemoryStoreAdapter(),
    skipHydration: true,
  });

  await store2.checkForUpdates({ quiet: false });
  const downloaded = await store2.downloadAvailableUpdate();
  expect(downloaded).toBe(false);
  expect(c2.downloadCount).toBe(0);
  expect(c2.openedUrls).toEqual([readonlyUpdate.url]);

  await store2.openReleasesPage();
  expect(c2.openedUrls[1]).toBe(GITHUB_RELEASES_URL);
});

test("dev mode shell reports dev-mode on manual check and stays silent on startup check", async () => {
  const { bridge, calls } = createMockBridge({
    shell: { version: null, build: null, nshVersion: "0.8.1", packages: false },
  });

  const store = createUpdaterStore({
    bridge,
    storeAdapter: createMemoryStoreAdapter(),
    startupDelayMs: 0,
  });

  expect(store.isPackaged()).toBe(false);
  expect(store.currentVersionLabel()).toBe("Dev");

  await store.runStartupCheck();
  expect(store.status()).toBe("idle");
  expect(calls.checkOptions.length).toBe(0);

  await store.checkForUpdates({ quiet: false });
  expect(store.status()).toBe("dev-mode");
  expect(calls.checkOptions.length).toBe(0);
});
