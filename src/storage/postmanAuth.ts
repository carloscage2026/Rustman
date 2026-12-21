/**
 * Postman `auth` objects (Collection v2.0/v2.1) to Rustman's AuthConfig and
 * back, for every auth type both support.
 *
 * Inheritance matches Postman: an item without `auth` (or with type
 * `inherit`) uses its parent's; `noauth` sends nothing and stops inheritance.
 */

import type {
  AuthConfig,
  JwtAlgorithm,
  OAuth1SignatureMethod,
  OAuth2GrantType,
} from "../types/models";
import {
  createDefaultAuth,
  createDefaultAwsV4Auth,
  createDefaultHawkAuth,
  createDefaultJwtAuth,
  createDefaultOAuth1Auth,
  createDefaultOAuth2Auth,
} from "../types/models";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function text(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function bool(v: unknown, fallback = false): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return v.trim().toLowerCase() === "true";
  return fallback;
}

/** Postman auth parameters (`[{ key, value }]` or `{ key: value }`) as a map of raw values. */
export function readAuthValues(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!isPlainObject(entry)) continue;
      const key = text(entry.key).trim();
      if (key) out[key] = entry.value;
    }
  } else if (isPlainObject(raw)) {
    for (const [k, v] of Object.entries(raw)) out[k] = v;
  }
  return out;
}

/** Postman request-param arrays (`authRequestParams`, `tokenRequestParams`) as `key=value` lines. */
function paramLines(raw: unknown): string {
  if (!Array.isArray(raw)) return "";
  return raw
    .filter((e) => isPlainObject(e) && e.enabled !== false && text(e.key).trim())
    .map((e) => `${text((e as Record<string, unknown>).key).trim()}=${text((e as Record<string, unknown>).value)}`)
    .join("\n");
}

function linesToParams(lines: string): { key: string; value: string; enabled: boolean; send_as: string }[] {
  return lines
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const eq = l.indexOf("=");
      return {
        key: eq < 0 ? l : l.slice(0, eq).trim(),
        value: eq < 0 ? "" : l.slice(eq + 1).trim(),
        enabled: true,
        send_as: "request_body",
      };
    });
}

const SUPPORTED = new Set(["noauth", "none", "inherit", "bearer", "basic", "apikey", "digest", "awsv4", "hawk", "oauth1", "oauth2", "jwt"]);

const JWT_ALGORITHMS: ReadonlySet<string> = new Set([
  "HS256", "HS384", "HS512", "RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512",
]);

const OAUTH1_METHODS: ReadonlySet<string> = new Set([
  "HMAC-SHA1", "HMAC-SHA256", "HMAC-SHA512", "RSA-SHA1", "RSA-SHA256", "RSA-SHA512", "PLAINTEXT",
]);

/**
 * Rustman auth for a Postman `auth` object. A missing object (or one without
 * a type) gives `missing`: `inherit` for items inside a collection, none at
 * the top. Unsupported types (NTLM, Akamai EdgeGrid, ASAP) become none with
 * a warning.
 */
