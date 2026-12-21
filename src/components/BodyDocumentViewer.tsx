/**
 * BodyDocumentViewer — virtualized, foldable, searchable view of a Rust-side
 * `BodyDocument`. Only the rows near the viewport exist, and each row asks the
 * document for its own line, so a body of any size costs the same to show.
 *
 * macOS 13.7.8 + NSH 0.8.1 safety (as `StructuredBodyViewer`):
 * - Zero `<If>` unmounts (uses `class="hidden"`).
 * - Grow-only inline `<Text>` span slots per cell, so `<Each>` never shrinks.
 * - Selectable text is wrapped in `<View selectable>`.
 */

import { computed, effect, List, Scroll, signal, Text, untracked, View } from "nsh";
import type { ListRef } from "nsh";
import { Button } from "nsh/base";
import type { BodyDocument } from "rustman/native";
import { applySearchHighlights, tokenizeLineWithHighlights } from "../engine";
import type {
  BodySearchMatch,
  StructuredLine,
  SyntaxSpan,
  SyntaxSpanKind,
  XmlLineKind,
} from "../engine";

const MAX_SPANS_PER_LINE = 120;
/** Rust cuts displayed lines at this many chars (`MAX_DISPLAY_CHARS`). */
const MAX_DISPLAY_CHARS = 4000;

export type BodyHighlightLanguage = "json" | "xml" | "text";

