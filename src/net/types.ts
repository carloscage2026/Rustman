import type { HttpCookie } from "rustman/native";
import type { NativeHttpBridge } from "../engine/transport";
import type { StoreAdapter } from "../types/contracts";

export type HttpEngineKind = "native" | "system";

/** `auto`: Rustman's engine in the app, the system stack in headless tests. */
export type HttpEnginePreference = "auto" | HttpEngineKind;

export interface NetworkPreferences {
  engine: HttpEnginePreference;
  /** The one-time notice about the switch to Rustman's engine was shown. */
  engineNoticeShown: boolean;
}

/** The cookie-jar part of the native `HttpEngine` module. */
export interface CookieJarBridge {
  createJar(copyFrom?: string | null): Promise<string>;
  dropJar(jarId: string): Promise<boolean>;
  listCookies(jarId: string): Promise<HttpCookie[]>;
  setCookie(jarId: string, url: string, setCookie: string): Promise<void>;
  deleteCookie(jarId: string, domain: string, path: string, name: string): Promise<boolean>;
  clearCookies(jarId: string, domain?: string | null): Promise<number>;
  exportJar(jarId: string): Promise<string>;
  importJar(jarId: string, json: string): Promise<number>;
  cookieHeader(jarId: string, url: string): Promise<string>;
}

export type NetworkNativeBridge = NativeHttpBridge & CookieJarBridge;

export interface RunTransportSession {
  fetchImpl: typeof fetch;
  /** The run's jar in the engine, `null` with the system stack. */
  jarId: string | null;
  dispose(): Promise<void>;
}

export interface NetworkStoreOptions {
  /** The native engine, or `null` for none (default: `rustman/native`'s `HttpEngine` when present). */
  bridge?: NetworkNativeBridge | null;
  storeAdapter?: StoreAdapter;
  /** Whether the app has a data directory (default: `process.dataDir` is set). */
  hasDataDir?: boolean;
  /** The system stack's fetch (default: NSH's fetch with the URL cache bypassed). */
  systemFetch?: typeof fetch;
  skipHydration?: boolean;
  /** Delay before the workspace jar is saved after a change (default 1000 ms). */
  jarSaveDebounceMs?: number;
  onNotify?: (text: string, kind: "info" | "success" | "error") => void;
}

export interface NetworkStore {
  ready(): boolean;
  nativeAvailable(): boolean;
  enginePreference(): HttpEnginePreference;
  /** The engine requests use now. */
  engine(): HttpEngineKind;
  setEnginePreference(pref: HttpEnginePreference): void;
  /** The fetch of manual sends: the engine with the workspace jar, or the system stack. */
  fetchImpl(): typeof fetch;

  /** The workspace jar's cookies as last listed. */
  cookies(): HttpCookie[];
  cookiesLoading(): boolean;
  cookieError(): string | null;
  refreshCookies(): Promise<void>;
  /** Stores `setCookie` (a `Set-Cookie` value) as if `url` sent it; false when rejected. */
  addCookie(url: string, setCookie: string): Promise<boolean>;
  deleteCookie(cookie: HttpCookie): Promise<void>;
  /** Clears every cookie, or those of `domain`. */
  clearCookies(domain?: string): Promise<void>;
  /** The workspace jar's `Cookie` header for `url` (WebSocket handshakes); empty with the system stack. */
  cookieHeaderFor(url: string): Promise<string>;
  /**
   * A transport for a test run with its own cookie jar: empty, or a copy of
   * the workspace jar's cookies (`copyWorkspaceCookies`). The run's cookies
   * are never written back; `dispose` drops the jar. With the system stack
   * it is the system fetch and the OS's cookies.
   */
  openRunSession(copyWorkspaceCookies: boolean): Promise<RunTransportSession>;
  /** Saves a pending jar change now. */
  flush(): Promise<void>;
}
