import type { JsonToken, KeyValueRow, ParsedCookie } from "../types/models";
import { createKeyValueRow } from "../types/models";

export function formatJsonPretty(
  input: string,
  indent = 2,
): { ok: true; formatted: string } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(input);
    return { ok: true, formatted: JSON.stringify(parsed, null, indent) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid JSON",
    };
  }
}

export function minifyJson(
  input: string,
): { ok: true; minified: string } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(input);
    return { ok: true, minified: JSON.stringify(parsed) };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid JSON",
    };
  }
}

export type XmlTokenKind =
  | "decl"
  | "comment"
  | "cdata"
  | "open"
  | "close"
  | "selfClose"
  | "text";

export interface XmlToken {
  kind: XmlTokenKind;
  value: string;
  tagName?: string;
}

function extractXmlTagName(tag: string): string {
  const m = /^<\/?\s*([^\s/>]+)/.exec(tag);
  return m ? m[1] : "";
}

export function tokenizeXml(input: string): XmlToken[] {
  const tokens: XmlToken[] = [];
  const len = input.length;
  let i = 0;

  while (i < len) {
    if (input[i] !== "<") {
      const nextTag = input.indexOf("<", i);
      const end = nextTag < 0 ? len : nextTag;
      tokens.push({ kind: "text", value: input.slice(i, end) });
      i = end;
      continue;
    }

    if (input.startsWith("<!--", i)) {
      const endIdx = input.indexOf("-->", i + 4);
      const end = endIdx < 0 ? len : endIdx + 3;
      tokens.push({ kind: "comment", value: input.slice(i, end) });
      i = end;
      continue;
    }

    if (input.startsWith("<![CDATA[", i)) {
      const endIdx = input.indexOf("]]>", i + 9);
      const end = endIdx < 0 ? len : endIdx + 3;
      tokens.push({ kind: "cdata", value: input.slice(i, end) });
      i = end;
      continue;
    }

    if (input.startsWith("<?", i)) {
      const endIdx = input.indexOf("?>", i + 2);
      const end = endIdx < 0 ? len : endIdx + 2;
      tokens.push({ kind: "decl", value: input.slice(i, end) });
      i = end;
      continue;
    }

    if (input.startsWith("<!", i)) {
      let j = i + 2;
      let bracketDepth = 0;
      let quote: string | null = null;
      while (j < len) {
        const ch = input[j];
        if (quote) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "[") {
          bracketDepth += 1;
        } else if (ch === "]") {
          bracketDepth = Math.max(0, bracketDepth - 1);
        } else if (ch === ">" && bracketDepth === 0) {
          j += 1;
          break;
        }
        j += 1;
      }
      tokens.push({ kind: "decl", value: input.slice(i, j) });
      i = j;
      continue;
    }

    // Standard open / close / self-closing tag, respecting quoted attributes
    let j = i + 1;
    let quote: string | null = null;
    while (j < len) {
      const ch = input[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ">") {
        j += 1;
        break;
      }
      j += 1;
    }
    const rawTag = input.slice(i, j);
    const tagName = extractXmlTagName(rawTag);
    if (rawTag.startsWith("</")) {
      tokens.push({ kind: "close", value: rawTag, tagName });
    } else if (rawTag.endsWith("/>")) {
      tokens.push({ kind: "selfClose", value: rawTag, tagName });
    } else {
      tokens.push({ kind: "open", value: rawTag, tagName });
    }
    i = j;
  }

  return tokens;
}

/**
 * Pretty-prints XML while preserving comments, CDATA sections, processing
 * instructions, quoted attributes containing `>`, and inline leaf elements.
 */