function useGrowOnlySlots(getLength: () => number, initialMin = 10) {
  const highWater = signal(Math.max(initialMin, untracked(getLength)));
  effect(() => {
    const len = getLength();
    if (len > untracked(highWater)) {
      highWater.set(len);
    }
  });
  return computed(() => Array.from({ length: highWater() }, (_, idx) => idx));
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

function toSearchMatches(flat: number[], line: number): BodySearchMatch[] {
  const out: BodySearchMatch[] = [];
  for (let i = 0; i + 2 < flat.length; i += 3) {
    out.push({ matchIndex: flat[i], lineIndex: line, startCol: flat[i + 1], endCol: flat[i + 2] });
  }
  return out;
}

export function BodyDocumentViewer(props: {
  doc: BodyDocument | null;
  /** How rows are colored (`text`: none). */
  highlight: BodyHighlightLanguage;
  /** Line indices to show, in order (`doc.visibleLines(folded)`). */
  visibleLines: number[];
  foldedLines: ReadonlySet<number>;
  /** Changes whenever the document's search results change. */
  searchVersion: number;
  searchActive: boolean;
  activeMatchIndex: number;
  activeMatchLine: number;
  wordWrap: boolean;
  testID: string;
  onToggleFold?: (line: number) => void;
  listRef?: (node: ListRef | null) => void;
}) {
  const gutterDigits = computed(() =>
    Math.max(2, String(props.doc?.lineCount ?? 0).length),
  );
  const gutterWidth = computed(() => Math.max(28, gutterDigits() * 8 + 10));
  const nowrapWidth = computed(() =>
    Math.max(
      640,
      Math.min(props.doc?.maxLineChars ?? 0, MAX_DISPLAY_CHARS + 40) * 7.6 +
        gutterWidth() +
        72,
    ),
  );

  const renderList = () => (
    <List
      ref={(node) => props.listRef?.(node)}
      testID={props.testID}
      bounces={false}
      estimatedItemSize={24}
      each={props.visibleLines}
      class="flex-1"
      contentClass="py-2 px-1"
    >
      {(lineIndex) => {
        const info = computed(() => props.doc?.row(lineIndex()) ?? null);
        const folded = () => props.foldedLines.has(lineIndex());
        const isFoldable = () => (info()?.foldEnd ?? -1) >= 0;

        const lineMatches = computed<BodySearchMatch[] | undefined>(() => {
          props.searchVersion;
          if (!props.searchActive || !props.doc) return undefined;
          const flat = props.doc.lineMatches(lineIndex());
          return flat.length > 0 ? toSearchMatches(flat, lineIndex()) : undefined;
        });

        const hiddenMatchCount = computed(() => {
          props.searchVersion;
          if (!props.searchActive || !props.doc || !folded() || !isFoldable()) return 0;
          return props.doc.hiddenMatchCount(lineIndex());
        });

        const spans = computed<SyntaxSpan[]>(() => {
          const row = info();
          if (!row) return [];
          let base: SyntaxSpan[];
          if (props.highlight === "text") {
            base = applySearchHighlights(
              [{ kind: "text", text: row.text, matchState: "none" }],
              lineMatches(),
              props.activeMatchIndex,
            );
          } else {
            const line: StructuredLine = {
              lineNumber: row.lineNumber,
              depth: 0,
              text: row.text,
              foldId: isFoldable() ? String(lineIndex()) : null,
              endLineIndex: isFoldable() ? row.foldEnd : null,
              parentFoldId: null,
              collapsedPrefix: row.collapsedPrefix ?? null,
              collapsedSummary: row.collapsedSummary ?? null,
              collapsedSuffix: row.collapsedSuffix ?? null,
              ...(row.xmlKind ? { xmlLineKind: row.xmlKind as XmlLineKind } : {}),
            };
            base = tokenizeLineWithHighlights(
              props.highlight,
              line,
              folded() && isFoldable(),
              lineMatches(),
              props.activeMatchIndex,
            );
          }
          if (row.hiddenChars > 0 && !(folded() && isFoldable())) {
            base = [
              ...base,
              {
                kind: "summary",
                text: ` … +${row.hiddenChars.toLocaleString()} chars `,
                matchState: "none",
              },
            ];
          }
          return coalesceSpans(base);
        });

        const slotIndices = useGrowOnlySlots(() => spans().length, 10);

        const isActiveRow = () =>
          props.activeMatchLine >= 0 && lineIndex() === props.activeMatchLine;

        return (
          <View
            class={`flex-row items-start px-1.5 py-0.5 rounded ${
              isActiveRow() ? "bg-primary/10" : "hover:bg-muted/30"
            }`}
          >
            <View style={{ width: gutterWidth() }} class="items-end pr-2 pt-0.5">
              <Text class="font-mono text-[11px] leading-5 text-muted-foreground/60">
                {String(info()?.lineNumber ?? "")}
              </Text>
            </View>

            <View class="w-5 items-center justify-center pt-0.5">
              <Button
                testID={
                  isFoldable() ? `res-fold-toggle-${info()?.lineNumber ?? 0}` : undefined
                }
                accessibilityLabel={
                  isFoldable() ? `Toggle fold line ${info()?.lineNumber ?? 0}` : "Line spacer"
                }
                disabled={!isFoldable()}
                onPress={() => {
                  if (isFoldable()) props.onToggleFold?.(lineIndex());
                }}
                class={
                  isFoldable()
                    ? "w-4 h-4 items-center justify-center rounded hover:bg-accent"
                    : "hidden"
                }
              >
                <Text class="text-[10px] text-muted-foreground">
                  {folded() ? "▸" : "▾"}
                </Text>
              </Button>
            </View>

            <View selectable class="flex-1 flex-row items-center gap-2 pl-0.5">
              <Text class="font-mono text-xs leading-5 text-foreground flex-1">
                <Each of={slotIndices()} key={(slotIdx) => slotIdx}>
                  {(slotIdx) => {
                    const sp = () => spans()[slotIdx()];
                    return <Text class={spanClass(sp())}>{sp()?.text ?? ""}</Text>;
                  }}
                </Each>
              </Text>

              <View
                testID={
                  hiddenMatchCount() > 0
                    ? `res-fold-hidden-matches-${info()?.lineNumber ?? 0}`
                    : undefined
                }
                class={
                  hiddenMatchCount() > 0
                    ? "rounded-full bg-amber-500/20 border border-amber-500/40 px-1.5 py-0.5"
                    : "hidden"
                }
              >
                <Text class="font-mono text-[10px] font-semibold text-amber-400">
                  {`${hiddenMatchCount()} match${hiddenMatchCount() === 1 ? "" : "es"}`}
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
