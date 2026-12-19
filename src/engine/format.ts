import type { JsonToken, ParsedCookie } from "../types/models";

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

export function formatBodyPretty(
  body: string,
  contentType: string,
): { text: string; language: "json" | "xml" | "html" | "text" } {
  const ct = (contentType || "").toLowerCase();
  const trimmed = body.trim();
  if (ct.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    const res = formatJsonPretty(body, 2);
    if (res.ok) return { text: res.formatted, language: "json" };
  }
  if (ct.includes("html")) return { text: body, language: "html" };
  if (ct.includes("xml")) return { text: body, language: "xml" };
  return { text: body, language: "text" };
}

export function tokenizeJson(formattedJson: string): JsonToken[] {
  // Basic stub — engine-builder will implement full tokenizer.
  return [{ type: "whitespace", text: formattedJson }];
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function parseSetCookieHeaders(rawHeaders: string[]): ParsedCookie[] {
  // Stub — engine-builder will implement full macOS comma-safe Set-Cookie parser.
  return rawHeaders
    .filter((line) => line.trim().length > 0)
    .map((raw) => {
      const firstSemi = raw.indexOf(";");
      const pair = firstSemi >= 0 ? raw.slice(0, firstSemi) : raw;
      const eq = pair.indexOf("=");
      return {
        name: eq >= 0 ? pair.slice(0, eq).trim() : pair.trim(),
        value: eq >= 0 ? pair.slice(eq + 1).trim() : "",
        httpOnly: /;\s*httponly/i.test(raw),
        secure: /;\s*secure/i.test(raw),
        raw,
      };
    });
}
