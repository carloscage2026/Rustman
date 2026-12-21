import { expect, test } from "nsh/test";
import type { ApplicationSecondInstance } from "nsh/desktop";
import {
  bringMainWindowToFront,
  registerSingleInstanceListeners,
} from "./singleInstance";
import type {
  ApplicationEventSource,
  WindowFocusTarget,
} from "./singleInstance";

function createMockWindow() {
  const calls: string[] = [];
  const win: WindowFocusTarget = {
    show() {
      calls.push("show");
    },
    focus() {
      calls.push("focus");
    },
  };
  return { win, calls };
}

function createMockApplication() {
  const reopenListeners = new Set<() => void | Promise<void>>();
  const secondInstanceListeners = new Set<
    (launch: ApplicationSecondInstance) => void | Promise<void>
  >();

  const app: ApplicationEventSource = {
    on(
      event: "reopen" | "secondInstance",
      listener:
        | (() => void | Promise<void>)
        | ((launch: ApplicationSecondInstance) => void | Promise<void>),
    ) {
      if (event === "reopen") {
        const fn = listener as () => void | Promise<void>;
        reopenListeners.add(fn);
        return () => {
          reopenListeners.delete(fn);
        };
      }
      const fn = listener as (
        launch: ApplicationSecondInstance,
      ) => void | Promise<void>;
      secondInstanceListeners.add(fn);
      return () => {
        secondInstanceListeners.delete(fn);
      };
    },
  };

  return {
    app,
    reopenListeners,
    secondInstanceListeners,
    emitReopen() {
      for (const fn of reopenListeners) {
        void fn();
      }
    },
    emitSecondInstance(launch: ApplicationSecondInstance) {
      for (const fn of secondInstanceListeners) {
        void fn(launch);
      }
    },
  };
}

test("bringMainWindowToFront shows and focuses preferred window, or falls back to resolver", () => {
  const primary = createMockWindow();
  expect(bringMainWindowToFront(primary.win)).toBe(true);
  expect(primary.calls).toEqual(["show", "focus"]);

  const fallback = createMockWindow();
  expect(bringMainWindowToFront(null, () => fallback.win)).toBe(true);
  expect(fallback.calls).toEqual(["show", "focus"]);

  expect(bringMainWindowToFront(null, () => null)).toBe(false);
});

test("registerSingleInstanceListeners focuses window on reopen and secondInstance and cleans up on dispose", () => {
  const mockWin = createMockWindow();
  const mockApp = createMockApplication();
  let reopenCount = 0;
  const launches: ApplicationSecondInstance[] = [];

  const dispose = registerSingleInstanceListeners({
    isAvailable: true,
    application: mockApp.app,
    mainWindow: mockWin.win,
    onReopen: () => {
      reopenCount += 1;
    },
    onSecondInstance: (launch) => {
      launches.push(launch);
    },
  });

  expect(mockApp.reopenListeners.size).toBe(1);
  expect(mockApp.secondInstanceListeners.size).toBe(1);

  // Simulate macOS Dock reopen or Windows/Linux secondary launch reopen
  mockApp.emitReopen();
  expect(mockWin.calls).toEqual(["show", "focus"]);
  expect(reopenCount).toBe(1);

  // Simulate Windows/Linux secondInstance payload forwarding
  mockApp.emitSecondInstance({ args: ["--open"], cwd: "/tmp" });
  expect(mockWin.calls).toEqual(["show", "focus", "show", "focus"]);
  expect(launches).toEqual([{ args: ["--open"], cwd: "/tmp" }]);

  // Dispose removes listeners cleanly
  dispose();
  expect(mockApp.reopenListeners.size).toBe(0);
  expect(mockApp.secondInstanceListeners.size).toBe(0);

  mockApp.emitReopen();
  mockApp.emitSecondInstance({ args: [], cwd: "" });
  expect(mockWin.calls).toEqual(["show", "focus", "show", "focus"]);
});

test("registerSingleInstanceListeners is a no-op when desktop APIs are unavailable", () => {
  const mockApp = createMockApplication();
  const dispose = registerSingleInstanceListeners({
    isAvailable: false,
    application: mockApp.app,
  });

  expect(mockApp.reopenListeners.size).toBe(0);
  expect(mockApp.secondInstanceListeners.size).toBe(0);
  dispose();
});
