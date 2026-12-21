/**
 * OAuth 2.0 tokens: obtained interactively (authorization code, in the
 * system browser) or directly (client credentials, password), stored through
 * the StoreAdapter (`oauth-tokens`), refreshed before they expire, and
 * fetched once even when many requests need the same token at the same time.
 */

import { batch, signal } from "nsh";
import { OAuthCallback } from "rustman/native";
import { AuthError } from "../engine/auth";
import { createStoreAdapter } from "../storage/adapter";
import type { StoreAdapter } from "../types/contracts";
import type { OAuth2AuthConfig, OAuth2Token } from "../types/models";
import { createId } from "../types/models";
import {
  buildAuthorizationUrl,
  codeGrantParams,
  createPkcePair,
  directGrantParams,
  loopbackTarget,
  parseRedirect,
  randomToken,
  refreshGrantParams,
  requestToken,
  tokenFingerprint,
} from "./oauth2";
import type { TokenResponse } from "./oauth2";

export const OAUTH_TOKENS_STORAGE_KEY = "oauth-tokens";
/** Tokens expiring sooner than this are refreshed first. */
export const REFRESH_MARGIN_MS = 60_000;

export interface CallbackBridge {
  start(port: number, path: string, timeoutMs: number): Promise<{ id: string; port: number }>;
  wait(id: string): Promise<string>;
  cancel(id: string): unknown;
}

export interface AuthorizationSession {
  id: string;
  configKey: string;
  authUrl: string;
  /** `loopback`: Rustman receives the redirect; `manual`: the user pastes it. */
  mode: "loopback" | "manual";
  redirectUri: string;
}

export interface OAuthStoreOptions {
  storeAdapter?: StoreAdapter;
  /** The fetch of token requests (default: NSH's fetch). */
  fetchImpl?: () => typeof fetch;
  callback?: CallbackBridge | null;
  /** Opens the authorization URL in the system browser. */
  openUrl?: (url: string) => unknown;
  now?: () => number;
  skipHydration?: boolean;
  /** How long to wait for the browser redirect (default 5 minutes). */
  authorizationTimeoutMs?: number;
}

export interface OAuthStore {
  ready(): boolean;
  tokens(): OAuth2Token[];
  /** The newest token stored for a (resolved) config. */
  tokenFor(cfg: OAuth2AuthConfig): OAuth2Token | null;
  /** A usable access token: stored, refreshed, or (client credentials / password) fetched. */
  getToken(cfg: OAuth2AuthConfig, ctx: { interactive: boolean }): Promise<{ accessToken: string; tokenType: string }>;
  /** Gets a new token now ("Get New Access Token"); the authorization code grant opens the browser. */
  obtainToken(cfg: OAuth2AuthConfig): Promise<OAuth2Token>;
  /** The authorization waiting for its redirect, if any. */
  pendingAuthorization(): AuthorizationSession | null;
  /** Completes a manual authorization with the URL the browser was redirected to. */
  submitRedirectUrl(url: string): void;
  cancelAuthorization(): void;
  refreshToken(tokenId: string, cfg?: OAuth2AuthConfig): Promise<OAuth2Token>;
  deleteToken(tokenId: string): void;
  clearTokens(): void;
  flush(): Promise<void>;
}

function detectCallbackBridge(): CallbackBridge | null {
  try {
    if (typeof OAuthCallback !== "undefined" && OAuthCallback && typeof OAuthCallback.start === "function") {
      return OAuthCallback as unknown as CallbackBridge;
    }
  } catch {
    // Not part of this build.
  }
  return null;
}

function sanitizeToken(raw: unknown): OAuth2Token | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as Record<string, unknown>;
  if (typeof t.accessToken !== "string" || typeof t.key !== "string") return null;
  return {
    id: typeof t.id === "string" ? t.id : createId("tok"),
    key: t.key,
    name: typeof t.name === "string" ? t.name : "Token",
    accessToken: t.accessToken,
    ...(typeof t.refreshToken === "string" && t.refreshToken ? { refreshToken: t.refreshToken } : {}),
    tokenType: typeof t.tokenType === "string" ? t.tokenType : "Bearer",
    ...(typeof t.scope === "string" ? { scope: t.scope } : {}),
    expiresAt: typeof t.expiresAt === "number" ? t.expiresAt : null,
    obtainedAt: typeof t.obtainedAt === "number" ? t.obtainedAt : 0,
    ...(typeof t.raw === "string" ? { raw: t.raw } : {}),
  };
}

