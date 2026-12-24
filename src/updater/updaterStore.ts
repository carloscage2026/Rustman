import { batch, computed, openUrl, signal } from "nsh";
import {
  checkForUpdate as nativeCheckForUpdate,
  downloadUpdate as nativeDownloadUpdate,
  installAndRestart as nativeInstallAndRestart,
  installOnQuit as nativeInstallOnQuit,
  shellInfo as nativeShellInfo,
} from "nsh/updater";
import type { AppUpdate, ShellInfo } from "nsh/updater";
import { createStoreAdapter } from "../storage/adapter";
import type {
  DownloadProgressState,
  UpdateChannel,
  UpdatePreferences,
  UpdaterBridge,
  UpdaterStore,
  UpdaterStoreOptions,
  UpdateStatus,
} from "./types";

export const UPDATER_PREFS_STORAGE_KEY = "updater-prefs";
export const GITHUB_RELEASES_URL =
  "https://github.com/carloscage2026/Rustman/releases";

export function isPrereleaseVersion(version: string | null | undefined): boolean {
  if (!version) return false;
  return version.includes("-");
}

export function inferDefaultChannel(
  version: string | null | undefined,
): UpdateChannel {
  return isPrereleaseVersion(version) ? "beta" : "stable";
}

export function formatDownloadBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

export function formatUpdaterError(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.trim();
  }
  if (typeof err === "string" && err.trim().length > 0) {
    return err.trim();
  }
  return "Unexpected updater error. Please try again later.";
}

export function createNativeUpdaterBridge(): UpdaterBridge {
  return {
    checkForUpdate: (options) => nativeCheckForUpdate(options),
    downloadUpdate: (onProgress) => nativeDownloadUpdate(onProgress),
    installAndRestart: () => nativeInstallAndRestart(),
    installOnQuit: () => nativeInstallOnQuit(),
    shellInfo: () => {
      try {
        return nativeShellInfo();
      } catch {
        return {
          version: null,
          build: null,
          nshVersion: "0.11.0",
          packages: false,
        };
      }
    },
    openUrl: async (url: string) => {
      await openUrl(url);
    },
  };
}

function normalizePreferences(
  raw: Partial<UpdatePreferences> | null | undefined,
  fallbackChannel: UpdateChannel,
): UpdatePreferences {
  const channel: UpdateChannel =
    raw?.channel === "beta" || raw?.channel === "stable"
      ? raw.channel
      : fallbackChannel;
  const autoCheckOnStartup =
    typeof raw?.autoCheckOnStartup === "boolean"
      ? raw.autoCheckOnStartup
      : true;
  const skippedVersion =
    typeof raw?.skippedVersion === "string" && raw.skippedVersion.trim().length > 0
      ? raw.skippedVersion.trim()
      : null;

  return {
    channel,
    autoCheckOnStartup,
    skippedVersion,
  };
}