export function formatXmlPretty(input: string, indent = 2): string {
  const trimmed = input.trim();
  if (!trimmed || trimmed.indexOf("<") === -1) return input;

  const tokens = tokenizeXml(trimmed);
  const lines: string[] = [];
  let depth = 0;
  const pad = (level: number) => " ".repeat(Math.max(0, level) * indent);

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.kind === "text") {
      const text = tok.value.trim();
      if (text.length > 0) {
        lines.push(`${pad(depth)}${text}`);
      }
      i += 1;
      continue;
    }

    if (tok.kind === "open") {
      // Check inline empty element: <tag></tag> (with optional whitespace)
      const next = tokens[i + 1];
      const next2 = tokens[i + 2];

      if (
        next &&
        next.kind === "close" &&
        next.tagName === tok.tagName
      ) {
        lines.push(`${pad(depth)}${tok.value}${next.value}`);
        i += 2;
        continue;
      }

      if (
        next &&
        next2 &&
        next2.kind === "close" &&
        next2.tagName === tok.tagName
      ) {
        if (next.kind === "text") {
          const text = next.value.trim();
          lines.push(`${pad(depth)}${tok.value}${text}${next2.value}`);
          i += 3;
          continue;
        }
        if (next.kind === "cdata") {
          lines.push(`${pad(depth)}${tok.value}${next.value}${next2.value}`);
          i += 3;
          continue;
        }
      }

      lines.push(`${pad(depth)}${tok.value}`);
      depth += 1;
      i += 1;
      continue;
    }

    if (tok.kind === "close") {
      depth = Math.max(0, depth - 1);
      lines.push(`${pad(depth)}${tok.value}`);
      i += 1;
      continue;
    }

    // decl, comment, cdata, selfClose
    lines.push(`${pad(depth)}${tok.value}`);
    i += 1;
  }

  return lines.join("\n");
}

export function formatBodyPretty(
  body: string,
  contentType: string,
): { text: string; language: "json" | "xml" | "html" | "text" } {
  const ct = (contentType || "").toLowerCase();
  const trimmed = body.trim();

  if (
    ct.includes("json") ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[")
  ) {
    const res = formatJsonPretty(body, 2);
    if (res.ok) return { text: res.formatted, language: "json" };
  }

  if (
    ct.includes("html") ||
    (!ct && (/^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed)))
  ) {
    return { text: body, language: "html" };
  }

  if (
    ct.includes("xml") ||
    (!ct &&
      (trimmed.startsWith("<?xml") ||
        (trimmed.startsWith("<") && trimmed.endsWith(">"))))
  ) {
    return { text: formatXmlPretty(body, 2), language: "xml" };
  }

  return { text: body, language: "text" };
}

const JSON_NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const JSON_BOOL_RE = /(?:true|false)(?![a-zA-Z0-9_$])/y;
const JSON_NULL_RE = /null(?![a-zA-Z0-9_$])/y;

/**
 * Losslessly tokenizes a JSON string into syntax-highlightable tokens.
 * Invariant: `tokenizeJson(s).map(t => t.text).join("") === s`.
 */
export function tokenizeJson(formattedJson: string): JsonToken[] {
  const tokens: JsonToken[] = [];
  const len = formattedJson.length;
  let i = 0;

  while (i < len) {
    const ch = formattedJson[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      let j = i + 1;
      while (j < len) {
        const c = formattedJson[j];
        if (c !== " " && c !== "\t" && c !== "\n" && c !== "\r") break;
        j += 1;
      }
      tokens.push({ type: "whitespace", text: formattedJson.slice(i, j) });
      i = j;
      continue;
    }

    // Structural punctuation
    if (
      ch === "{" ||
      ch === "}" ||
      ch === "[" ||
      ch === "]" ||
      ch === ":" ||
      ch === ","
    ) {
      tokens.push({ type: "punctuation", text: ch });
      i += 1;
      continue;
    }

    // Double-quoted string or object key
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        const c = formattedJson[j];
        if (c === "\\") {
          j = Math.min(len, j + 2);
          continue;
        }
        if (c === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      const text = formattedJson.slice(i, j);
      // Look ahead past whitespace for `:` to identify object keys
      let k = j;
      while (k < len) {
        const c = formattedJson[k];
        if (c !== " " && c !== "\t" && c !== "\n" && c !== "\r") break;
        k += 1;
      }
      const isKey = k < len && formattedJson[k] === ":";
      tokens.push({ type: isKey ? "key" : "string", text });
      i = j;
      continue;
    }

    // Number
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      JSON_NUMBER_RE.lastIndex = i;
      const m = JSON_NUMBER_RE.exec(formattedJson);
      if (m) {
        const end = i + m[0].length;
        const nextChar = end < len ? formattedJson[end] : "";
        if (!nextChar || !/[a-zA-Z0-9_$]/.test(nextChar)) {
          tokens.push({ type: "number", text: m[0] });
          i = end;
          continue;
        }
      }
    }

    // Boolean
    if (ch === "t" || ch === "f") {
      JSON_BOOL_RE.lastIndex = i;
      const m = JSON_BOOL_RE.exec(formattedJson);
      if (m) {
        tokens.push({ type: "boolean", text: m[0] });
        i += m[0].length;
        continue;
      }
    }

    // Null
    if (ch === "n") {
      JSON_NULL_RE.lastIndex = i;
      const m = JSON_NULL_RE.exec(formattedJson);
      if (m) {
        tokens.push({ type: "null", text: m[0] });
        i += m[0].length;
        continue;
      }
    }

    // Fallback for unexpected characters (keeps tokenizer lossless & total)
    let j = i + 1;
    while (j < len) {
      const c = formattedJson[j];
      if (
        c === " " ||
        c === "\t" ||
        c === "\n" ||
        c === "\r" ||
        c === "{" ||
        c === "}" ||
        c === "[" ||
        c === "]" ||
        c === ":" ||
        c === "," ||
        c === '"'
      ) {
        break;
      }
      j += 1;
    }
    tokens.push({ type: "punctuation", text: formattedJson.slice(i, j) });
    i = j;
  }

  return tokens;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

