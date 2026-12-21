/**
 * Structured line-based foldable & searchable document model for JSON and XML
 * HTTP response bodies.
 *
 * Designed for virtualized `<List>` rendering in NSH 0.8.1:
 * - Parses JSON / XML into lines with exact fold ranges, ancestor links, and
 *   collapsed previews.
 * - Searches across the entire document (including lines hidden inside folded
 *   nodes), reports hidden match counts on collapsed rows, and computes
 *   ancestor fold IDs to auto-unfold when navigating to a match.
 * - Performs lazy per-line syntax highlighting + lossless search-match span
 *   splitting so large payloads remain fast.
 */

import { tokenizeJson, tokenizeXml } from "./format";
import type { XmlToken } from "./format";

export type StructuredLanguage = "json" | "xml";

export type SyntaxSpanKind =
  | "key"
  | "string"
  | "number"
  | "boolean"
  | "null"
  | "punctuation"
  | "text"
  | "xmlTag"
  | "xmlAttrName"
  | "xmlAttrValue"
  | "xmlComment"
  | "xmlDecl"
  | "xmlCdata"
  | "summary";

export type MatchHighlightState = "none" | "match" | "active";

export interface SyntaxSpan {
  kind: SyntaxSpanKind;
  text: string;
  matchState: MatchHighlightState;
}

export type XmlLineKind =
  | "open"
  | "close"
  | "inline"
  | "selfClose"
  | "comment"
  | "cdata"
  | "decl"
  | "text";

export interface StructuredLine {
  /** 1-based original line number in the pretty-formatted document. */
  lineNumber: number;
  /** Nesting indentation depth. */
  depth: number;
  /** Full line text (with leading indentation) when expanded. */
  text: string;
  /** Non-null when this line starts a foldable JSON container or XML element. */
  foldId: string | null;
  /** Inclusive 0-based ending line index of the foldable block. */
  endLineIndex: number | null;
  /** Immediate enclosing foldable block's `foldId`, or null at root. */
  parentFoldId: string | null;
  /** Leading portion of the folded line (key/indent or opening tag). */
  collapsedPrefix: string | null;
  /** Summary badge text shown while folded (e.g. `{ … 4 keys }`). */
  collapsedSummary: string | null;
  /** Trailing portion after summary (e.g. `,` in JSON or `</tag>` in XML). */
  collapsedSuffix: string | null;
  /** XML line category for accurate single-line syntax highlighting. */
  xmlLineKind?: XmlLineKind;
}

export interface StructuredDocument {
  language: StructuredLanguage;
  lines: StructuredLine[];
  foldableIds: string[];
  lineIndexByFoldId: Record<string, number>;
  maxLineChars: number;
}

export interface BodySearchMatch {
  matchIndex: number;
  lineIndex: number;
  startCol: number;
  endCol: number;
}

export interface BodySearchResult {
  query: string;
  caseSensitive: boolean;
  matches: BodySearchMatch[];
  matchesByLine: Record<number, BodySearchMatch[]>;
  truncated: boolean;
}

export interface VisibleStructuredRow {
  key: string;
  lineIndex: number;
  line: StructuredLine;
  folded: boolean;
  hiddenMatchCount: number;
}

export const DEFAULT_MAX_SEARCH_MATCHES = 5000;

function makePlainFallbackLines(
  input: string,
  xmlLineKind?: XmlLineKind,
): StructuredLine[] {
  const rawLines = input.split("\n");
  return rawLines.map((text, idx) => ({
    lineNumber: idx + 1,
    depth: 0,
    text,
    foldId: null,
    endLineIndex: null,
    parentFoldId: null,
    collapsedPrefix: null,
    collapsedSummary: null,
    collapsedSuffix: null,
    ...(xmlLineKind ? { xmlLineKind } : {}),
  }));
}

