import { describe, expect, test } from "nsh/test";
import {
  applySearchHighlights,
  buildJsonDocument,
  buildXmlDocument,
  collectAncestorFoldIds,
  computeVisibleLines,
  searchStructuredDocument,
  tokenizeLineWithHighlights,
} from "./structuredBody";

describe("structuredBody — JSON folding & search", () => {
  const SAMPLE_JSON = JSON.stringify(
    {
      user: {
        name: "Ada Lovelace",
        roles: ["admin", "architect"],
      },
      emptyObj: {},
      emptyArr: [],
      active: true,
      notes: null,
    },
    null,
    2,
  );

  test("builds JSON lines matching JSON.stringify(null, 2) with exact fold ranges and summaries", () => {
    const doc = buildJsonDocument(SAMPLE_JSON);
    expect(doc.language).toBe("json");
    expect(doc.lines.map((l) => l.text).join("\n")).toBe(SAMPLE_JSON);

    // Root object, "user" object, and "roles" array are foldable; emptyObj/emptyArr are not
    expect(doc.foldableIds.length).toBe(3);

    const rootLine = doc.lines[0];
    expect(rootLine.foldId).toBe("j:0");
    expect(rootLine.endLineIndex).toBe(doc.lines.length - 1);
    expect(rootLine.collapsedSummary).toBe("{ … 5 keys }");

    const userLine = doc.lines[1];
    expect(userLine.foldId).toBe("j:1");
    expect(userLine.collapsedSummary).toBe("{ … 2 keys }");
    expect(userLine.collapsedSuffix).toBe(",");

    const rolesLine = doc.lines[3];
    expect(rolesLine.foldId).toBe("j:3");
    expect(rolesLine.collapsedSummary).toBe("[ … 2 items ]");
    expect(rolesLine.collapsedSuffix).toBe("");
  });

  test("collapsing a node skips descendant lines and preserves original 1-based line numbers", () => {
    const doc = buildJsonDocument(SAMPLE_JSON);
    const visible = computeVisibleLines(doc, new Set(["j:1"]));

    // Lines 3..8 (inside "user") are skipped
    const lineNumbers = visible.map((r) => r.line.lineNumber);
    expect(lineNumbers).toEqual([1, 2, 9, 10, 11, 12, 13]);
    expect(visible[1].folded).toBe(true);

    // Folded line renders inline summary with trailing comma
    const foldedSpans = tokenizeLineWithHighlights(
      "json",
      visible[1].line,
      true,
      undefined,
      0,
    );
    expect(foldedSpans.map((s) => s.text).join("")).toBe(
      '  "user": { … 2 keys },',
    );
  });

  test("searches across folded nodes, reports hiddenMatchCount, and collects ancestor fold IDs", () => {
    const doc = buildJsonDocument(SAMPLE_JSON);
    const result = searchStructuredDocument(doc, "a", false);
    expect(result.matches.length).toBeGreaterThan(3);

    const exactRoleSearch = searchStructuredDocument(doc, "architect", false);
    expect(exactRoleSearch.matches.length).toBe(1);
    const matchLineIdx = exactRoleSearch.matches[0].lineIndex;

    // Ancestor chain for "architect": root -> user -> roles
    const ancestors = collectAncestorFoldIds(doc, matchLineIdx);
    expect(ancestors).toEqual(["j:0", "j:1", "j:3"]);

    // When "user" is folded, its row reports 1 hidden match
    const visible = computeVisibleLines(doc, new Set(["j:1"]), exactRoleSearch);
    expect(visible[1].hiddenMatchCount).toBe(1);

    // Case-sensitive search distinguishes casing
    const csMiss = searchStructuredDocument(doc, "ARCHITECT", true);
    expect(csMiss.matches.length).toBe(0);
    const ciHit = searchStructuredDocument(doc, "ARCHITECT", false);
    expect(ciHit.matches.length).toBe(1);
  });

  test("search highlight overlay splits spans losslessly and distinguishes active vs other matches", () => {
    const doc = buildJsonDocument('{"alpha": "alpha and alpha"}');
    const search = searchStructuredDocument(doc, "alpha", false);
    expect(search.matches.length).toBe(3);

    const line = doc.lines[1];
    const spans = tokenizeLineWithHighlights(
      "json",
      line,
      false,
      search.matchesByLine[1],
      1, // second match active
    );

    // Lossless text invariant
    expect(spans.map((s) => s.text).join("")).toBe(line.text);
    expect(spans.filter((s) => s.matchState === "active").map((s) => s.text)).toEqual([
      "alpha",
    ]);
    expect(spans.filter((s) => s.matchState === "match").map((s) => s.text)).toEqual([
      "alpha",
      "alpha",
    ]);

    // Direct applySearchHighlights sanity
    const direct = applySearchHighlights(
      [{ kind: "string", text: "hello world", matchState: "none" }],
      [{ matchIndex: 0, lineIndex: 0, startCol: 6, endCol: 11 }],
      0,
    );
    expect(direct.map((s) => s.text).join("")).toBe("hello world");
    expect(direct[1]).toEqual({
      kind: "string",
      text: "world",
      matchState: "active",
    });
  });

  test("degrades gracefully on invalid JSON", () => {
    const doc = buildJsonDocument("{invalid\nline2");
    expect(doc.lines.length).toBe(2);
    expect(doc.foldableIds).toEqual([]);
  });
});

