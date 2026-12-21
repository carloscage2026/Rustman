/**
 * OAuth 2.0 protocol helpers (RFC 6749, PKCE per RFC 7636, loopback
 * redirects per RFC 8252). Pure apart from `fetch`, so they are testable with
 * a stub token endpoint.
 */

import { AuthError, encodeBase64Utf8 } from "../engine/auth";
import type { OAuth2AuthConfig } from "../types/models";

export interface TokenResponse {
  accessToken: string;
  refreshToken?: string;
  tokenType: string;
  scope?: string;
  /** Seconds, as the server gave them. */
  expiresIn?: number;
  raw: string;
}

/** `key=value` pairs, one per line or `&`-separated; blank lines are skipped. */
export function parseParamLines(text: string): [string, string][] {
  const out: [string, string][] = [];
  for (const part of text.split(/[\r\n&]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) out.push([trimmed, ""]);
    else out.push([trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim()]);
  }
  return out;
}

/** The token store key of a (resolved) config: tokens are shared by configs that ask for the same thing. */
export function tokenFingerprint(cfg: OAuth2AuthConfig): string {
  return JSON.stringify([
    cfg.grantType,
    cfg.accessTokenUrl.trim(),
    cfg.clientId.trim(),
    cfg.scope.trim(),
    cfg.audience.trim(),
    cfg.resource.trim(),
  ]);
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64Url(buf);
}

/** A PKCE verifier (43 characters) and its challenge. */
export async function createPkcePair(method: "S256" | "plain"): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomToken(32);
  if (method === "plain") return { verifier, challenge: verifier };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

export function buildAuthorizationUrl(
  cfg: OAuth2AuthConfig,
  params: { redirectUri: string; state: string; codeChallenge?: string; codeChallengeMethod?: string },
): string {
  let url: URL;
  try {
    url = new URL(cfg.authUrl.trim());
  } catch {
    throw new AuthError(`OAuth 2.0: invalid authorization URL "${cfg.authUrl}".`);
  }
  const q = url.searchParams;
  q.set("response_type", "code");
  q.set("client_id", cfg.clientId.trim());
  q.set("redirect_uri", params.redirectUri);
  q.set("state", params.state);
  if (cfg.scope.trim()) q.set("scope", cfg.scope.trim());
  if (cfg.audience.trim()) q.set("audience", cfg.audience.trim());
  if (cfg.resource.trim()) q.set("resource", cfg.resource.trim());
  if (params.codeChallenge) {
    q.set("code_challenge", params.codeChallenge);
    q.set("code_challenge_method", params.codeChallengeMethod ?? "S256");
  }
  for (const [k, v] of parseParamLines(cfg.extraAuthParams)) q.set(k, v);
  return url.toString();
}

/** The authorization code of a redirect, after checking `state`. */
export function parseRedirect(redirectUrl: string, expectedState: string): string {
  let url: URL;
  try {
    url = new URL(redirectUrl.trim());
  } catch {
    throw new AuthError("That is not a URL; paste the full address your browser was redirected to.");
  }
  // Implicit-style providers put the parameters in the fragment.
  const params = new URLSearchParams(url.search || (url.hash ? url.hash.slice(1) : ""));
  const error = params.get("error");
  if (error) {
    const description = params.get("error_description");
    throw new AuthError(`OAuth 2.0 authorization failed: ${error}${description ? ` (${description})` : ""}`);
  }
  if (expectedState && params.get("state") !== expectedState) {
    throw new AuthError("OAuth 2.0: the redirect's state does not match; the authorization was not started here.");
  }
  const code = params.get("code");
  if (!code) throw new AuthError("OAuth 2.0: the redirect has no authorization code.");
  return code;
}

/** `client_secret_basic` encodes id and secret form-style before base64 (RFC 6749 §2.3.1). */
function clientBasicHeader(cfg: OAuth2AuthConfig): string {
  const enc = (v: string) => encodeURIComponent(v).replace(/%20/g, "+");
  return `Basic ${encodeBase64Utf8(`${enc(cfg.clientId.trim())}:${enc(cfg.clientSecret)}`)}`;
}