function finalizeDocument(
  language: StructuredLanguage,
  lines: StructuredLine[],
): StructuredDocument {
  const foldableIds: string[] = [];
  const lineIndexByFoldId: Record<string, number> = {};
  let maxLineChars = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.text.length > maxLineChars) {
      maxLineChars = line.text.length;
    }
    if (line.foldId !== null && line.endLineIndex !== null) {
      foldableIds.push(line.foldId);
      lineIndexByFoldId[line.foldId] = i;
    }
  }

  return {
    language,
    lines,
    foldableIds,
    lineIndexByFoldId,
    maxLineChars,
  };
}

// ---------------------------------------------------------------------------
// JSON Builder
// ---------------------------------------------------------------------------

/**
 * Builds a foldable `StructuredDocument` from a JSON string.
 * Line output matches `JSON.stringify(parsed, null, indent)` line-for-line.
 */
export function buildJsonDocument(
  input: string,
  indent = 2,
): StructuredDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return finalizeDocument("json", makePlainFallbackLines(input));
  }

  const lines: StructuredLine[] = [];
  const pad = (depth: number) => " ".repeat(depth * indent);

  function emitValue(
    value: unknown,
    depth: number,
    keyPrefix: string,
    trailingComma: string,
    parentFoldId: string | null,
  ): void {
    const prefix = `${pad(depth)}${keyPrefix}`;

    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push({
          lineNumber: lines.length + 1,
          depth,
          text: `${prefix}[]${trailingComma}`,
          foldId: null,
          endLineIndex: null,
          parentFoldId,
          collapsedPrefix: null,
          collapsedSummary: null,
          collapsedSuffix: null,
        });
        return;
      }

      const startIdx = lines.length;
      const foldId = `j:${startIdx}`;
      lines.push({
        lineNumber: startIdx + 1,
        depth,
        text: `${prefix}[`,
        foldId,
        endLineIndex: null,
        parentFoldId,
        collapsedPrefix: prefix,
        collapsedSummary: `[ … ${value.length} ${value.length === 1 ? "item" : "items"} ]`,
        collapsedSuffix: trailingComma,
      });

      for (let i = 0; i < value.length; i++) {
        const comma = i < value.length - 1 ? "," : "";
        emitValue(value[i], depth + 1, "", comma, foldId);
      }

      const closeIdx = lines.length;
      lines.push({
        lineNumber: closeIdx + 1,
        depth,
        text: `${pad(depth)}]${trailingComma}`,
        foldId: null,
        endLineIndex: null,
        parentFoldId: foldId,
        collapsedPrefix: null,
        collapsedSummary: null,
        collapsedSuffix: null,
      });
      lines[startIdx].endLineIndex = closeIdx;
      return;
    }

    if (value !== null && typeof value === "object") {
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length === 0) {
        lines.push({
          lineNumber: lines.length + 1,
          depth,
          text: `${prefix}{}${trailingComma}`,
          foldId: null,
          endLineIndex: null,
          parentFoldId,
          collapsedPrefix: null,
          collapsedSummary: null,
          collapsedSuffix: null,
        });
        return;
      }

      const startIdx = lines.length;
      const foldId = `j:${startIdx}`;
      lines.push({
        lineNumber: startIdx + 1,
        depth,
        text: `${prefix}{`,
        foldId,
        endLineIndex: null,
        parentFoldId,
        collapsedPrefix: prefix,
        collapsedSummary: `{ … ${entries.length} ${entries.length === 1 ? "key" : "keys"} }`,
        collapsedSuffix: trailingComma,
      });

      for (let i = 0; i < entries.length; i++) {
        const [k, v] = entries[i];
        const comma = i < entries.length - 1 ? "," : "";
        emitValue(v, depth + 1, `${JSON.stringify(k)}: `, comma, foldId);
      }

      const closeIdx = lines.length;
      lines.push({
        lineNumber: closeIdx + 1,
        depth,
        text: `${pad(depth)}}${trailingComma}`,
        foldId: null,
        endLineIndex: null,
        parentFoldId: foldId,
        collapsedPrefix: null,
        collapsedSummary: null,
        collapsedSuffix: null,
      });
      lines[startIdx].endLineIndex = closeIdx;
      return;
    }

    const serialized = JSON.stringify(value) ?? "null";
    lines.push({
      lineNumber: lines.length + 1,
      depth,
      text: `${prefix}${serialized}${trailingComma}`,
      foldId: null,
      endLineIndex: null,
      parentFoldId,
      collapsedPrefix: null,
      collapsedSummary: null,
      collapsedSuffix: null,
    });
  }

  emitValue(parsed, 0, "", "", null);
  return finalizeDocument("json", lines);
}

