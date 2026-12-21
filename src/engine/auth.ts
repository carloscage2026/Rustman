/**
 * Request authentication shared by HTTP requests, WebSocket handshakes and
 * cURL export.
 *
 * - Inheritance: a request (or folder) set to `inherit` uses the nearest
 *   folder's or the collection's auth.
 * - Static auth (Bearer, Basic, API Key, OAuth 2.0, JWT) becomes headers or
 *   query parameters before the request is sent; OAuth 2.0 tokens come from
 *   the token store and JWTs are signed by the native `AuthSigner`.
 * - Request-dependent auth (Digest, AWS SigV4, Hawk, OAuth 1.0a) is a spec
 *   the native HTTP engine signs per hop with the final body (Digest answers
 *   the server's challenge). With the system stack, SigV4, Hawk and OAuth
 *   1.0a are signed up front instead; Digest needs the engine.
 */

import { AuthSigner } from "rustman/native";
import type {
  AuthConfig,
  AuthType,
  OAuth2AuthConfig,
} from "../types/models";
import {
  cloneAuth,
  createDefaultAuth,
  createDefaultAwsV4Auth,
  createDefaultDigestAuth,
  createDefaultHawkAuth,
  createDefaultJwtAuth,
  createDefaultOAuth1Auth,
  createDefaultOAuth2Auth,
} from "../types/models";
import type { ResolvedScopeChain } from "./collectionTree";

export const AUTH_TYPE_OPTIONS: { value: AuthType; label: string }[] = [
  { value: "inherit", label: "Inherit from parent" },
  { value: "none", label: "No Auth" },
  { value: "bearer", label: "Bearer Token" },
  { value: "basic", label: "Basic Auth" },
  { value: "apikey", label: "API Key" },
  { value: "oauth2", label: "OAuth 2.0" },
  { value: "jwt", label: "JWT Bearer" },
  { value: "digest", label: "Digest Auth" },
  { value: "awsv4", label: "AWS Signature" },
  { value: "hawk", label: "Hawk Authentication" },
  { value: "oauth1", label: "OAuth 1.0" },
];

/** Signed per request by the HTTP engine (or up front for the system stack). */
export const DYNAMIC_AUTH_TYPES: ReadonlySet<AuthType> = new Set(["digest", "awsv4", "hawk", "oauth1"]);

export interface AuthSource {
  kind: "request" | "folder" | "collection" | "none";
  name: string;
  id?: string;
}

/**
 * The auth a request sends: its own, or for `inherit` the nearest folder's
 * (innermost first) or the collection's. Without a parent that sets one,
 * `inherit` sends nothing.
 */
export function resolveEffectiveAuth(
  auth: AuthConfig,
  chain: ResolvedScopeChain,
): { auth: AuthConfig; source: AuthSource } {
  if (auth.type !== "inherit") return { auth, source: { kind: "request", name: "" } };
  for (let i = chain.ancestorFolders.length - 1; i >= 0; i--) {
    const folder = chain.ancestorFolders[i];
    if (folder.auth && folder.auth.type !== "inherit") {
      return { auth: cloneAuth(folder.auth), source: { kind: "folder", name: folder.name, id: folder.id } };
    }
  }
  const col = chain.collection;
  if (col?.auth && col.auth.type !== "inherit") {
    return { auth: cloneAuth(col.auth), source: { kind: "collection", name: col.name, id: col.id } };
  }
  return { auth: createDefaultAuth("none"), source: { kind: "none", name: "" } };
}

export interface AuthSignerBridge {
  jwt(configJson: string): Promise<string>;
  sign(authJson: string, requestJson: string, body?: Uint8Array | null): Promise<string>;
}

export interface AuthRuntime {
  /** The access token for an OAuth 2.0 config, fetched or refreshed as the store allows. */
  oauth2Token?: (
    config: OAuth2AuthConfig,
    ctx: { interactive: boolean },
  ) => Promise<{ accessToken: string; tokenType?: string }>;
  /** JWT signing and up-front request signing (default: the native `AuthSigner`). */
  signer?: AuthSignerBridge | null;
  /** A user is waiting (manual send): missing interactive tokens explain what to click. */
  interactive?: boolean;
}

/** An auth failure; `code` is `oauth2_interaction_required` when only a user can get a token. */
export class AuthError extends Error {
  readonly code: string;

  constructor(message: string, code = "auth_failed") {
    super(message);
    this.name = "AuthError";
    this.code = code;
  }
}

export type DynamicAuthSpec = { type: "digest" | "awsv4" | "hawk" | "oauth1" } & Record<string, unknown>;

export interface AppliedAuth {
  /** Set unless the request names the header itself. */
  headers: { name: string; value: string }[];
  query: { key: string; value: string }[];
  dynamic: DynamicAuthSpec | null;
}

const NONE: AppliedAuth = { headers: [], query: [], dynamic: null };

export function detectNativeAuthSigner(): AuthSignerBridge | null {
  try {
    if (
      typeof AuthSigner !== "undefined" &&
      AuthSigner !== null &&
      typeof (AuthSigner as Partial<AuthSignerBridge>).jwt === "function"
    ) {
      return AuthSigner as AuthSignerBridge;
    }
  } catch {
    // Not part of this build.
  }
  return null;
}