export function createUpdaterStore(
  options?: UpdaterStoreOptions,
): UpdaterStore {
  const bridge = options?.bridge ?? createNativeUpdaterBridge();
  const adapter = options?.storeAdapter ?? createStoreAdapter();
  const startupDelayMs = options?.startupDelayMs ?? 2500;
  const notify = options?.onNotify;

  const initialShell: ShellInfo = bridge.shellInfo();
  const defaultChannel = inferDefaultChannel(initialShell.version);

  const ready = signal(Boolean(options?.skipHydration));
  const modalOpen = signal(false);
  const channel = signal<UpdateChannel>(defaultChannel);
  const autoCheckOnStartup = signal(true);
  const skippedVersion = signal<string | null>(null);
  const status = signal<UpdateStatus>("idle");
  const availableUpdate = signal<AppUpdate | null>(null);
  const downloadProgress = signal<DownloadProgressState | null>(null);
  const errorMessage = signal<string | null>(null);
  const lastCheckedAt = signal<number | null>(null);
  const shell = signal<ShellInfo>(initialShell);

  const isPackaged = computed(() => {
    const v = shell().version;
    return typeof v === "string" && v.trim().length > 0;
  });

  const currentVersionLabel = computed(() => {
    const v = shell().version;
    return typeof v === "string" && v.trim().length > 0
      ? `v${v.trim()}`
      : "Dev";
  });

  const hasActionableUpdate = computed(() => {
    const st = status();
    return (
      st === "available" ||
      st === "downloading" ||
      st === "downloaded" ||
      st === "scheduled-on-quit"
    );
  });

  const busy = computed(() => {
    const st = status();
    return st === "checking" || st === "downloading" || st === "installing";
  });

  let startupCheckStarted = false;
  let userModifiedPrefs = false;

  function persistPrefs(): void {
    const snapshot: UpdatePreferences = {
      channel: channel(),
      autoCheckOnStartup: autoCheckOnStartup(),
      skippedVersion: skippedVersion(),
    };
    void adapter.writeJson(UPDATER_PREFS_STORAGE_KEY, snapshot).catch(() => {
      // Ignore best-effort preference write failures
    });
  }

  const hydrationPromise: Promise<void> = options?.skipHydration
    ? Promise.resolve()
    : (async () => {
        try {
          const saved = await adapter.readJson<Partial<UpdatePreferences>>(
            UPDATER_PREFS_STORAGE_KEY,
          );
          if (saved && !userModifiedPrefs) {
            const normalized = normalizePreferences(saved, defaultChannel);
            batch(() => {
              channel.set(normalized.channel);
              autoCheckOnStartup.set(normalized.autoCheckOnStartup);
              skippedVersion.set(normalized.skippedVersion);
            });
          }
        } catch {
          // Use defaults if storage read fails
        } finally {
          ready.set(true);
        }
      })();

  async function checkForUpdates(
    checkOptions?: { quiet?: boolean },
  ): Promise<AppUpdate | null> {
    const quiet = Boolean(checkOptions?.quiet);
    if (busy()) {
      return availableUpdate();
    }

    if (!isPackaged()) {
      if (!quiet) {
        batch(() => {
          availableUpdate.set(null);
          downloadProgress.set(null);
          errorMessage.set(null);
          lastCheckedAt.set(Date.now());
          status.set("dev-mode");
        });
      }
      return null;
    }

    const activeChannel = channel();
    batch(() => {
      errorMessage.set(null);
      status.set("checking");
    });

    try {
      const found = await bridge.checkForUpdate(
        activeChannel === "beta" ? { channel: "beta" } : undefined,
      );
      lastCheckedAt.set(Date.now());

      // If user switched channels while check was in-flight (should be prevented by busy()),
      // still guard against stale results.
      if (channel() !== activeChannel) {
        status.set("idle");
        return null;
      }

      if (!found) {
        batch(() => {
          availableUpdate.set(null);
          downloadProgress.set(null);
          status.set(quiet ? "idle" : "up-to-date");
        });
        return null;
      }

      if (quiet && skippedVersion() === found.version) {
        batch(() => {
          availableUpdate.set(null);
          downloadProgress.set(null);
          status.set("idle");
        });
        return null;
      }

      batch(() => {
        if (!quiet && skippedVersion() === found.version) {
          userModifiedPrefs = true;
          skippedVersion.set(null);
          persistPrefs();
        }
        availableUpdate.set(found);
        downloadProgress.set(null);
        status.set("available");
      });

      if (quiet) {
        notify?.(`Rustman v${found.version} is available`, "info");
      }

      return found;
    } catch (err) {
      if (quiet) {
        status.set("idle");
        return null;
      }
      batch(() => {
        errorMessage.set(formatUpdaterError(err));
        status.set("error");
      });
      return null;
    }
  }

  async function downloadAvailableUpdate(): Promise<boolean> {
    const update = availableUpdate();
    if (!update || busy()) return false;

    if (!update.canInstall) {
      await openDownloadUrl();
      return false;
    }

    batch(() => {
      errorMessage.set(null);
      downloadProgress.set({ received: 0, total: null, percent: 0 });
      status.set("downloading");
    });

    try {
      await bridge.downloadUpdate((progress) => {
        const received = Math.max(0, progress.received);
        const total =
          typeof progress.total === "number" && progress.total > 0
            ? progress.total
            : null;
        const percent =
          total !== null
            ? Math.min(100, Math.max(0, Math.round((received / total) * 100)))
            : null;
        downloadProgress.set({ received, total, percent });
      });

      batch(() => {
        const prev = downloadProgress();
        if (prev) {
          downloadProgress.set({
            received: prev.total ?? prev.received,
            total: prev.total,
            percent: 100,
          });
        }
        status.set("downloaded");
      });
      return true;
    } catch (err) {
      batch(() => {
        errorMessage.set(formatUpdaterError(err));
        status.set("error");
      });
      return false;
    }
  }

  async function installAndRestartNow(): Promise<boolean> {
    const st = status();
    if (busy() || (st !== "downloaded" && st !== "scheduled-on-quit")) {
      return false;
    }

    batch(() => {
      errorMessage.set(null);
      status.set("installing");
    });

    try {
      await bridge.installAndRestart();
      return true;
    } catch (err) {
      batch(() => {
        errorMessage.set(formatUpdaterError(err));
        status.set("downloaded");
      });
      return false;
    }
  }

  async function scheduleInstallOnQuit(): Promise<boolean> {
    if (busy() || status() !== "downloaded") {
      return false;
    }

    batch(() => {
      errorMessage.set(null);
      status.set("installing");
    });

    try {
      await bridge.installOnQuit();
      status.set("scheduled-on-quit");
      notify?.("Update staged — Rustman will update next time you quit", "success");
      return true;
    } catch (err) {
      batch(() => {
        errorMessage.set(formatUpdaterError(err));
        status.set("downloaded");
      });
      return false;
    }
  }

  function skipAvailableVersion(): void {
    const update = availableUpdate();
    if (!update || busy()) return;
    userModifiedPrefs = true;
    batch(() => {
      skippedVersion.set(update.version);
      availableUpdate.set(null);
      downloadProgress.set(null);
      errorMessage.set(null);
      status.set("idle");
      modalOpen.set(false);
    });
    persistPrefs();
    notify?.(`Skipped Rustman v${update.version}`, "info");
  }

  async function openDownloadUrl(): Promise<void> {
    const targetUrl = availableUpdate()?.url || GITHUB_RELEASES_URL;
    try {
      await bridge.openUrl(targetUrl);
    } catch (err) {
      const msg = formatUpdaterError(err);
      errorMessage.set(msg);
      notify?.(msg, "error");
    }
  }

  async function openReleasesPage(): Promise<void> {
    try {
      await bridge.openUrl(GITHUB_RELEASES_URL);
    } catch (err) {
      const msg = formatUpdaterError(err);
      errorMessage.set(msg);
      notify?.(msg, "error");
    }
  }

  function setChannel(nextChannel: UpdateChannel): void {
    if (busy() || nextChannel === channel()) return;
    userModifiedPrefs = true;
    batch(() => {
      channel.set(nextChannel);
      availableUpdate.set(null);
      downloadProgress.set(null);
      errorMessage.set(null);
      status.set("idle");
    });
    persistPrefs();

    if (modalOpen() && isPackaged()) {
      void checkForUpdates({ quiet: false });
    }
  }

  function setAutoCheckOnStartup(enabled: boolean): void {
    userModifiedPrefs = true;
    autoCheckOnStartup.set(enabled);
    persistPrefs();
  }

  async function runStartupCheck(): Promise<void> {
    if (startupCheckStarted) return;
    startupCheckStarted = true;

    await hydrationPromise;
    if (!isPackaged() || !autoCheckOnStartup()) {
      return;
    }

    if (startupDelayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, startupDelayMs));
    }

    if (!autoCheckOnStartup() || busy()) {
      return;
    }

    await checkForUpdates({ quiet: true });
  }

  return {
    ready,
    modalOpen,
    channel,
    autoCheckOnStartup,
    skippedVersion,
    status,
    availableUpdate,
    downloadProgress,
    errorMessage,
    lastCheckedAt,
    shell,
    isPackaged,
    currentVersionLabel,
    hasActionableUpdate,
    busy,

    openModal() {
      modalOpen.set(true);
    },
    closeModal() {
      modalOpen.set(false);
    },
    setChannel,
    setAutoCheckOnStartup,
    checkForUpdates,
    downloadAvailableUpdate,
    installAndRestartNow,
    scheduleInstallOnQuit,
    skipAvailableVersion,
    openDownloadUrl,
    openReleasesPage,
    runStartupCheck,
    waitUntilReady: () => hydrationPromise,
  };
}