// ---------------------------------------------------------------------------
// XML Builder
// ---------------------------------------------------------------------------

interface OpenXmlFrame {
  tagName: string;
  startLineIdx: number;
  foldId: string;
  depth: number;
  indent: string;
  openTagRaw: string;
  directChildCount: number;
}

/**
 * Builds a foldable `StructuredDocument` from an XML string using `tokenizeXml`.
 * Handles nested elements, inline leaf elements, attributes, comments, CDATA,
 * processing instructions, and gracefully degrades on malformed/unclosed tags.
 */
export function buildXmlDocument(
  input: string,
  indent = 2,
): StructuredDocument {
  const trimmed = input.trim();
  if (!trimmed || trimmed.indexOf("<") === -1) {
    return finalizeDocument("xml", makePlainFallbackLines(input, "text"));
  }

  const tokens: XmlToken[] = tokenizeXml(trimmed);
  const lines: StructuredLine[] = [];
  const stack: OpenXmlFrame[] = [];
  const pad = (level: number) => " ".repeat(Math.max(0, level) * indent);

  function currentParentFoldId(): string | null {
    return stack.length > 0 ? stack[stack.length - 1].foldId : null;
  }

  function noteChildOnTop(): void {
    if (stack.length > 0) {
      stack[stack.length - 1].directChildCount += 1;
    }
  }

  function pushMultiLineToken(
    raw: string,
    depth: number,
    xmlLineKind: XmlLineKind,
    parentFoldId: string | null,
  ): void {
    const parts = raw.split(/\r?\n/);
    for (let p = 0; p < parts.length; p++) {
      const part = p === 0 ? parts[p] : parts[p].trimStart();
      lines.push({
        lineNumber: lines.length + 1,
        depth,
        text: `${pad(depth)}${part}`,
        foldId: null,
        endLineIndex: null,
        parentFoldId,
        collapsedPrefix: null,
        collapsedSummary: null,
        collapsedSuffix: null,
        xmlLineKind,
      });
    }
  }

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    const depth = stack.length;
    const parentFoldId = currentParentFoldId();

    if (tok.kind === "text") {
      const text = tok.value.trim();
      if (text.length > 0) {
        noteChildOnTop();
        pushMultiLineToken(text, depth, "text", parentFoldId);
      }
      i += 1;
      continue;
    }

    if (tok.kind === "open") {
      const next = tokens[i + 1];
      const next2 = tokens[i + 2];

      // Inline empty element: <tag></tag>
      if (next && next.kind === "close" && next.tagName === tok.tagName) {
        noteChildOnTop();
        lines.push({
          lineNumber: lines.length + 1,
          depth,
          text: `${pad(depth)}${tok.value}${next.value}`,
          foldId: null,
          endLineIndex: null,
          parentFoldId,
          collapsedPrefix: null,
          collapsedSummary: null,
          collapsedSuffix: null,
          xmlLineKind: "inline",
        });
        i += 2;
        continue;
      }

      // Inline single-line leaf element: <tag>value</tag> or <tag><![CDATA[...]]></tag>
      if (
        next &&
        next2 &&
        next2.kind === "close" &&
        next2.tagName === tok.tagName
      ) {
        if (next.kind === "text") {
          const text = next.value.trim();
          if (!text.includes("\n") && !text.includes("\r")) {
            noteChildOnTop();
            lines.push({
              lineNumber: lines.length + 1,
              depth,
              text: `${pad(depth)}${tok.value}${text}${next2.value}`,
              foldId: null,
              endLineIndex: null,
              parentFoldId,
              collapsedPrefix: null,
              collapsedSummary: null,
              collapsedSuffix: null,
              xmlLineKind: "inline",
            });
            i += 3;
            continue;
          }
        } else if (
          next.kind === "cdata" &&
          !next.value.includes("\n") &&
          !next.value.includes("\r")
        ) {
          noteChildOnTop();
          lines.push({
            lineNumber: lines.length + 1,
            depth,
            text: `${pad(depth)}${tok.value}${next.value}${next2.value}`,
            foldId: null,
            endLineIndex: null,
            parentFoldId,
            collapsedPrefix: null,
            collapsedSummary: null,
            collapsedSuffix: null,
            xmlLineKind: "inline",
          });
          i += 3;
          continue;
        }
      }

      // Multi-line container element
      noteChildOnTop();
      const startIdx = lines.length;
      const foldId = `x:${startIdx}`;
      const indentStr = pad(depth);
      lines.push({
        lineNumber: startIdx + 1,
        depth,
        text: `${indentStr}${tok.value}`,
        foldId,
        endLineIndex: null,
        parentFoldId,
        collapsedPrefix: `${indentStr}${tok.value}`,
        collapsedSummary: " … ",
        collapsedSuffix: null,
        xmlLineKind: "open",
      });
      stack.push({
        tagName: tok.tagName ?? "",
        startLineIdx: startIdx,
        foldId,
        depth,
        indent: indentStr,
        openTagRaw: tok.value,
        directChildCount: 0,
      });
      i += 1;
      continue;
    }

    if (tok.kind === "close") {
      // Find nearest matching open tag on stack
      let matchIdx = -1;
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s].tagName === (tok.tagName ?? "")) {
          matchIdx = s;
          break;
        }
      }

      if (matchIdx >= 0) {
        // Clear fold metadata on any unclosed intermediate tags
        while (stack.length - 1 > matchIdx) {
          const orphan = stack.pop()!;
          const orphanLine = lines[orphan.startLineIdx];
          orphanLine.foldId = null;
          orphanLine.endLineIndex = null;
          orphanLine.collapsedPrefix = null;
          orphanLine.collapsedSummary = null;
          orphanLine.collapsedSuffix = null;
        }

        const frame = stack.pop()!;
        const closeIdx = lines.length;
        lines.push({
          lineNumber: closeIdx + 1,
          depth: frame.depth,
          text: `${frame.indent}${tok.value}`,
          foldId: null,
          endLineIndex: null,
          parentFoldId: frame.foldId,
          collapsedPrefix: null,
          collapsedSummary: null,
          collapsedSuffix: null,
          xmlLineKind: "close",
        });

        const startLine = lines[frame.startLineIdx];
        startLine.endLineIndex = closeIdx;
        startLine.collapsedSummary =
          frame.directChildCount > 0
            ? ` … ${frame.directChildCount} ${frame.directChildCount === 1 ? "node" : "nodes"} `
            : " … ";
        startLine.collapsedSuffix = tok.value;
      } else {
        // Stray closing tag without matching open tag
        lines.push({
          lineNumber: lines.length + 1,
          depth,
          text: `${pad(depth)}${tok.value}`,
          foldId: null,
          endLineIndex: null,
          parentFoldId,
          collapsedPrefix: null,
          collapsedSummary: null,
          collapsedSuffix: null,
          xmlLineKind: "close",
        });
      }
      i += 1;
      continue;
    }

    // decl, comment, cdata, selfClose
    noteChildOnTop();
    const xmlKind: XmlLineKind =
      tok.kind === "selfClose"
        ? "selfClose"
        : tok.kind === "comment"
          ? "comment"
          : tok.kind === "cdata"
            ? "cdata"
            : "decl";
    pushMultiLineToken(tok.value, depth, xmlKind, parentFoldId);
    i += 1;
  }

  // Unwind any unclosed tags at EOF so no incomplete fold blocks remain
  while (stack.length > 0) {
    const unclosed = stack.pop()!;
    const line = lines[unclosed.startLineIdx];
    line.foldId = null;
    line.endLineIndex = null;
    line.collapsedPrefix = null;
    line.collapsedSummary = null;
    line.collapsedSuffix = null;
  }

  return finalizeDocument("xml", lines);
}

