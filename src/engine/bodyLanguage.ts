export type BodyLanguage = "json" | "xml" | "html" | "text";

const EDGE_SAMPLE_CHARS = 1024;

/**
 * Guesses how a body should be shown from its content type and its first and
 * last characters, without copying the whole (possibly huge) string.
 */
export function detectBodyLanguage(body: string, contentType: string): BodyLanguage {
  const ct = (contentType || "").toLowerCase();
  const head = body.slice(0, EDGE_SAMPLE_CHARS).trimStart();
  const tail = body.slice(-EDGE_SAMPLE_CHARS).trimEnd();

  if (ct.includes("json") || head.startsWith("{") || head.startsWith("[")) {
    return "json";
  }
  if (
    ct.includes("html") ||
    (!ct && (/^<!doctype\s+html/i.test(head) || /^<html[\s>]/i.test(head)))
  ) {
    return "html";
  }
  if (
    ct.includes("xml") ||
    (!ct && (head.startsWith("<?xml") || (head.startsWith("<") && tail.endsWith(">"))))
  ) {
    return "xml";
  }
  return "text";
}