function parseTokenBody(text: string, contentType: string): Record<string, unknown> {
  if (contentType.includes("application/x-www-form-urlencoded") || (!text.trim().startsWith("{") && text.includes("="))) {
    return Object.fromEntries(new URLSearchParams(text).entries());
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Posts `params` to the token endpoint with the client's credentials. */
export async function requestToken(
  cfg: OAuth2AuthConfig,
  params: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<TokenResponse> {
  const url = cfg.accessTokenUrl.trim();
  if (!url) throw new AuthError("OAuth 2.0: the access token URL is empty.");
  const body = new URLSearchParams(params);
  const headers = new Headers({
    Accept: "application/json",
    "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
  });
  if (cfg.clientAuth === "basic" && cfg.clientId.trim()) {
    headers.set("Authorization", clientBasicHeader(cfg));
  } else {
    if (cfg.clientId.trim()) body.set("client_id", cfg.clientId.trim());
    if (cfg.clientSecret) body.set("client_secret", cfg.clientSecret);
  }
  for (const [k, v] of parseParamLines(cfg.extraTokenParams)) body.set(k, v);

  let resp: Response;
  try {
    resp = await fetchImpl(url, { method: "POST", headers, body });
  } catch (err) {
    throw new AuthError(`OAuth 2.0 token request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const text = await resp.text();
  const data = parseTokenBody(text, resp.headers.get("content-type") ?? "");
  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  if (!resp.ok || !accessToken) {
    const error = typeof data.error === "string" ? data.error : `HTTP ${resp.status}`;
    const description = typeof data.error_description === "string" ? ` (${data.error_description})` : "";
    throw new AuthError(`OAuth 2.0 token request failed: ${error}${description}`, error === "invalid_grant" ? "invalid_grant" : "auth_failed");
  }
  const expires = Number(data.expires_in);
  return {
    accessToken,
    ...(typeof data.refresh_token === "string" && data.refresh_token ? { refreshToken: data.refresh_token } : {}),
    tokenType: typeof data.token_type === "string" && data.token_type ? data.token_type : "Bearer",
    ...(typeof data.scope === "string" ? { scope: data.scope } : {}),
    ...(Number.isFinite(expires) && expires > 0 ? { expiresIn: expires } : {}),
    raw: text,
  };
}

function scopeParams(cfg: OAuth2AuthConfig): Record<string, string> {
  return {
    ...(cfg.scope.trim() ? { scope: cfg.scope.trim() } : {}),
    ...(cfg.audience.trim() ? { audience: cfg.audience.trim() } : {}),
    ...(cfg.resource.trim() ? { resource: cfg.resource.trim() } : {}),
  };
}

/** Grants that need no user: client credentials and password. */
export function directGrantParams(cfg: OAuth2AuthConfig): Record<string, string> {
  if (cfg.grantType === "password") {
    return { grant_type: "password", username: cfg.username, password: cfg.password, ...scopeParams(cfg) };
  }
  return { grant_type: "client_credentials", ...scopeParams(cfg) };
}

export function codeGrantParams(code: string, redirectUri: string, verifier?: string): Record<string, string> {
  return {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    ...(verifier ? { code_verifier: verifier } : {}),
  };
}

export function refreshGrantParams(cfg: OAuth2AuthConfig, refreshToken: string): Record<string, string> {
  return { grant_type: "refresh_token", refresh_token: refreshToken, ...(cfg.scope.trim() ? { scope: cfg.scope.trim() } : {}) };
}

/** A loopback redirect URI Rustman can receive itself: its port (0: any) and path. */
export function loopbackTarget(callbackUrl: string): { port: number; path: string } | null {
  try {
    const url = new URL(callbackUrl.trim());
    if (url.protocol !== "http:") return null;
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return null;
    return { port: url.port ? Number(url.port) : 80, path: url.pathname || "/" };
  } catch {
    return null;
  }
}
