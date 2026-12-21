import type { KeyValueRow } from "../types/models";
import { createId, createKeyValueRow } from "../types/models";

const TEMPLATE_SPLIT_REGEX = /(\{\{[^}]*\}\})/g;
const SCHEME_REGEX = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const LOOPBACK_HOST_REGEX =
  /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|\?|#|$)/i;

/**
 * Parses query parameters from a URL string while preserving disabled rows
 * from `existing` and avoiding mangling `{{variable}}` placeholders.
 */
export function parseQueryParamsFromUrl(
  url: string,
  existing: KeyValueRow[] = [],
): KeyValueRow[] {
  const disabledRows = existing.filter((r) => !r.enabled);
  const hashIdx = url.indexOf("#");
  const withoutHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const qIdx = withoutHash.indexOf("?");
  if (qIdx < 0) return disabledRows;

  const queryStr = withoutHash.slice(qIdx + 1);
  if (!queryStr) return disabledRows;

  const enabledExisting = existing.filter((r) => r.enabled);
  const usedExisting = new Set<number>();
  const parsed: KeyValueRow[] = [];
  const parts = queryStr.split("&");

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;

    const eqIdx = part.indexOf("=");
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : "";
    const key = safeDecodeQueryComponent(rawKey);
    const value = safeDecodeQueryComponent(rawVal);

    const matchedIdx = findMatchingExistingRow(
      enabledExisting,
      usedExisting,
      i,
      key,
    );
    const prev = matchedIdx >= 0 ? enabledExisting[matchedIdx] : undefined;
    if (matchedIdx >= 0) {
      usedExisting.add(matchedIdx);
    }

    parsed.push({
      id: prev ? prev.id : createId("kv"),
      key,
      value,
      enabled: true,
      description: prev?.description ?? "",
    });
  }

  return [...parsed, ...disabledRows];
}

function findMatchingExistingRow(
  enabledExisting: KeyValueRow[],
  used: Set<number>,
  index: number,
  key: string,
): number {
  if (
    index < enabledExisting.length &&
    !used.has(index) &&
    enabledExisting[index].key === key
  ) {
    return index;
  }
  for (let j = 0; j < enabledExisting.length; j++) {
    if (!used.has(j) && enabledExisting[j].key === key) {
      return j;
    }
  }
  if (index < enabledExisting.length && !used.has(index)) {
    return index;
  }
  return -1;
}

/**
 * Rebuilds the URL query string from enabled `params` rows while keeping
 * hash fragments and `{{variable}}` templates intact.
 */
export function applyQueryParamsToUrl(
  url: string,
  params: KeyValueRow[],
): string {
  const hashIdx = url.indexOf("#");
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
  const withoutHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const qIdx = withoutHash.indexOf("?");
  const base = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;

  const active = params.filter(
    (p) => p.enabled && (p.key.length > 0 || p.value.length > 0),
  );
  if (active.length === 0) return `${base}${hash}`;

  const query = active
    .map(
      (p) =>
        `${encodePreservingTemplates(p.key)}=${encodePreservingTemplates(p.value)}`,
    )
    .join("&");
  return `${base}?${query}${hash}`;
}

/**
 * Appends a single query parameter to a URL without discarding existing query
 * parameters or hash fragments, while preserving `{{variable}}` templates.
 */
export function appendQueryParamToUrl(
  url: string,
  key: string,
  value: string,
): string {
  const hashIdx = url.indexOf("#");
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
  const withoutHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const pair = `${encodePreservingTemplates(key)}=${encodePreservingTemplates(value)}`;

  const qIdx = withoutHash.indexOf("?");
  if (qIdx < 0) {
    return `${withoutHash}?${pair}${hash}`;
  }
  if (withoutHash.endsWith("?") || withoutHash.endsWith("&")) {
    return `${withoutHash}${pair}${hash}`;
  }
  return `${withoutHash}&${pair}${hash}`;
}

/**
 * Normalizes a request URL by trimming whitespace and prepending an appropriate
 * scheme (`http://` for loopback hosts, `https://` otherwise) when omitted.
 */
export function normalizeRequestUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  if (SCHEME_REGEX.test(trimmed)) return trimmed;
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  if (LOOPBACK_HOST_REGEX.test(trimmed)) return `http://${trimmed}`;
  return `https://${trimmed}`;
}

/**
 * Normalizes a WebSocket URL by trimming whitespace and prepending `ws://` for
 * loopback hosts or `wss://` otherwise when no scheme is provided.
 */
