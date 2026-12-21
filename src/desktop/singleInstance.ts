/**
 * Single-instance desktop lifecycle integration for Rustman using NSH 0.8.1's
 * built-in `"singleInstance": true` manifest flag and `nsh/desktop` events.
 *
 * Platform behavior:
 * - Windows & Linux (packaged): NSH enforces one running instance before opening
 *   a window, forwards secondary launches to the running process, and fires
 *   `reopen` followed by `secondInstance`.
 * - macOS: Launch Services routes duplicate opens of the `.app` bundle to the
 *   running process and fires `reopen` (`applicationShouldHandleReopen:`).
 *
 * Because NSH never brings a window forward implicitly on `reopen` or
 * `secondInstance`, this module explicitly restores, shows, and focuses the
 * main window.
 *
 * macOS 13.7.8 safety:
 * - Captures `currentWindow()` synchronously during component render without
 *   wrapping the root in `<Window>`.
 * - Cleans up all `Application.on(...)` subscriptions on unmount via `effect`.
 */

import { effect } from "nsh";
import {
  Application,
  currentWindow,
  isAvailable as isDesktopAvailable,
  Window,
  windows,
} from "nsh/desktop";
import type { ApplicationSecondInstance, WindowRef } from "nsh/desktop";

export interface WindowFocusTarget {
  show(): void;
  focus(): void;
}

export interface ApplicationEventSource {
  on(
    event: "reopen",
    listener: () => void | Promise<void>,
  ): () => void;
  on(
    event: "secondInstance",
    listener: (launch: ApplicationSecondInstance) => void | Promise<void>,
  ): () => void;
}

export interface SingleInstanceLifecycleOptions {
  /** Optional callback invoked after the window is brought forward on `reopen`. */
  onReopen?: () => void;
  /** Optional callback invoked when a secondary launch forwards args/cwd (Windows/Linux). */
  onSecondInstance?: (launch: ApplicationSecondInstance) => void;
  /** Test/DI override for desktop availability. */
  isAvailable?: boolean;
  /** Test/DI override for `Application`. */
  application?: ApplicationEventSource;
  /** Test/DI override for captured main window reference. */
  mainWindow?: WindowFocusTarget | null;
  /** Test/DI override for fallback window resolution. */
  resolveFallbackWindow?: () => WindowFocusTarget | null;
}

export function captureMainWindow(): WindowRef | null {
  try {
    return currentWindow();
  } catch {
    return null;
  }
}

export function resolveMainWindow(
  preferred?: WindowFocusTarget | null,
  fallbackResolver?: () => WindowFocusTarget | null,
): WindowFocusTarget | null {
  if (preferred) {
    return preferred;
  }
  if (fallbackResolver) {
    try {
      return fallbackResolver();
    } catch {
      return null;
    }
  }
  try {
    const main = Window.get("main");
    if (main) {
      return main;
    }
    const openWindows = windows();
    return openWindows.length > 0 ? openWindows[0] : null;
  } catch {
    return null;
  }
}

/**
 * Restores (if minimized), shows (if hidden), and focuses the main window.
 */
export function bringMainWindowToFront(
  preferred?: WindowFocusTarget | null,
  fallbackResolver?: () => WindowFocusTarget | null,
): boolean {
  const target = resolveMainWindow(preferred, fallbackResolver);
  if (!target) {
    return false;
  }
  try {
    target.show();
    target.focus();
    return true;
  } catch {
    // Ignore if window is unavailable in a headless test host
    return false;
  }
}

/**
 * Subscribes to NSH's built-in `reopen` and `secondInstance` events and returns
 * a disposer function that unregisters all listeners.
 */
export function registerSingleInstanceListeners(
  options?: SingleInstanceLifecycleOptions,
): () => void {
  const available = options?.isAvailable ?? isDesktopAvailable;
  if (!available) {
    return () => {};
  }

  const app = options?.application ?? Application;
  const mainWindow =
    options?.mainWindow !== undefined ? options.mainWindow : captureMainWindow();
  const fallbackResolver = options?.resolveFallbackWindow;

  const focusWindow = () => {
    bringMainWindowToFront(mainWindow, fallbackResolver);
  };

  const unsubs: Array<() => void> = [];

  try {
    unsubs.push(
      app.on("reopen", () => {
        focusWindow();
        options?.onReopen?.();
      }),
    );
    unsubs.push(
      app.on("secondInstance", (launch) => {
        focusWindow();
        options?.onSecondInstance?.(launch);
      }),
    );
  } catch {
    // Ignore if desktop lifecycle events are unavailable in headless hosts
  }

  return () => {
    for (const unsub of unsubs) {
      try {
        unsub();
      } catch {
        // Ignore cleanup errors on shutdown
      }
    }
  };
}

/**
 * Registers NSH built-in `reopen` and `secondInstance` lifecycle handlers
 * so launching Rustman again (or clicking the macOS Dock icon) brings the
 * existing window back to the foreground.
 */
export function setupSingleInstanceLifecycle(
  options?: SingleInstanceLifecycleOptions,
): void {
  const available = options?.isAvailable ?? isDesktopAvailable;
  if (!available) {
    return;
  }

  // Capture synchronously during render (macOS 13.7.8 rule)
  const mainWindow =
    options?.mainWindow !== undefined ? options.mainWindow : captureMainWindow();

  effect(() =>
    registerSingleInstanceListeners({
      ...options,
      isAvailable: available,
      mainWindow,
    }),
  );
}
