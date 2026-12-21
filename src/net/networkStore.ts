/**
 * Network preferences and the workspace cookie jar.
 *
 * Requests go through Rustman's HTTP engine (the Rust extension's
 * `HttpEngine`) unless the user picks the system network stack. The engine's
 * `workspace` jar holds the cookies of manual sends; it is saved through the
 * StoreAdapter (`http-cookies`) a second after a change and restored at
 * startup.
 *
 * `auto` follows the same rule as storage: the engine when the app has a
 * data directory and the native module, otherwise (headless tests) the
 * system stack, whose `fetch` `nsh test` can stub.
 */

import { batch, computed, signal } from "nsh";
import { HttpEngine } from "rustman/native";
import type { HttpCookie } from "rustman/native";
import { createNativeFetch, systemFetch } from "../engine/transport";
import { createStoreAdapter, detectProcessDataDir } from "../storage/adapter";
import type {
  HttpEngineKind,
  HttpEnginePreference,
  NetworkNativeBridge,
  NetworkPreferences,
  NetworkStore,
  NetworkStoreOptions,
  RunTransportSession,
} from "./types";

export const NETWORK_PREFS_STORAGE_KEY = "network-prefs";
export const COOKIES_STORAGE_KEY = "http-cookies";
export const WORKSPACE_JAR_ID = "workspace";

export function detectNativeHttpBridge(): NetworkNativeBridge | null {
  try {
    if (
      typeof HttpEngine !== "undefined" &&
      HttpEngine !== null &&
      typeof (HttpEngine as unknown as Partial<NetworkNativeBridge>).execute === "function"
    ) {
      return HttpEngine as unknown as NetworkNativeBridge;
    }
  } catch {
    // The native module is not part of this build.
  }
  return null;
}