/**
 * Convenience dispatcher that builds a JSON or XML `StructuredDocument`.
 */
export function buildStructuredDocument(
  language: StructuredLanguage,
  content: string,
): StructuredDocument {
  return language === "json"
    ? buildJsonDocument(content)
    : buildXmlDocument(content);
}

// ---------------------------------------------------------------------------
// Search & Fold Visibility
// ---------------------------------------------------------------------------

/**
 * Searches all lines of a `StructuredDocument` (including lines hidden inside
 * folded blocks). Returns matches in document order along with a per-line map.
 */
export function searchStructuredDocument(
  doc: StructuredDocument,
  query: string,
  caseSensitive = false,
  maxMatches = DEFAULT_MAX_SEARCH_MATCHES,
): BodySearchResult {
  const matches: BodySearchMatch[] = [];
  const matchesByLine: Record<number, BodySearchMatch[]> = {};

  if (!query) {
    return {
      query,
      caseSensitive,
      matches,
      matchesByLine,
      truncated: false,
    };
  }

  const needle = caseSensitive ? query : query.toLowerCase();
  const needleLen = needle.length;
  let truncated = false;

  for (let lineIdx = 0; lineIdx < doc.lines.length; lineIdx++) {
    const raw = doc.lines[lineIdx].text;
    const haystack = caseSensitive ? raw : raw.toLowerCase();
    let pos = 0;

    while (pos <= haystack.length - needleLen) {
      const found = haystack.indexOf(needle, pos);
      if (found < 0) break;

      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }

      const match: BodySearchMatch = {
        matchIndex: matches.length,
        lineIndex: lineIdx,
        startCol: found,
        endCol: found + needleLen,
      };
      matches.push(match);
      if (!matchesByLine[lineIdx]) {
        matchesByLine[lineIdx] = [match];
      } else {
        matchesByLine[lineIdx].push(match);
      }

      pos = found + Math.max(1, needleLen);
    }

    if (truncated) break;
  }

  return {
    query,
    caseSensitive,
    matches,
    matchesByLine,
    truncated,
  };
}

