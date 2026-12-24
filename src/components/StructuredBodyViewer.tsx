/**
 * StructuredBodyViewer — Virtualized, foldable, searchable JSON & XML viewer.
 *
 * macOS 13.7.8 + NSH 0.8.1 safety:
 * - Zero `<If>` unmounts (uses `class="hidden"` and `<Visible>`).
 * - Uses `<List>` (recycled cells) for virtualized rendering of large JSON/XML.
 * - Uses grow-only inline `<Text>` span slots per cell so `<Each>` never shrinks
 *   and never triggers NSView teardown on macOS 13.
 * - Always wraps selectable text in `<View selectable>` (never `<Text selectable>`).
 * - Never destructures component props.
 */

import { computed, effect, List, Scroll, signal, Text, untracked, View } from "nsh";
import type { InputRef, ListRef } from "nsh";
import { Button, Input } from "nsh/base";
import { shortcutLabel, useI18n } from "../i18n";
import { tokenizeLineWithHighlights } from "../engine";
import { TextTooltip } from "./ui";
import type {
  BodySearchResult,
  StructuredDocument,
  SyntaxSpan,
  SyntaxSpanKind,
  VisibleStructuredRow,
} from "../engine";

const MAX_SPANS_PER_LINE = 120;

function useGrowOnlySlots(getLength: () => number, initialMin = 10) {
  const highWater = signal(Math.max(initialMin, untracked(getLength)));
  effect(() => {
    const len = getLength();
    if (len > untracked(highWater)) {
      highWater.set(len);
    }
  });
  return computed(() =>
    Array.from({ length: highWater() }, (_, idx) => idx),
  );
}

function coalesceSpans(spans: SyntaxSpan[]): SyntaxSpan[] {
  if (spans.length <= MAX_SPANS_PER_LINE) return spans;
  const head = spans.slice(0, MAX_SPANS_PER_LINE - 1);
  const tailText = spans
    .slice(MAX_SPANS_PER_LINE - 1)
    .map((s) => s.text)
    .join("");
  head.push({ kind: "text", text: tailText, matchState: "none" });
  return head;
}

function syntaxKindClass(kind: SyntaxSpanKind): string {
  switch (kind) {
    case "key":
    case "xmlTag":
      return "text-sky-600 dark:text-sky-400 font-medium";
    case "string":
    case "xmlAttrValue":
      return "text-emerald-600 dark:text-emerald-400";
    case "number":
    case "xmlAttrName":
    case "xmlCdata":
      return "text-amber-600 dark:text-amber-400";
    case "boolean":
    case "xmlDecl":
      return "text-violet-600 dark:text-violet-400 font-medium";
    case "null":
      return "text-rose-600 dark:text-rose-400 italic";
    case "xmlComment":
      return "text-muted-foreground italic";
    case "summary":
      return "text-muted-foreground bg-muted/70 font-medium";
    case "punctuation":
      return "text-muted-foreground";
    case "text":
    default:
      return "text-foreground";
  }
}

function spanClass(span: SyntaxSpan | undefined): string {
  if (!span) return "text-foreground";
  if (span.matchState === "active") {
    return "bg-primary text-primary-foreground font-bold";
  }
  if (span.matchState === "match") {
    return "bg-amber-400/35 text-foreground font-semibold";
  }
  return syntaxKindClass(span.kind);
}

// ---------------------------------------------------------------------------
// Search Bar
// ---------------------------------------------------------------------------