function normalizePreferences(raw: Partial<NetworkPreferences> | null): NetworkPreferences {
  const engine = raw?.engine;
  return {
    engine: engine === "native" || engine === "system" ? engine : "auto",
    engineNoticeShown: raw?.engineNoticeShown === true,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error && err.message ? err.message : String(err);
}

export function createNetworkStore(options?: NetworkStoreOptions): NetworkStore {
  const bridge = options?.bridge !== undefined ? options.bridge : detectNativeHttpBridge();
  const adapter = options?.storeAdapter ?? createStoreAdapter();
  const hasDataDir = options?.hasDataDir ?? detectProcessDataDir() !== null;
  const fallbackFetch = options?.systemFetch ?? systemFetch;
  const jarSaveDebounceMs = Math.max(0, options?.jarSaveDebounceMs ?? 1000);
  const notify = options?.onNotify;

  const ready = signal(Boolean(options?.skipHydration));
  const preference = signal<HttpEnginePreference>("auto");
  const noticeShown = signal(false);
  const cookies = signal<HttpCookie[]>([]);
  const cookiesLoading = signal(false);
  const cookieError = signal<string | null>(null);

  const engine = computed<HttpEngineKind>(() => {
    if (!bridge) return "system";
    const pref = preference();
    if (pref === "auto") return hasDataDir ? "native" : "system";
    return pref;
  });

  // The stored jar replaces the engine's on hydration; saving before that
  // would overwrite the stored cookies with an empty jar.
  let jarRestored = Boolean(options?.skipHydration);
  let saveTimer: number | undefined;
  let saving: Promise<void> | null = null;
  let userChangedPrefs = false;

  function persistPrefs(): void {
    const snapshot: NetworkPreferences = {
      engine: preference(),
      engineNoticeShown: noticeShown(),
    };
    void adapter.writeJson(NETWORK_PREFS_STORAGE_KEY, snapshot).catch(() => {
      // Best-effort preference write.
    });
  }

  async function saveJarNow(): Promise<void> {
    if (!bridge || !jarRestored) return;
    const run = (async () => {
      try {
        const json = await bridge.exportJar(WORKSPACE_JAR_ID);
        await adapter.writeJson(COOKIES_STORAGE_KEY, json);
      } catch {
        // Cookies are restored best effort; a failed save keeps the last one.
      }
    })();
    saving = run;
    await run;
    if (saving === run) saving = null;
  }

  function scheduleJarSave(): void {
    if (!bridge) return;
    if (saveTimer !== undefined) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      void saveJarNow();
    }, jarSaveDebounceMs);
  }

  const nativeFetch = bridge
    ? createNativeFetch(bridge, {
        jarId: WORKSPACE_JAR_ID,
        onJarChanged: () => scheduleJarSave(),
      })
    : null;

  async function refreshCookies(): Promise<void> {
    if (!bridge) {
      cookies.set([]);
      return;
    }
    cookiesLoading.set(true);
    try {
      const list = await bridge.listCookies(WORKSPACE_JAR_ID);
      batch(() => {
        cookies.set(list);
        cookieError.set(null);
      });
    } catch (err) {
      cookieError.set(errorMessage(err));
    } finally {
      cookiesLoading.set(false);
    }
  }

  function maybeShowEngineNotice(): void {
    if (noticeShown() || engine() !== "native" || !hasDataDir) return;
    noticeShown.set(true);
    persistPrefs();
    notify?.(
      "Requests now use Rustman's HTTP engine with its own cookie jar (see Cookies). You can switch back to the system network stack in Settings.",
      "info",
    );
  }

  if (!options?.skipHydration) {
    void (async () => {
      try {
        const saved = await adapter.readJson<Partial<NetworkPreferences>>(
          NETWORK_PREFS_STORAGE_KEY,
        );
        if (!userChangedPrefs) {
          const prefs = normalizePreferences(saved);
          batch(() => {
            preference.set(prefs.engine);
            noticeShown.set(prefs.engineNoticeShown);
          });
        }
      } catch {
        // Defaults.
      }
      if (bridge) {
        try {
          const json = await adapter.readJson<string>(COOKIES_STORAGE_KEY);
          if (typeof json === "string" && json.trim()) {
            await bridge.importJar(WORKSPACE_JAR_ID, json);
          }
        } catch {
          // A jar that does not load starts empty.
        }
      }
      jarRestored = true;
      ready.set(true);
      maybeShowEngineNotice();
    })();
  }

  return {
    ready,
    nativeAvailable: () => bridge !== null,
    enginePreference: preference,
    engine,

    setEnginePreference(pref: HttpEnginePreference): void {
      userChangedPrefs = true;
      preference.set(pref);
      persistPrefs();
    },

    fetchImpl(): typeof fetch {
      return engine() === "native" && nativeFetch ? nativeFetch : fallbackFetch;
    },

    cookies,
    cookiesLoading,
    cookieError,
    refreshCookies,

    async addCookie(url: string, setCookie: string): Promise<boolean> {
      if (!bridge) return false;
      try {
        await bridge.setCookie(WORKSPACE_JAR_ID, url.trim(), setCookie.trim());
        cookieError.set(null);
        scheduleJarSave();
        await refreshCookies();
        return true;
      } catch (err) {
        cookieError.set(errorMessage(err));
        return false;
      }
    },

    async deleteCookie(cookie: HttpCookie): Promise<void> {
      if (!bridge) return;
      try {
        await bridge.deleteCookie(WORKSPACE_JAR_ID, cookie.domain, cookie.path, cookie.name);
        scheduleJarSave();
      } catch (err) {
        cookieError.set(errorMessage(err));
      }
      await refreshCookies();
    },

    async clearCookies(domain?: string): Promise<void> {
      if (!bridge) return;
      try {
        await bridge.clearCookies(WORKSPACE_JAR_ID, domain ?? null);
        scheduleJarSave();
      } catch (err) {
        cookieError.set(errorMessage(err));
      }
      await refreshCookies();
    },

    async openRunSession(copyWorkspaceCookies: boolean): Promise<RunTransportSession> {
      if (!bridge || engine() !== "native") {
        return { fetchImpl: fallbackFetch, jarId: null, dispose: async () => undefined };
      }
      const jarId = await bridge.createJar(copyWorkspaceCookies ? WORKSPACE_JAR_ID : null);
      let disposed = false;
      return {
        fetchImpl: createNativeFetch(bridge, { jarId }),
        jarId,
        async dispose(): Promise<void> {
          if (disposed) return;
          disposed = true;
          await bridge.dropJar(jarId);
        },
      };
    },

    async cookieHeaderFor(url: string): Promise<string> {
      if (!bridge || engine() !== "native") return "";
      try {
        return await bridge.cookieHeader(WORKSPACE_JAR_ID, url);
      } catch {
        return "";
      }
    },

    async flush(): Promise<void> {
      if (saveTimer !== undefined) {
        clearTimeout(saveTimer);
        saveTimer = undefined;
        await saveJarNow();
      }
      if (saving) await saving;
    },
  };
}