/**
 * Splits a potentially comma-joined `Set-Cookie` header value (as produced by
 * macOS `NSURLSession`) into individual cookie strings without splitting on
 * commas inside `Expires=Mon, 01 Jan ...` dates or quoted cookie values.
 */
function splitCombinedSetCookieHeader(header: string): string[] {
  const cookies: string[] = [];
  let start = 0;
  let inQuotes = false;

  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (ch === '"' && (i === 0 || header[i - 1] !== "\\")) {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === "," && !inQuotes && looksLikeNewCookieStart(header, i + 1)) {
      const piece = header.slice(start, i).trim();
      if (piece.length > 0) cookies.push(piece);
      start = i + 1;
    }
  }

  const tail = header.slice(start).trim();
  if (tail.length > 0) cookies.push(tail);
  return cookies;
}

function looksLikeNewCookieStart(str: string, pos: number): boolean {
  let i = pos;
  while (i < str.length && (str[i] === " " || str[i] === "\t")) {
    i += 1;
  }
  const nameStart = i;
  while (i < str.length) {
    const ch = str[i];
    if (ch === "=") {
      return i > nameStart;
    }
    if (ch === ";" || ch === "," || ch === " " || ch === "\t") {
      return false;
    }
    i += 1;
  }
  return false;
}

function splitSemicolonsOutsideQuotes(input: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"' && (i === 0 || input[i - 1] !== "\\")) {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ";" && !inQuotes) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(input.slice(start));
  return parts;
}

function parseSingleSetCookie(raw: string): ParsedCookie | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const segments = splitSemicolonsOutsideQuotes(trimmed);
  const first = segments[0]?.trim() ?? "";
  if (!first) return null;

  const eqIdx = first.indexOf("=");
  const name = eqIdx >= 0 ? first.slice(0, eqIdx).trim() : first;
  const value = eqIdx >= 0 ? first.slice(eqIdx + 1).trim() : "";

  const cookie: ParsedCookie = {
    name,
    value,
    httpOnly: false,
    secure: false,
    raw: trimmed,
  };

  for (let i = 1; i < segments.length; i++) {
    const attr = segments[i].trim();
    if (!attr) continue;
    const attrEq = attr.indexOf("=");
    const attrKey = (attrEq >= 0 ? attr.slice(0, attrEq) : attr)
      .trim()
      .toLowerCase();
    const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : "";

    switch (attrKey) {
      case "domain":
        cookie.domain = attrVal;
        break;
      case "path":
        cookie.path = attrVal;
        break;
      case "expires":
        cookie.expires = attrVal;
        break;
      case "max-age":
        cookie.maxAge = attrVal;
        break;
      case "httponly":
        cookie.httpOnly = true;
        break;
      case "secure":
        cookie.secure = true;
        break;
      case "samesite":
        cookie.sameSite = attrVal;
        break;
      default:
        break;
    }
  }

  return cookie;
}

