/**
 * Masks secrets in what runs keep: report snapshots, run consoles and
 * notifications never contain credentials, cookies, tokens or signatures.
 */

import type { AuthConfig, ResponseHeader } from "../types/models";

export const MASK = "••••••";

const SECRET_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "api-key",
  "apikey",
  "x-auth-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-amz-security-token",
  "x-amz-content-sha256-secret",
]);

const SECRET_QUERY_PARAMS = new Set([
  "access_token",
  "id_token",
  "refresh_token",
  "token",
  "api_key",
  "apikey",
  "api-key",
  "client_secret",
  "password",
  "secret",
  "signature",
  "sig",
  "oauth_signature",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "bewit",
]);

export interface RedactionRules {
  /** Extra header names to mask (lower case), e.g. an API key auth's header. */
  headers: Set<string>;
  /** Extra query parameter names to mask (lower case). */
  queryParams: Set<string>;
}

/** Masking rules for a request sent with `auth`: its API key's header or query parameter too. */
export function redactionRulesFor(auth: AuthConfig | null | undefined): RedactionRules {
  const rules: RedactionRules = { headers: new Set(), queryParams: new Set() };
  if (auth?.type === "apikey" && auth.apiKeyName.trim()) {
    const name = auth.apiKeyName.trim().toLowerCase();
    if (auth.apiKeyIn === "query") rules.queryParams.add(name);
    else rules.headers.add(name);
  }
  return rules;
}

function maskHeaderValue(name: string, value: string): string {
  const lower = name.toLowerCase();
  if (lower === "authorization" || lower === "proxy-authorization") {
    // Keep the scheme ("Bearer", "Digest", "AWS4-HMAC-SHA256"): it helps debugging and is not secret.
    const scheme = value.trim().split(/\s+/)[0] ?? "";
    return scheme && scheme.length < value.trim().length ? `${scheme} ${MASK}` : MASK;
  }
  if (lower === "cookie") {
    return value
      .split(";")
      .map((part) => {
        const eq = part.indexOf("=");
        return eq > 0 ? `${part.slice(0, eq).trim()}=${MASK}` : part.trim();
      })
      .filter(Boolean)
      .join("; ");
  }
  if (lower === "set-cookie") {
    const eq = value.indexOf("=");
    if (eq <= 0) return MASK;
    const semi = value.indexOf(";", eq);
    return `${value.slice(0, eq)}=${MASK}${semi >= 0 ? value.slice(semi) : ""}`;
  }
  return MASK;
}

export function redactHeaders(
  headers: readonly ResponseHeader[],
  rules?: RedactionRules,
): ResponseHeader[] {
  return headers.map((h) => {
    const lower = h.name.toLowerCase();
    if (SECRET_HEADERS.has(lower) || rules?.headers.has(lower)) {
      return { name: h.name, value: maskHeaderValue(h.name, h.value) };
    }
    return { name: h.name, value: h.value };
  });
}

/** Masks secret query parameter values and URL credentials (`user:pass@`). */
export function redactUrl(url: string, rules?: RedactionRules): string {
  let out = url.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@?#]*)@/i, (_m, scheme: string, cred: string) =>
    cred.includes(":") ? `${scheme}${cred.split(":")[0]}:${MASK}@` : `${scheme}${MASK}@`,
  );
  const q = out.indexOf("?");
  if (q < 0) return out;
  const hashIdx = out.indexOf("#", q);
  const query = hashIdx >= 0 ? out.slice(q + 1, hashIdx) : out.slice(q + 1);
  const hash = hashIdx >= 0 ? out.slice(hashIdx) : "";
  const masked = query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq <= 0) return pair;
      let name = pair.slice(0, eq);
      try {
        name = decodeURIComponent(name.replace(/\+/g, " "));
      } catch {
        // Keep the raw name.
      }
      const lower = name.toLowerCase();
      return SECRET_QUERY_PARAMS.has(lower) || rules?.queryParams.has(lower)
        ? `${pair.slice(0, eq)}=${MASK}`
        : pair;
    })
    .join("&");
  out = `${out.slice(0, q)}?${masked}${hash}`;
  return out;
}

const SECRET_BODY_KEYS =
  /("(?:access_token|refresh_token|id_token|client_secret|password|secret|api_key|apikey|token)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;
const SECRET_FORM_KEYS =
  /((?:^|&)(?:access_token|refresh_token|id_token|client_secret|password|secret|api_key|apikey|token)=)[^&]*/gi;

/** Masks token-like values in JSON or form-encoded text (OAuth token responses, login bodies). */
export function redactBodyText(text: string): string {
  if (!text) return text;
  return text
    .replace(SECRET_BODY_KEYS, (_m, prefix: string) => `${prefix}"${MASK}"`)
    .replace(SECRET_FORM_KEYS, (_m, prefix: string) => `${prefix}${MASK}`);
}

/** Cuts `text` to `max` characters and says how many were left out. */
export function truncateText(text: string, max: number): { text: string; omitted: number } {
  if (text.length <= max) return { text, omitted: 0 };
  return { text: text.slice(0, max), omitted: text.length - max };
}
