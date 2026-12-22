/**
 * System tray integration for Rustman (macOS menu bar & Windows notification area).
 *
 * Uses the shared app icon (`assets/icon.png`) so the desktop launcher icon,
 * top bar brand mark, and system tray icon stay visually identical.
 *
 * macOS 13.7.8 safety:
 * - Captures `currentWindow()` synchronously during component render without
 *   wrapping the root in `<Window>`.
 * - Cleans up the tray item automatically on unmount via `effect`.
 */

import { effect } from "nsh";
import {
  Application,
  isAvailable as isDesktopAvailable,
  Tray,
} from "nsh/desktop";
import appIcon from "../../assets/icon.png";
import type { TranslationKey, TranslationParams } from "../i18n";
import {
  bringMainWindowToFront,
  captureMainWindow,
} from "./singleInstance";

export interface SystemTrayOptions {
  t?: (key: TranslationKey, params?: TranslationParams) => string;
  onNewTab: () => void;
  onCheckForUpdates?: () => void;
  /** "2 schedules · next 09:00", or `null` without schedules; read reactively. */
  scheduleSummary?: () => { label: string | null; paused: boolean };
  onTogglePauseSchedules?: () => void;
}

export function setupSystemTray(options: SystemTrayOptions): void {
  if (!isDesktopAvailable) {
    return;
  }

  const mainWindow = captureMainWindow();

  const showMainWindow = () => {
    bringMainWindowToFront(mainWindow);
  };

  effect(() => {
    const t = options.t;
    const schedules = options.scheduleSummary?.() ?? { label: null, paused: false };
    try {
      Tray.set({
        icon: appIcon,
        tooltip: "Rustman",
        onClick: () => {
          showMainWindow();
        },
        menu: [
          {
            label: t ? t("tray.showRustman") : "Show Rustman",
            onSelect: () => {
              showMainWindow();
            },
          },
          {
            label: t ? t("tray.newRequestTab") : "New Request Tab",
            onSelect: () => {
              showMainWindow();
              options.onNewTab();
            },
          },
          schedules.label ? { type: "separator" } : null,
          schedules.label ? { label: schedules.label, disabled: true } : null,
          schedules.label && options.onTogglePauseSchedules
            ? {
                label: schedules.paused
                  ? t ? t("tray.resumeSchedules") : "Resume Schedules"
                  : t ? t("tray.pauseSchedules") : "Pause Schedules",
                onSelect: () => options.onTogglePauseSchedules?.(),
              }
            : null,
          options.onCheckForUpdates
            ? {
                label: t ? t("tray.checkForUpdates") : "Check for Updates…",
                onSelect: () => {
                  showMainWindow();
                  options.onCheckForUpdates?.();
                },
              }
            : null,
          { type: "separator" },
          {
            label: t ? t("tray.quitRustman") : "Quit Rustman",
            onSelect: () => {
              Application.quit();
            },
          },
        ],
      });
    } catch {
      return;
    }

    return () => {
      try {
        Tray.set(null);
      } catch {
        // Ignore cleanup errors on shutdown
      }
    };
  });
}