/**
 * Returns every enclosing `foldId` ancestor of `lineIndex` (outermost to
 * innermost). Used to automatically unfold collapsed ancestors when jumping to
 * a search match inside a folded block.
 */
export function collectAncestorFoldIds(
  doc: StructuredDocument,
  lineIndex: number,
): string[] {
  if (lineIndex < 0 || lineIndex >= doc.lines.length) return [];
  const ancestors: string[] = [];
  let cursor = doc.lines[lineIndex].parentFoldId;
  const guard = new Set<string>();

  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    ancestors.push(cursor);
    const parentIdx = doc.lineIndexByFoldId[cursor];
    if (parentIdx === undefined) break;
    cursor = doc.lines[parentIdx].parentFoldId;
  }

  return ancestors.reverse();
}

/**
 * Computes the list of currently visible rows given the set of folded node IDs.
 * When a foldable row is collapsed, lines inside its range are skipped and any
 * search matches inside that collapsed range are summed into `hiddenMatchCount`.
 */
export function computeVisibleLines(
  doc: StructuredDocument,
  foldedIds: ReadonlySet<string>,
  searchResult?: BodySearchResult | null,
): VisibleStructuredRow[] {
  const rows: VisibleStructuredRow[] = [];
  const lines = doc.lines;
  const matchesByLine = searchResult?.matchesByLine;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const isFolded =
      line.foldId !== null &&
      line.endLineIndex !== null &&
      foldedIds.has(line.foldId);

    let hiddenMatchCount = 0;
    if (isFolded && line.endLineIndex !== null && matchesByLine) {
      for (let j = i + 1; j <= line.endLineIndex; j++) {
        const lineMatches = matchesByLine[j];
        if (lineMatches) {
          hiddenMatchCount += lineMatches.length;
        }
      }
    }

    rows.push({
      key: `L${line.lineNumber}`,
      lineIndex: i,
      line,
      folded: isFolded,
      hiddenMatchCount,
    });

    if (isFolded && line.endLineIndex !== null) {
      i = line.endLineIndex + 1;
    } else {
      i += 1;
    }
  }

  return rows;
}