export function parsePostmanAuthObject(
  raw: unknown,
  missing: "inherit" | "none",
  onWarning?: (message: string) => void,
): AuthConfig {
  const obj = isPlainObject(raw) ? raw : null;
  const type = text(obj?.type).trim().toLowerCase();
  if (!obj || !type) return createDefaultAuth(missing);
  if (!SUPPORTED.has(type)) {
    onWarning?.(`Unsupported auth type "${type}" defaulted to none`);
    return createDefaultAuth("none");
  }
  if (type === "noauth" || type === "none") return createDefaultAuth("none");
  if (type === "inherit") return createDefaultAuth(missing);

  const v = readAuthValues(obj[type]);
  const base = createDefaultAuth();
  switch (type) {
    case "bearer":
      return { ...base, type: "bearer", bearerToken: text(v.token) };
    case "basic":
      return { ...base, type: "basic", basicUsername: text(v.username), basicPassword: text(v.password) };
    case "apikey":
      return {
        ...base,
        type: "apikey",
        apiKeyName: text(v.key) || "X-API-Key",
        apiKeyValue: text(v.value),
        apiKeyIn: text(v.in).trim().toLowerCase() === "query" ? "query" : "header",
      };
    case "digest":
      return { ...base, type: "digest", digest: { username: text(v.username), password: text(v.password) } };
    case "awsv4":
      return {
        ...base,
        type: "awsv4",
        awsv4: {
          ...createDefaultAwsV4Auth(),
          accessKey: text(v.accessKey),
          secretKey: text(v.secretKey),
          sessionToken: text(v.sessionToken),
          region: text(v.region) || "us-east-1",
          service: text(v.service) || "execute-api",
        },
      };
    case "hawk":
      return {
        ...base,
        type: "hawk",
        hawk: {
          ...createDefaultHawkAuth(),
          id: text(v.authId),
          key: text(v.authKey),
          algorithm: text(v.algorithm).toLowerCase() === "sha1" ? "sha1" : "sha256",
          ext: text(v.extraData),
          app: text(v.app),
          dlg: text(v.delegation),
          includePayloadHash: bool(v.includePayloadHash),
        },
      };
    case "oauth1": {
      const method = text(v.signatureMethod).toUpperCase();
      return {
        ...base,
        type: "oauth1",
        oauth1: {
          ...createDefaultOAuth1Auth(),
          consumerKey: text(v.consumerKey),
          consumerSecret: text(v.consumerSecret),
          token: text(v.token),
          tokenSecret: text(v.tokenSecret),
          signatureMethod: (OAUTH1_METHODS.has(method) ? method : "HMAC-SHA1") as OAuth1SignatureMethod,
          privateKey: text(v.privateKey),
          realm: text(v.realm),
          callback: text(v.callback),
          verifier: text(v.verifier),
          version: text(v.version) || "1.0",
          addParamsTo: bool(v.addParamsToHeader, true) ? "header" : "body",
          includeBodyHash: bool(v.includeBodyHash),
        },
      };
    }
    case "oauth2": {
      const grant = text(v.grant_type);
      const grantType: OAuth2GrantType =
        grant === "client_credentials"
          ? "client_credentials"
          : grant === "password_credentials" || grant === "password"
            ? "password"
            : "authorization_code";
      if (grant === "implicit") onWarning?.("OAuth 2.0 implicit grant imported as authorization code with PKCE");
      const defaults = createDefaultOAuth2Auth();
      return {
        ...base,
        type: "oauth2",
        oauth2: {
          ...defaults,
          grantType,
          authUrl: text(v.authUrl),
          accessTokenUrl: text(v.accessTokenUrl),
          callbackUrl: text(v.redirect_uri) || defaults.callbackUrl,
          clientId: text(v.clientId),
          clientSecret: text(v.clientSecret),
          scope: text(v.scope),
          audience: text(v.audience),
          resource: text(v.resource),
          state: text(v.state),
          username: text(v.username),
          password: text(v.password),
          usePkce: grant === "authorization_code_with_pkce" || grant === "implicit" || (grant !== "authorization_code" && defaults.usePkce),
          pkceMethod: text(v.challengeAlgorithm) === "plain" ? "plain" : "S256",
          clientAuth: text(v.client_authentication) === "body" ? "body" : "basic",
          extraAuthParams: paramLines(v.authRequestParams),
          extraTokenParams: paramLines(v.tokenRequestParams),
          headerPrefix: v.headerPrefix === undefined ? "Bearer" : text(v.headerPrefix),
          addTokenTo: text(v.addTokenTo) === "queryParams" ? "query" : "header",
          tokenName: text(v.tokenName),
          accessToken: text(v.accessToken),
        },
      };
    }
    case "jwt": {
      const alg = text(v.algorithm).toUpperCase();
      const defaults = createDefaultJwtAuth();
      return {
        ...base,
        type: "jwt",
        jwt: {
          ...defaults,
          algorithm: (JWT_ALGORITHMS.has(alg) ? alg : "HS256") as JwtAlgorithm,
          secret: text(v.secret),
          secretBase64: bool(v.isSecretBase64Encoded),
          privateKey: text(v.privateKey),
          header: text(v.header) || "{}",
          payload: text(v.payload) || "{}",
          addTo: text(v.addTokenTo) === "queryParam" ? "query" : "header",
          headerPrefix: v.headerPrefix === undefined ? "Bearer" : text(v.headerPrefix),
          queryParamName: text(v.queryParamKey) || defaults.queryParamName,
        },
      };
    }
    default:
      return createDefaultAuth("none");
  }
}

type Param = { key: string; value: unknown; type: string };

function params(entries: [string, unknown][]): Param[] {
  return entries.map(([key, value]) => ({
    key,
    value,
    type: typeof value === "boolean" ? "boolean" : typeof value === "object" ? "any" : "string",
  }));
}