export function createOAuthStore(options?: OAuthStoreOptions): OAuthStore {
  const adapter = options?.storeAdapter ?? createStoreAdapter();
  const getFetch = options?.fetchImpl ?? (() => fetch);
  const callback = options?.callback !== undefined ? options.callback : detectCallbackBridge();
  const now = options?.now ?? (() => Date.now());
  const timeoutMs = options?.authorizationTimeoutMs ?? 300_000;

  const ready = signal(Boolean(options?.skipHydration));
  const tokens = signal<OAuth2Token[]>([]);
  const pending = signal<AuthorizationSession | null>(null);
  const inflight = new Map<string, Promise<OAuth2Token>>();
  let manualResolver: ((url: string) => void) | null = null;
  let cancelPending: (() => void) | null = null;
  let saving: Promise<void> = Promise.resolve();
  let changedBeforeHydration = false;

  function persist(): void {
    const snapshot = tokens().map((t) => ({ ...t }));
    saving = saving
      .then(() => adapter.writeJson(OAUTH_TOKENS_STORAGE_KEY, snapshot))
      .catch(() => {
        // Best effort; tokens can be obtained again.
      });
  }

  function tokenFor(cfg: OAuth2AuthConfig): OAuth2Token | null {
    const key = tokenFingerprint(cfg);
    let best: OAuth2Token | null = null;
    for (const t of tokens()) {
      if (t.key === key && (!best || t.obtainedAt > best.obtainedAt)) best = t;
    }
    return best;
  }

  function store(cfg: OAuth2AuthConfig, response: TokenResponse, replacing?: OAuth2Token): OAuth2Token {
    const obtainedAt = now();
    const token: OAuth2Token = {
      id: replacing?.id ?? createId("tok"),
      key: tokenFingerprint(cfg),
      name: cfg.tokenName.trim() || replacing?.name || `${cfg.clientId || "OAuth 2.0"} (${cfg.grantType})`,
      accessToken: response.accessToken,
      // A refresh response without a new refresh token keeps the old one.
      ...((response.refreshToken ?? replacing?.refreshToken) ? { refreshToken: response.refreshToken ?? replacing?.refreshToken } : {}),
      tokenType: response.tokenType,
      ...(response.scope ?? replacing?.scope ? { scope: response.scope ?? replacing?.scope } : {}),
      expiresAt: response.expiresIn ? obtainedAt + response.expiresIn * 1000 : null,
      obtainedAt,
      raw: response.raw,
    };
    changedBeforeHydration = true;
    tokens.update((list) => [token, ...list.filter((t) => t.id !== token.id)]);
    persist();
    return token;
  }

  /** Runs `work` once per key at a time; concurrent callers share its result. */
  function singleFlight(key: string, work: () => Promise<OAuth2Token>): Promise<OAuth2Token> {
    const running = inflight.get(key);
    if (running) return running;
    const task = work().finally(() => inflight.delete(key));
    inflight.set(key, task);
    return task;
  }

  function expiringSoon(token: OAuth2Token): boolean {
    return token.expiresAt !== null && token.expiresAt - now() < REFRESH_MARGIN_MS;
  }

  async function refresh(cfg: OAuth2AuthConfig, token: OAuth2Token): Promise<OAuth2Token> {
    if (!token.refreshToken) throw new AuthError("This token has no refresh token.");
    const response = await requestToken(cfg, refreshGrantParams(cfg, token.refreshToken), getFetch());
    return store(cfg, response, token);
  }

  async function authorizeInteractively(cfg: OAuth2AuthConfig): Promise<OAuth2Token> {
    if (!cfg.authUrl.trim()) throw new AuthError("OAuth 2.0: the authorization URL is empty.");
    cancelPending?.();
    const state = cfg.state.trim() || randomToken(16);
    const pkce = cfg.usePkce ? await createPkcePair(cfg.pkceMethod) : null;
    const loopback = callback ? loopbackTarget(cfg.callbackUrl) : null;

    let redirectUri = cfg.callbackUrl.trim();
    let redirect: Promise<string>;
    let listenerId: string | null = null;
    if (loopback && callback) {
      const listener = await callback.start(loopback.port, loopback.path, timeoutMs);
      listenerId = listener.id;
      const parsed = new URL(redirectUri);
      parsed.port = String(listener.port);
      redirectUri = parsed.toString();
      redirect = callback.wait(listener.id);
    } else {
      redirect = new Promise<string>((resolve) => {
        manualResolver = resolve;
      });
    }

    const authUrl = buildAuthorizationUrl(cfg, {
      redirectUri,
      state,
      ...(pkce ? { codeChallenge: pkce.challenge, codeChallengeMethod: cfg.pkceMethod } : {}),
    });
    const session: AuthorizationSession = {
      id: createId("authz"),
      configKey: tokenFingerprint(cfg),
      authUrl,
      mode: loopback && callback ? "loopback" : "manual",
      redirectUri,
    };
    const cancelled = new Promise<never>((_, reject) => {
      cancelPending = () => {
        if (listenerId && callback) void callback.cancel(listenerId);
        reject(new AuthError("The authorization was cancelled."));
      };
    });
    pending.set(session);
    try {
      options?.openUrl?.(authUrl);
      const redirectedTo = await Promise.race([redirect, cancelled]);
      const code = parseRedirect(redirectedTo, state);
      const response = await requestToken(cfg, codeGrantParams(code, redirectUri, pkce?.verifier), getFetch());
      return store(cfg, response);
    } finally {
      batch(() => {
        if (pending()?.id === session.id) pending.set(null);
      });
      manualResolver = null;
      cancelPending = null;
    }
  }

  async function obtain(cfg: OAuth2AuthConfig): Promise<OAuth2Token> {
    if (cfg.grantType === "authorization_code") return authorizeInteractively(cfg);
    const response = await requestToken(cfg, directGrantParams(cfg), getFetch());
    return store(cfg, response, tokenFor(cfg) ?? undefined);
  }

  if (!options?.skipHydration) {
    void (async () => {
      try {
        const saved = await adapter.readJson<unknown[]>(OAUTH_TOKENS_STORAGE_KEY);
        if (Array.isArray(saved) && !changedBeforeHydration) {
          tokens.set(saved.map(sanitizeToken).filter((t): t is OAuth2Token => t !== null));
        }
      } catch {
        // Start without tokens.
      } finally {
        ready.set(true);
      }
    })();
  }

  return {
    ready,
    tokens,
    tokenFor,

    async getToken(cfg, ctx) {
      const key = tokenFingerprint(cfg);
      const current = tokenFor(cfg);
      if (current && !expiringSoon(current)) {
        return { accessToken: current.accessToken, tokenType: current.tokenType };
      }
      if (current?.refreshToken && cfg.autoRefresh) {
        try {
          const refreshed = await singleFlight(key, () => refresh(cfg, current));
          return { accessToken: refreshed.accessToken, tokenType: refreshed.tokenType };
        } catch (err) {
          // A refresh token that no longer works falls through to a new grant.
          if (cfg.grantType === "authorization_code") throw err;
        }
      }
      if (cfg.grantType !== "authorization_code") {
        const fresh = await singleFlight(key, () => obtain(cfg));
        return { accessToken: fresh.accessToken, tokenType: fresh.tokenType };
      }
      if (current && current.expiresAt !== null && current.expiresAt > now()) {
        // Still valid, only close to expiry, and no way to refresh it.
        return { accessToken: current.accessToken, tokenType: current.tokenType };
      }
      if (ctx.interactive) {
        throw new AuthError(
          current
            ? "OAuth 2.0: the access token expired and cannot be refreshed. Click Get New Access Token in the Auth tab."
            : "OAuth 2.0: no access token yet. Click Get New Access Token in the Auth tab.",
          "oauth2_interaction_required",
        );
      }
      throw new AuthError("OAuth 2.0 authorization needs a user to sign in (authorization code grant).", "oauth2_interaction_required");
    },

    obtainToken(cfg) {
      return singleFlight(tokenFingerprint(cfg), () => obtain(cfg));
    },

    pendingAuthorization: pending,

    submitRedirectUrl(url: string) {
      manualResolver?.(url);
    },

    cancelAuthorization() {
      cancelPending?.();
    },

    async refreshToken(tokenId, cfg) {
      const token = tokens().find((t) => t.id === tokenId);
      if (!token) throw new AuthError("The token no longer exists.");
      if (!cfg) throw new AuthError("Open the request that uses this token to refresh it.");
      return singleFlight(token.key, () => refresh(cfg, token));
    },

    deleteToken(tokenId) {
      changedBeforeHydration = true;
      tokens.update((list) => list.filter((t) => t.id !== tokenId));
      persist();
    },

    clearTokens() {
      changedBeforeHydration = true;
      tokens.set([]);
      persist();
    },

    async flush() {
      await saving;
    },
  };
}