export function StructuredBodySearchBar(props: {
  open: boolean;
  query: string;
  caseSensitive: boolean;
  matchCount: number;
  activeMatchIndex: number;
  truncated: boolean;
  onQueryChange: (value: string) => void;
  onToggleCaseSensitive: () => void;
  onPrevMatch: () => void;
  onNextMatch: () => void;
  onClose: () => void;
  inputRef?: (node: InputRef | null) => void;
}) {
  const { t } = useI18n();
  const countLabel = () => {
    if (!props.query) return "";
    if (props.matchCount === 0) return t("structuredBody.noMatches");
    const safeIdx = Math.min(props.activeMatchIndex, props.matchCount - 1) + 1;
    return `${safeIdx} / ${props.matchCount}${props.truncated ? "+" : ""}`;
  };

  return (
    <View
      testID="res-search-bar"
      class={
        props.open
          ? "flex-row items-center gap-1.5 rounded-(--radius) border border-border bg-muted/40 px-2 py-1"
          : "hidden"
      }
    >
      <Input
        ref={(node) => props.inputRef?.(node)}
        testID="res-search-input"
        value={props.query}
        placeholder={t("structuredBody.searchJsonXmlResponse")}
        autoCapitalize="none"
        autoCorrect={false}
        submitBehavior="submit"
        onChange={({ value }) => props.onQueryChange(value)}
        onSubmit={() => props.onNextMatch()}
        class="flex-1 min-w-[140px] rounded border border-input bg-card px-2 py-0.5 text-xs font-mono text-foreground"
      />

      <Button
        testID="res-search-clear-btn"
        accessibilityLabel="Clear search query"
        onPress={() => props.onQueryChange("")}
        class={
          props.query.length > 0
            ? "w-5 h-5 items-center justify-center rounded hover:bg-accent"
            : "hidden"
        }
      >
        <Text class="text-xs text-muted-foreground">×</Text>
      </Button>

      <Text
        testID="res-search-count"
        class={
          props.query.length > 0
            ? `text-[11px] font-mono px-1 ${
                props.matchCount === 0
                  ? "text-rose-400"
                  : "text-muted-foreground"
              }`
            : "hidden"
        }
      >
        {countLabel()}
      </Text>

      <Button
        testID="res-search-case-btn"
        accessibilityLabel="Match case"
        tooltip={<TextTooltip text={t("structuredBody.matchCase")} />}
        selected={props.caseSensitive}
        onPress={props.onToggleCaseSensitive}
        class={`px-1.5 py-0.5 rounded border ${
          props.caseSensitive
            ? "border-primary bg-primary/15"
            : "border-border bg-card hover:bg-accent"
        }`}
      >
        <Text
          class={`text-[11px] font-mono font-semibold ${
            props.caseSensitive ? "text-primary" : "text-muted-foreground"
          }`}
        >
          Aa
        </Text>
      </Button>

      <Button
        testID="res-search-prev-btn"
        accessibilityLabel="Previous match"
        tooltip={<TextTooltip text={t("structuredBody.previousMatch", { keys: shortcutLabel("mod+shift+g") })} />}
        disabled={props.matchCount === 0}
        onPress={props.onPrevMatch}
        class="w-6 h-6 items-center justify-center rounded border border-border bg-card hover:bg-accent disabled:opacity-40"
      >
        <Text class="text-[11px] text-foreground">↑</Text>
      </Button>

      <Button
        testID="res-search-next-btn"
        accessibilityLabel="Next match"
        tooltip={<TextTooltip text={t("structuredBody.nextMatch", { keys: shortcutLabel("mod+g") })} />}
        disabled={props.matchCount === 0}
        onPress={props.onNextMatch}
        class="w-6 h-6 items-center justify-center rounded border border-border bg-card hover:bg-accent disabled:opacity-40"
      >
        <Text class="text-[11px] text-foreground">↓</Text>
      </Button>

      <Button
        testID="res-search-close-btn"
        accessibilityLabel="Close search"
        tooltip={<TextTooltip text={t("structuredBody.closeSearch")} />}
        onPress={props.onClose}
        class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
      >
        <Text class="text-xs text-muted-foreground">✕</Text>
      </Button>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Virtualized Structured Body List
// ---------------------------------------------------------------------------

export function StructuredBodyList(props: {
  doc: StructuredDocument;
  visibleRows: VisibleStructuredRow[];
  searchResult: BodySearchResult;
  activeMatchIndex: number;
  activeMatchLineIndex: number;
  wordWrap: boolean;
  testID: string;
  onToggleFold: (foldId: string) => void;
  listRef?: (node: ListRef | null) => void;
}) {
  const gutterDigits = computed(() =>
    Math.max(2, String(props.doc.lines.length).length),
  );
  const gutterWidth = computed(() => Math.max(28, gutterDigits() * 8 + 10));
  const nowrapWidth = computed(() =>
    Math.max(640, props.doc.maxLineChars * 7.6 + gutterWidth() + 72),
  );

  const renderList = () => (
    <List
      ref={(node) => props.listRef?.(node)}
      testID={props.testID}
      bounces={false}
      each={props.visibleRows}
      keyExtractor={(r) => r.key}
      class="flex-1"
      contentClass="py-2 px-1"
    >
      {(row) => {
        const spans = computed<SyntaxSpan[]>(() => {
          const current = row();
          const lineMatches =
            props.searchResult.matchesByLine[current.lineIndex];
          const raw = tokenizeLineWithHighlights(
            props.doc.language,
            current.line,
            current.folded,
            lineMatches,
            props.activeMatchIndex,
          );
          return coalesceSpans(raw);
        });

        const slotIndices = useGrowOnlySlots(() => spans().length, 10);

        const isActiveRow = () =>
          props.activeMatchLineIndex >= 0 &&
          row().lineIndex === props.activeMatchLineIndex;

        const isFoldable = () =>
          row().line.foldId !== null && row().line.endLineIndex !== null;

        return (
          <View
            class={`flex-row items-start px-1.5 py-0.5 rounded ${
              isActiveRow() ? "bg-primary/10" : "hover:bg-muted/30"
            }`}
          >
            {/* Line Number Gutter */}
            <View
              style={{ width: gutterWidth() }}
              class="items-end pr-2 pt-0.5"
            >
              <Text class="font-mono text-[11px] leading-5 text-muted-foreground/60">
                {String(row().line.lineNumber)}
              </Text>
            </View>

            {/* Fold Toggle Button / Spacer */}
            <View class="w-5 items-center justify-center pt-0.5">
              <Button
                testID={
                  isFoldable()
                    ? `res-fold-toggle-${row().line.lineNumber}`
                    : undefined
                }
                accessibilityLabel={
                  isFoldable()
                    ? `Toggle fold line ${row().line.lineNumber}`
                    : "Line spacer"
                }
                disabled={!isFoldable()}
                onPress={() => {
                  const foldId = row().line.foldId;
                  if (foldId) props.onToggleFold(foldId);
                }}
                class={
                  isFoldable()
                    ? "w-4 h-4 items-center justify-center rounded hover:bg-accent"
                    : "hidden"
                }
              >
                <Text class="text-[10px] text-muted-foreground">
                  {row().folded ? "▸" : "▾"}
                </Text>
              </Button>
            </View>

            {/* Code Line (Selectable View + Grow-only Inline Spans) */}
            <View selectable class="flex-1 flex-row items-center gap-2 pl-0.5">
              <Text class="font-mono text-xs leading-5 text-foreground flex-1">
                <Each of={slotIndices()} key={(slotIdx) => slotIdx}>
                  {(slotIdx) => {
                    const sp = () => spans()[slotIdx()];
                    return <Text class={spanClass(sp())}>{sp()?.text ?? ""}</Text>;
                  }}
                </Each>
              </Text>

              {/* Hidden Match Badge when Folded */}
              <View
                testID={
                  row().folded && row().hiddenMatchCount > 0
                    ? `res-fold-hidden-matches-${row().line.lineNumber}`
                    : undefined
                }
                class={
                  row().folded && row().hiddenMatchCount > 0
                    ? "rounded-full bg-amber-500/20 border border-amber-500/40 px-1.5 py-0.5"
                    : "hidden"
                }
              >
                <Text class="font-mono text-[10px] font-semibold text-amber-400">
                  {`${row().hiddenMatchCount} match${row().hiddenMatchCount === 1 ? "" : "es"}`}
                </Text>
              </View>
            </View>
          </View>
        );
      }}
    </List>
  );

  if (props.wordWrap) {
    return (
      <View class="flex-col flex-1 rounded-(--radius) border border-border bg-card">
        {renderList()}
      </View>
    );
  }

  return (
    <View class="flex-col flex-1 rounded-(--radius) border border-border bg-card">
      <Scroll horizontal bounces={false} class="flex-1">
        <View style={{ width: nowrapWidth() }} class="flex-col flex-1">
          {renderList()}
        </View>
      </Scroll>
    </View>
  );
}