/**
 * The Postman `auth` object for Rustman auth. `inherit` exports as no `auth`
 * key (Postman's inheritance); `none` as `noauth`, so it still stops
 * inheritance after the round trip.
 */
export function exportPostmanAuthObject(auth: AuthConfig | undefined): Record<string, unknown> | undefined {
  if (!auth || auth.type === "inherit") return undefined;
  switch (auth.type) {
    case "none":
      return { type: "noauth" };
    case "bearer":
      return { type: "bearer", bearer: params([["token", auth.bearerToken]]) };
    case "basic":
      return { type: "basic", basic: params([["username", auth.basicUsername], ["password", auth.basicPassword]]) };
    case "apikey":
      return {
        type: "apikey",
        apikey: params([["key", auth.apiKeyName], ["value", auth.apiKeyValue], ["in", auth.apiKeyIn]]),
      };
    case "digest":
      return {
        type: "digest",
        digest: params([["username", auth.digest?.username ?? ""], ["password", auth.digest?.password ?? ""]]),
      };
    case "awsv4": {
      const a = auth.awsv4 ?? createDefaultAwsV4Auth();
      return {
        type: "awsv4",
        awsv4: params([
          ["accessKey", a.accessKey],
          ["secretKey", a.secretKey],
          ["region", a.region],
          ["service", a.service],
          ["sessionToken", a.sessionToken],
        ]),
      };
    }
    case "hawk": {
      const h = auth.hawk ?? createDefaultHawkAuth();
      return {
        type: "hawk",
        hawk: params([
          ["authId", h.id],
          ["authKey", h.key],
          ["algorithm", h.algorithm],
          ["extraData", h.ext],
          ["app", h.app],
          ["delegation", h.dlg],
          ["includePayloadHash", h.includePayloadHash],
        ]),
      };
    }
    case "oauth1": {
      const o = auth.oauth1 ?? createDefaultOAuth1Auth();
      return {
        type: "oauth1",
        oauth1: params([
          ["consumerKey", o.consumerKey],
          ["consumerSecret", o.consumerSecret],
          ["token", o.token],
          ["tokenSecret", o.tokenSecret],
          ["signatureMethod", o.signatureMethod],
          ["privateKey", o.privateKey],
          ["realm", o.realm],
          ["callback", o.callback],
          ["verifier", o.verifier],
          ["version", o.version],
          ["addParamsToHeader", o.addParamsTo === "header"],
          ["includeBodyHash", o.includeBodyHash],
        ]),
      };
    }
    case "oauth2": {
      const o = auth.oauth2 ?? createDefaultOAuth2Auth();
      const grant =
        o.grantType === "client_credentials"
          ? "client_credentials"
          : o.grantType === "password"
            ? "password_credentials"
            : o.usePkce
              ? "authorization_code_with_pkce"
              : "authorization_code";
      return {
        type: "oauth2",
        oauth2: params([
          ["grant_type", grant],
          ["authUrl", o.authUrl],
          ["accessTokenUrl", o.accessTokenUrl],
          ["redirect_uri", o.callbackUrl],
          ["clientId", o.clientId],
          ["clientSecret", o.clientSecret],
          ["scope", o.scope],
          ["audience", o.audience],
          ["resource", o.resource],
          ["state", o.state],
          ["username", o.username],
          ["password", o.password],
          ["challengeAlgorithm", o.pkceMethod],
          ["client_authentication", o.clientAuth === "body" ? "body" : "header"],
          ["authRequestParams", linesToParams(o.extraAuthParams)],
          ["tokenRequestParams", linesToParams(o.extraTokenParams)],
          ["headerPrefix", o.headerPrefix],
          ["addTokenTo", o.addTokenTo === "query" ? "queryParams" : "header"],
          ["tokenName", o.tokenName],
          ["accessToken", o.accessToken],
        ]),
      };
    }
    case "jwt": {
      const j = auth.jwt ?? createDefaultJwtAuth();
      return {
        type: "jwt",
        jwt: params([
          ["algorithm", j.algorithm],
          ["secret", j.secret],
          ["isSecretBase64Encoded", j.secretBase64],
          ["privateKey", j.privateKey],
          ["payload", j.payload],
          ["header", j.header],
          ["addTokenTo", j.addTo === "query" ? "queryParam" : "header"],
          ["headerPrefix", j.headerPrefix],
          ["queryParamKey", j.queryParamName],
        ]),
      };
    }
    default:
      return undefined;
  }
}