describe("structuredBody — XML folding & search", () => {
  const SAMPLE_XML = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    "  <!-- Main feed -->",
    "  <title>Rustman</title>",
    "  <entries>",
    '    <entry id="1" active="true">',
    "      <author>Ada</author>",
    "      <summary><![CDATA[Hello <world>]]></summary>",
    "    </entry>",
    "    <empty/>",
    "  </entries>",
    "</feed>",
  ].join("\n");

  test("builds foldable XML tree with inline leaf elements, attributes, comments, and CDATA", () => {
    const doc = buildXmlDocument(SAMPLE_XML);
    expect(doc.language).toBe("xml");
    // <feed>, <entries>, <entry> are multi-line foldable elements
    expect(doc.foldableIds.length).toBe(3);

    const feedLine = doc.lines[1];
    expect(feedLine.foldId).toBe("x:1");
    expect(feedLine.collapsedSuffix).toBe("</feed>");
    expect(feedLine.collapsedSummary).toBe(" … 3 nodes ");

    const entriesLine = doc.lines[4];
    expect(entriesLine.foldId).toBe("x:4");
    expect(entriesLine.collapsedSuffix).toBe("</entries>");
    expect(entriesLine.collapsedSummary).toBe(" … 2 nodes ");

    // Inline leaf <title>Rustman</title> is single-line and non-foldable
    const titleLine = doc.lines[3];
    expect(titleLine.text.trim()).toBe("<title>Rustman</title>");
    expect(titleLine.foldId).toBeNull();
  });

  test("folding XML elements shows inline open + summary + close tag and searches inside folded XML", () => {
    const doc = buildXmlDocument(SAMPLE_XML);
    const search = searchStructuredDocument(doc, "Ada", false);
    expect(search.matches.length).toBe(1);

    const matchLineIdx = search.matches[0].lineIndex;
    expect(collectAncestorFoldIds(doc, matchLineIdx)).toEqual([
      "x:1",
      "x:4",
      "x:5",
    ]);

    const visible = computeVisibleLines(doc, new Set(["x:4"]), search);
    const entriesRow = visible.find((r) => r.line.foldId === "x:4");
    expect(entriesRow).toBeDefined();
    expect(entriesRow!.folded).toBe(true);
    expect(entriesRow!.hiddenMatchCount).toBe(1);

    const foldedSpans = tokenizeLineWithHighlights(
      "xml",
      entriesRow!.line,
      true,
      undefined,
      0,
    );
    expect(foldedSpans.map((s) => s.text).join("")).toBe(
      "  <entries> … 2 nodes </entries>",
    );

    // Attribute highlighting on <entry id="1" active="true">
    const entrySpans = tokenizeLineWithHighlights(
      "xml",
      doc.lines[5],
      false,
      undefined,
      0,
    );
    expect(entrySpans.map((s) => s.text).join("")).toBe(doc.lines[5].text);
    expect(entrySpans.some((s) => s.kind === "xmlTag" && s.text === "entry")).toBe(
      true,
    );
    expect(
      entrySpans.some((s) => s.kind === "xmlAttrName" && s.text === "id"),
    ).toBe(true);
    expect(
      entrySpans.some((s) => s.kind === "xmlAttrValue" && s.text === '"1"'),
    ).toBe(true);
  });

  test("handles malformed/unclosed XML tags without crashing or creating broken fold ranges", () => {
    const doc = buildXmlDocument("<root><unclosed><ok>hi</ok></root>");
    expect(doc.lines.length).toBeGreaterThan(0);
    // <root> still cleanly closes; <unclosed> has its foldId cleared
    for (const line of doc.lines) {
      if (line.foldId !== null) {
        expect(line.endLineIndex).not.toBeNull();
        expect(line.endLineIndex!).toBeGreaterThan(line.lineNumber - 1);
      }
    }
  });
});
