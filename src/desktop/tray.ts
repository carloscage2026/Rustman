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
  currentWindow,
  isAvailable as isDesktopAvailable,
  Tray,
} from "nsh/desktop";
import type { WindowRef } from "nsh/desktop";
import appIcon from "../../assets/icon.png";

export interface SystemTrayOptions {
  onNewTab: () => void;
  onCheckForUpdates?: () => void;
}

function captureMainWindow(): WindowRef | null {
  try {
    return currentWindow();
  } catch {
    return null;
  }
}

export function setupSystemTray(options: SystemTrayOptions): void {
  if (!isDesktopAvailable) {
    return;
  }

  const mainWindow = captureMainWindow();

  const showMainWindow = () => {
    try {
      mainWindow?.show();
      mainWindow?.focus();
    } catch {
      // Ignore if window is unavailable in a headless test host
    }
  };

  effect(() => {
    try {
      Tray.set({
        icon: appIcon,
        tooltip: "Rustman",
        onClick: () => {
          showMainWindow();
        },
        menu: [
          {
            label: "Show Rustman",
            onSelect: () => {
              showMainWindow();
            },
          },
          {
            label: "New Request Tab",
            onSelect: () => {
              showMainWindow();
              options.onNewTab();
            },
          },
          options.onCheckForUpdates
            ? {
                label: "Check for Updates…",
                onSelect: () => {
                  showMainWindow();
                  options.onCheckForUpdates?.();
                },
              }
            : null,
          { type: "separator" },
          {
            label: "Quit Rustman",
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