// ---------------------------------------------------------------------------
// Per-line Syntax Highlighting & Search Highlight Splitting
// ---------------------------------------------------------------------------

function tokenizeJsonLineSpans(text: string): SyntaxSpan[] {
  const tokens = tokenizeJson(text);
  return tokens.map((t) => ({
    kind: t.type === "whitespace" ? "text" : t.type,
    text: t.text,
    matchState: "none",
  }));
}

function tokenizeXmlTagFragment(tag: string, out: SyntaxSpan[]): void {
  const len = tag.length;
  if (len === 0) return;

  if (tag.startsWith("<!--")) {
    out.push({ kind: "xmlComment", text: tag, matchState: "none" });
    return;
  }
  if (tag.startsWith("<![CDATA[")) {
    out.push({ kind: "xmlCdata", text: tag, matchState: "none" });
    return;
  }
  if (tag.startsWith("<?") || tag.startsWith("<!")) {
    out.push({ kind: "xmlDecl", text: tag, matchState: "none" });
    return;
  }

  let i = 0;
  // Opening `<` or `</`
  if (tag.startsWith("</")) {
    out.push({ kind: "punctuation", text: "</", matchState: "none" });
    i = 2;
  } else if (tag.startsWith("<")) {
    out.push({ kind: "punctuation", text: "<", matchState: "none" });
    i = 1;
  }

  // Leading whitespace before tag name (unusual, keep lossless)
  const wsStart = i;
  while (i < len && (tag[i] === " " || tag[i] === "\t")) i += 1;
  if (i > wsStart) {
    out.push({ kind: "text", text: tag.slice(wsStart, i), matchState: "none" });
  }

  // Tag name
  const nameStart = i;
  while (
    i < len &&
    tag[i] !== " " &&
    tag[i] !== "\t" &&
    tag[i] !== "/" &&
    tag[i] !== ">"
  ) {
    i += 1;
  }
  if (i > nameStart) {
    out.push({
      kind: "xmlTag",
      text: tag.slice(nameStart, i),
      matchState: "none",
    });
  }

  // Attributes & closing punctuation
  while (i < len) {
    const ch = tag[i];

    if (ch === " " || ch === "\t") {
      let j = i + 1;
      while (j < len && (tag[j] === " " || tag[j] === "\t")) j += 1;
      out.push({ kind: "text", text: tag.slice(i, j), matchState: "none" });
      i = j;
      continue;
    }

    if (tag.startsWith("/>", i)) {
      out.push({ kind: "punctuation", text: "/>", matchState: "none" });
      i += 2;
      continue;
    }

    if (ch === ">" || ch === "=" || ch === "/") {
      out.push({ kind: "punctuation", text: ch, matchState: "none" });
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < len && tag[j] !== ch) j += 1;
      if (j < len) j += 1;
      out.push({
        kind: "xmlAttrValue",
        text: tag.slice(i, j),
        matchState: "none",
      });
      i = j;
      continue;
    }

    // Attribute name
    let j = i + 1;
    while (
      j < len &&
      tag[j] !== " " &&
      tag[j] !== "\t" &&
      tag[j] !== "=" &&
      tag[j] !== "/" &&
      tag[j] !== ">" &&
      tag[j] !== '"' &&
      tag[j] !== "'"
    ) {
      j += 1;
    }
    out.push({
      kind: "xmlAttrName",
      text: tag.slice(i, j),
      matchState: "none",
    });
    i = j;
  }
}

function tokenizeXmlLineSpans(
  text: string,
  xmlLineKind?: XmlLineKind,
): SyntaxSpan[] {
  if (!text) return [];

  if (xmlLineKind === "comment") {
    return [{ kind: "xmlComment", text, matchState: "none" }];
  }
  if (xmlLineKind === "cdata") {
    return [{ kind: "xmlCdata", text, matchState: "none" }];
  }
  if (xmlLineKind === "decl") {
    return [{ kind: "xmlDecl", text, matchState: "none" }];
  }
  if (xmlLineKind === "text") {
    return [{ kind: "text", text, matchState: "none" }];
  }

  const spans: SyntaxSpan[] = [];
  const rawTokens = tokenizeXml(text);
  for (const tok of rawTokens) {
    if (tok.kind === "text") {
      spans.push({ kind: "text", text: tok.value, matchState: "none" });
    } else {
      tokenizeXmlTagFragment(tok.value, spans);
    }
  }
  return spans;
}