export function normalizeWebSocketUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  if (SCHEME_REGEX.test(trimmed)) return trimmed;
  if (trimmed.startsWith("//")) return `wss:${trimmed}`;
  if (LOOPBACK_HOST_REGEX.test(trimmed)) return `ws://${trimmed}`;
  return `wss://${trimmed}`;
}

function safeDecodeQueryComponent(input: string): string {
  if (!input) return "";
  return input
    .split(TEMPLATE_SPLIT_REGEX)
    .map((chunk) => {
      if (chunk.startsWith("{{") && chunk.endsWith("}}")) {
        return chunk;
      }
      const withSpaces = chunk.replace(/\+/g, " ");
      try {
        return decodeURIComponent(withSpaces);
      } catch {
        return withSpaces.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
          try {
            return decodeURIComponent(seq);
          } catch {
            return seq;
          }
        });
      }
    })
    .join("");
}

function encodePreservingTemplates(input: string): string {
  if (!input) return "";
  return input
    .split(TEMPLATE_SPLIT_REGEX)
    .map((chunk) =>
      chunk.startsWith("{{") && chunk.endsWith("}}")
        ? chunk
        : encodeURIComponent(chunk),
    )
    .join("");
}

// ---------------------------------------------------------------------------
// Path variables (`/users/:id`)
// ---------------------------------------------------------------------------

/** A path segment that starts with `:` and a name: `/:id`, `/:order_id`. */
const PATH_VARIABLE_RE = /\/:([A-Za-z0-9_-]+)/g;

/**
 * Splits `url` into what comes before its path (scheme and authority, or a
 * `{{baseUrl}}` prefix), the path, and the query and hash. Ports and IPv6
 * literals are never part of the path, so they are never taken for variables.
 */
function splitUrlPath(url: string): { head: string; path: string; tail: string } {
  const queryIdx = url.indexOf("?");
  const hashIdx = url.indexOf("#");
  let end = url.length;
  if (queryIdx >= 0) end = Math.min(end, queryIdx);
  if (hashIdx >= 0) end = Math.min(end, hashIdx);
  const beforeTail = url.slice(0, end);
  const schemeIdx = beforeTail.indexOf("://");
  const start = beforeTail.indexOf("/", schemeIdx >= 0 ? schemeIdx + 3 : 0);
  if (start < 0) return { head: beforeTail, path: "", tail: url.slice(end) };
  return { head: beforeTail.slice(0, start), path: beforeTail.slice(start), tail: url.slice(end) };
}

/** Names of the URL's path variables, in order, each once. */
export function extractPathVariableNames(url: string): string[] {
  const names: string[] = [];
  for (const match of splitUrlPath(url).path.matchAll(PATH_VARIABLE_RE)) {
    if (!names.includes(match[1])) names.push(match[1]);
  }
  return names;
}

/**
 * The path variable rows for `url`: one per variable name, keeping the
 * values (and descriptions) of rows that still apply. `undefined` stays
 * `undefined` for URLs without variables.
 */
export function syncPathVariables(
  url: string,
  existing: KeyValueRow[] | undefined,
): KeyValueRow[] | undefined {
  const names = extractPathVariableNames(url);
  if (names.length === 0) {
    return existing && existing.length > 0 ? [] : existing;
  }
  const byKey = new Map((existing ?? []).map((row) => [row.key, row]));
  if (
    existing &&
    existing.length === names.length &&
    existing.every((row, i) => row.key === names[i])
  ) {
    return existing;
  }
  return names.map((name) => byKey.get(name) ?? createKeyValueRow(name, "", true));
}

/** Percent-encodes what a path segment cannot hold, keeping `%XX` escapes. */
function encodePathSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9\-._~!$&'()*+,;=:@%]/gu, (c) => encodeURIComponent(c));
}

/**
 * Replaces the path's `:name` segments with the values of enabled rows. A
 * variable without a value stays as written, so the request shows what is
 * missing.
 */
export function applyPathVariables(url: string, rows: KeyValueRow[] | undefined): string {
  if (!rows || rows.length === 0) return url;
  const values = new Map<string, string>();
  for (const row of rows) {
    if (row.enabled && row.key && row.value.length > 0) values.set(row.key, row.value);
  }
  if (values.size === 0) return url;
  const { head, path, tail } = splitUrlPath(url);
  const replaced = path.replace(PATH_VARIABLE_RE, (match, name: string) => {
    const value = values.get(name);
    return value === undefined ? match : `/${encodePathSegment(value)}`;
  });
  return `${head}${replaced}${tail}`;
}