/**
 * Parses one or more raw `Set-Cookie` header strings (including comma-joined
 * headers from macOS `NSURLSession`) into structured `ParsedCookie` entries.
 */
export function parseSetCookieHeaders(rawHeaders: string[]): ParsedCookie[] {
  const result: ParsedCookie[] = [];
  for (const header of rawHeaders) {
    if (!header || !header.trim()) continue;
    const individual = splitCombinedSetCookieHeader(header);
    for (const raw of individual) {
      const parsed = parseSingleSetCookie(raw);
      if (parsed) result.push(parsed);
    }
  }
  return result;
}

/**
 * Parses a raw HTTP request `Cookie` header string (with or without a leading
 * `Cookie:` prefix) into structured `KeyValueRow` entries.
 */
export function parseCookieHeaderString(
  raw: string,
  enabled = true,
): KeyValueRow[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  const cleaned = trimmed.replace(/^cookie\s*:\s*/i, "").trim();
  if (!cleaned) return [];

  const segments = splitSemicolonsOutsideQuotes(cleaned);
  const rows: KeyValueRow[] = [];

  for (const seg of segments) {
    const part = seg.trim();
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    if (eqIdx === 0) continue;
    const name = (eqIdx > 0 ? part.slice(0, eqIdx) : part).trim();
    if (!name) continue;
    const value = eqIdx > 0 ? part.slice(eqIdx + 1).trim() : "";
    rows.push(createKeyValueRow(name, value, enabled));
  }

  return rows;
}

/**
 * Serializes enabled request cookie rows into a single RFC 6265 `Cookie`
 * header value (`name1=value1; name2=value2`).
 */
export function serializeCookiesToHeader(
  cookies: readonly KeyValueRow[] | null | undefined,
): string {
  if (!cookies || cookies.length === 0) return "";
  const parts: string[] = [];
  for (const c of cookies) {
    const name = c.key.trim();
    if (c.enabled && name.length > 0) {
      parts.push(`${name}=${c.value}`);
    }
  }
  return parts.join("; ");
}

/**
 * Merges an existing explicit `Cookie` header value with enabled structured
 * cookie rows into a single `Cookie` header string. Structured cookie rows
 * override same-name entries in the existing header while preserving order.
 */
export function mergeCookieHeaderValue(
  existingHeader: string | null | undefined,
  cookies: readonly KeyValueRow[] | null | undefined,
): string {
  const active = (cookies ?? []).filter(
    (c) => c.enabled && c.key.trim().length > 0,
  );
  const existingTrimmed = (existingHeader ?? "").trim();

  if (active.length === 0) return existingTrimmed;
  if (!existingTrimmed) return serializeCookiesToHeader(active);

  const merged: Array<{ name: string; pair: string }> = [];
  const existingSegments = splitSemicolonsOutsideQuotes(existingTrimmed);
  for (const seg of existingSegments) {
    const part = seg.trim();
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    const name = (eqIdx >= 0 ? part.slice(0, eqIdx) : part).trim();
    merged.push({ name, pair: part });
  }

  for (const c of active) {
    const name = c.key.trim();
    const pair = `${name}=${c.value}`;
    const existingIdx = merged.findIndex((entry) => entry.name === name);
    if (existingIdx >= 0) {
      merged[existingIdx] = { name, pair };
    } else {
      merged.push({ name, pair });
    }
  }

  return merged.map((entry) => entry.pair).join("; ");
}

/**
 * Upserts incoming cookie rows into an existing list by trimmed cookie name,
 * preserving IDs for updated entries and appending new ones.
 */
export function upsertCookieRows(
  existing: readonly KeyValueRow[] | null | undefined,
  incoming: readonly KeyValueRow[],
): KeyValueRow[] {
  const next = (existing ?? []).map((r) => ({ ...r }));
  for (const row of incoming) {
    const name = row.key.trim();
    if (!name) continue;
    const existingIdx = next.findIndex((r) => r.key.trim() === name);
    if (existingIdx >= 0) {
      next[existingIdx] = {
        ...next[existingIdx],
        key: name,
        value: row.value,
        enabled: row.enabled,
      };
    } else {
      next.push(createKeyValueRow(name, row.value, row.enabled, row.description ?? ""));
    }
  }
  return next;
}