/**
 * Losslessly overlays search-match highlights onto a line's syntax spans.
 * Invariant: `result.map(s => s.text).join("") === spans.map(s => s.text).join("")`.
 */
export function applySearchHighlights(
  spans: readonly SyntaxSpan[],
  lineMatches: readonly BodySearchMatch[] | undefined,
  activeMatchIndex: number,
  maxHighlightEndCol?: number,
): SyntaxSpan[] {
  if (!lineMatches || lineMatches.length === 0) {
    return spans as SyntaxSpan[];
  }

  const out: SyntaxSpan[] = [];
  let cursor = 0;

  for (const span of spans) {
    const spanStart = cursor;
    const spanEnd = cursor + span.text.length;
    cursor = spanEnd;

    if (span.text.length === 0) continue;

    // Stop applying highlights past the visible prefix on folded lines
    if (maxHighlightEndCol !== undefined && spanStart >= maxHighlightEndCol) {
      out.push(span);
      continue;
    }

    const effectiveSpanEnd =
      maxHighlightEndCol !== undefined
        ? Math.min(spanEnd, maxHighlightEndCol)
        : spanEnd;

    let pos = spanStart;

    for (const m of lineMatches) {
      if (m.endCol <= pos) continue;
      if (m.startCol >= effectiveSpanEnd) break;

      const hitStart = Math.max(pos, m.startCol);
      const hitEnd = Math.min(effectiveSpanEnd, m.endCol);

      if (hitStart > pos) {
        out.push({
          kind: span.kind,
          text: span.text.slice(pos - spanStart, hitStart - spanStart),
          matchState: "none",
        });
      }

      if (hitEnd > hitStart) {
        out.push({
          kind: span.kind,
          text: span.text.slice(hitStart - spanStart, hitEnd - spanStart),
          matchState:
            m.matchIndex === activeMatchIndex ? "active" : "match",
        });
      }

      pos = hitEnd;
    }

    if (pos < spanEnd) {
      out.push({
        kind: span.kind,
        text: span.text.slice(pos - spanStart),
        matchState: "none",
      });
    }
  }

  return out;
}

/**
 * Produces syntax-colored + search-highlighted spans for a single visible row.
 */
export function tokenizeLineWithHighlights(
  language: StructuredLanguage,
  line: StructuredLine,
  folded: boolean,
  lineMatches: readonly BodySearchMatch[] | undefined,
  activeMatchIndex: number,
): SyntaxSpan[] {
  if (folded && line.collapsedPrefix !== null && line.collapsedSummary !== null) {
    const prefixSpans =
      language === "json"
        ? tokenizeJsonLineSpans(line.collapsedPrefix)
        : tokenizeXmlLineSpans(line.collapsedPrefix, "open");

    const highlightedPrefix = applySearchHighlights(
      prefixSpans,
      lineMatches,
      activeMatchIndex,
      line.collapsedPrefix.length,
    );

    const out: SyntaxSpan[] = [
      ...highlightedPrefix,
      {
        kind: "summary",
        text: line.collapsedSummary,
        matchState: "none",
      },
    ];

    if (line.collapsedSuffix) {
      if (language === "json") {
        out.push({
          kind: "punctuation",
          text: line.collapsedSuffix,
          matchState: "none",
        });
      } else {
        out.push(...tokenizeXmlLineSpans(line.collapsedSuffix, "close"));
      }
    }

    return out;
  }

  const baseSpans =
    language === "json"
      ? tokenizeJsonLineSpans(line.text)
      : tokenizeXmlLineSpans(line.text, line.xmlLineKind);

  return applySearchHighlights(baseSpans, lineMatches, activeMatchIndex);
}