/** Encodes an arbitrary UTF-8 string to Base64 without failing on non-Latin1 characters. */
export function encodeBase64Utf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/** Bearer, Basic and API Key: what they add, synchronously. */
export function applySimpleAuth(auth: AuthConfig): AppliedAuth {
  switch (auth.type) {
    case "bearer":
      return auth.bearerToken.length > 0
        ? { ...NONE, headers: [{ name: "Authorization", value: `Bearer ${auth.bearerToken}` }] }
        : NONE;
    case "basic":
      return auth.basicUsername.length > 0 || auth.basicPassword.length > 0
        ? {
            ...NONE,
            headers: [
              {
                name: "Authorization",
                value: `Basic ${encodeBase64Utf8(`${auth.basicUsername}:${auth.basicPassword}`)}`,
              },
            ],
          }
        : NONE;
    case "apikey": {
      const name = auth.apiKeyName.trim();
      if (!name) return NONE;
      return auth.apiKeyIn === "query"
        ? { ...NONE, query: [{ key: name, value: auth.apiKeyValue }] }
        : { ...NONE, headers: [{ name, value: auth.apiKeyValue }] };
    }
    default:
      return NONE;
  }
}

/** The spec the HTTP engine (or `AuthSigner.sign`) signs with. */
export function dynamicAuthSpec(auth: AuthConfig): DynamicAuthSpec | null {
  switch (auth.type) {
    case "digest":
      return { type: "digest", ...(auth.digest ?? createDefaultDigestAuth()) };
    case "awsv4":
      return { type: "awsv4", ...(auth.awsv4 ?? createDefaultAwsV4Auth()) };
    case "hawk":
      return { type: "hawk", ...(auth.hawk ?? createDefaultHawkAuth()) };
    case "oauth1":
      return { type: "oauth1", ...(auth.oauth1 ?? createDefaultOAuth1Auth()) };
    default:
      return null;
  }
}

function tokenPlacement(
  token: string,
  prefix: string,
  addTo: "header" | "query",
  queryParam: string,
): AppliedAuth {
  if (addTo === "query") {
    return { ...NONE, query: [{ key: queryParam.trim() || "access_token", value: token }] };
  }
  const p = prefix.trim();
  return { ...NONE, headers: [{ name: "Authorization", value: p ? `${p} ${token}` : token }] };
}

/**
 * What `auth` (already resolved and interpolated) adds to a request. Throws
 * `AuthError` when it cannot get a token or sign.
 */
export async function applyAuth(auth: AuthConfig, runtime?: AuthRuntime): Promise<AppliedAuth> {
  switch (auth.type) {
    case "oauth2": {
      const cfg = auth.oauth2 ?? createDefaultOAuth2Auth();
      let token = cfg.accessToken.trim();
      if (!token) {
        if (!runtime?.oauth2Token) {
          throw new AuthError("OAuth 2.0: no access token. Get one in the request's Auth tab.");
        }
        token = (await runtime.oauth2Token(cfg, { interactive: runtime.interactive ?? true })).accessToken;
      }
      return tokenPlacement(token, cfg.headerPrefix, cfg.addTokenTo, cfg.queryParamName);
    }
    case "jwt": {
      const cfg = auth.jwt ?? createDefaultJwtAuth();
      const signer = runtime?.signer !== undefined ? runtime.signer : detectNativeAuthSigner();
      if (!signer) throw new AuthError("JWT signing needs Rustman's native module.");
      let token: string;
      try {
        token = await signer.jwt(
          JSON.stringify({
            algorithm: cfg.algorithm,
            secret: cfg.secret,
            secretBase64: cfg.secretBase64,
            privateKey: cfg.privateKey,
            header: cfg.header,
            payload: cfg.payload,
            autoIat: cfg.autoIat,
            expiresIn: Math.max(0, Math.floor(cfg.expiresIn || 0)),
            autoJti: cfg.autoJti,
          }),
        );
      } catch (err) {
        throw new AuthError(`JWT: ${err instanceof Error ? err.message : String(err)}`);
      }
      return tokenPlacement(token, cfg.headerPrefix, cfg.addTo, cfg.queryParamName);
    }
    case "digest":
    case "awsv4":
    case "hawk":
    case "oauth1":
      return { ...NONE, dynamic: dynamicAuthSpec(auth) };
    default:
      return applySimpleAuth(auth);
  }
}

/**
 * Signs a request for the system network stack (which cannot sign per hop).
 * `body` is `null` when it cannot be hashed (form-data), which AWS SigV4
 * signs as `UNSIGNED-PAYLOAD`.
 */
export async function signUpFront(
  spec: DynamicAuthSpec,
  request: { method: string; url: string; headers: { name: string; value: string }[] },
  body: Uint8Array | null,
  signer: AuthSignerBridge | null,
): Promise<{ headers: { name: string; value: string }[]; url?: string; bodyText?: string }> {
  if (spec.type === "digest") {
    throw new AuthError(
      "HTTP Digest authentication needs Rustman's HTTP engine; switch to it in Settings → HTTP engine.",
    );
  }
  if (!signer) throw new AuthError("Request signing needs Rustman's native module.");
  const effectiveSpec = spec.type === "awsv4" && body === null ? { ...spec, unsignedPayload: true } : spec;
  let out: { headers: [string, string][]; url?: string; bodyText?: string };
  try {
    out = JSON.parse(
      await signer.sign(
        JSON.stringify(effectiveSpec),
        JSON.stringify({
          method: request.method,
          url: request.url,
          headers: request.headers.map((h) => [h.name, h.value]),
        }),
        body,
      ),
    );
  } catch (err) {
    throw new AuthError(err instanceof Error ? err.message : String(err));
  }
  return {
    headers: out.headers.map(([name, value]) => ({ name, value })),
    ...(out.url ? { url: out.url } : {}),
    ...(out.bodyText !== undefined ? { bodyText: out.bodyText } : {}),
  };
}
