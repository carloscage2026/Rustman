import type { KeyValueRow } from "../types/models";
import { createKeyValueRow } from "../types/models";

/**
 * Parses query parameters from a URL string while preserving disabled rows
 * from `existing` and avoiding mangling `{{variable}}` placeholders.
 * Stub implementation — full edge-case handling owned by `engine-builder`.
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

  const parsed: KeyValueRow[] = [];
  const enabledExisting = existing.filter((r) => r.enabled);
  const parts = queryStr.split("&");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    const rawVal = eqIdx >= 0 ? part.slice(eqIdx + 1) : "";
    const key = safeDecode(rawKey);
    const value = safeDecode(rawVal);
    const prev = enabledExisting[i];
    parsed.push({
      id: prev ? prev.id : createKeyValueRow().id,
      key,
      value,
      enabled: true,
      description: prev?.description ?? "",
    });
  }
  return [...parsed, ...disabledRows];
}

/**
 * Rebuilds the URL query string from enabled `params` rows while keeping
 * hash fragments and `{{variable}}` templates intact.
 * Stub implementation — full edge-case handling owned by `engine-builder`.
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

  const active = params.filter((p) => p.enabled && (p.key.length > 0 || p.value.length > 0));
  if (active.length === 0) return `${base}${hash}`;

  const query = active
    .map((p) => `${encodePreservingTemplates(p.key)}=${encodePreservingTemplates(p.value)}`)
    .join("&");
  return `${base}?${query}${hash}`;
}

export function normalizeRequestUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
}

function encodePreservingTemplates(s: string): string {
  return s
    .split(/(\{\{[^}]*\}\})/g)
    .map((chunk) =>
      chunk.startsWith("{{") && chunk.endsWith("}}") ? chunk : encodeURIComponent(chunk),
    )
    .join("");
}
