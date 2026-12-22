/**
 * Test results of one request execution: a summary bar, script errors and
 * the assertion rows. Used by the response pane and by run reports.
 *
 * macOS 13.7.8 constraints: toggles hide views with `hidden` instead of
 * unmounting them; lists are recycled `<List>`s with `bounces={false}`.
 */

import { computed, List, Text, View } from "nsh";
import { formatDuration, formatScriptSourceLabel } from "../engine";
import { useI18n } from "../i18n";
import type { ScriptErrorEntry, TestAssertionResult } from "../types/models";
import { AppButton } from "./ui";

export interface TestResultsPanelProps {
  testResults: TestAssertionResult[];
  scriptErrors: ScriptErrorEntry[];
  /** Shows an "Open Console" button when given. */
  onOpenConsole?: () => void;
  /** Prefix of the panel's test IDs (default `res`). */
  testIDPrefix?: string;
}

export function countTestOutcomes(results: TestAssertionResult[]): {
  passed: number;
  failed: number;
  skipped: number;
} {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const t of results) {
    if (t.skipped) skipped += 1;
    else if (t.passed) passed += 1;
    else failed += 1;
  }
  return { passed, failed, skipped };
}

function outcomeLabel(result: TestAssertionResult): string {
  if (result.skipped) return "SKIP";
  return result.passed ? "PASS" : "FAIL";
}

function outcomeBadgeClass(result: TestAssertionResult): string {
  if (result.skipped) return "bg-muted border-border";
  return result.passed
    ? "bg-emerald-500/15 border-emerald-500/40"
    : "bg-rose-500/15 border-rose-500/40";
}

function outcomeTextClass(result: TestAssertionResult): string {
  if (result.skipped) return "text-muted-foreground";
  return result.passed ? "text-emerald-400" : "text-rose-400";
}

export function TestResultsPanel(props: TestResultsPanelProps) {
  const { t } = useI18n();
  const prefix = () => props.testIDPrefix ?? "res";
  const results = computed(() => props.testResults);
  const errors = computed(() => props.scriptErrors);
  const counts = computed(() => countTestOutcomes(results()));

  return (
    <View class="flex-col flex-1 gap-2">
      {/* Summary Bar */}
      <View class="flex-row items-center justify-between rounded-(--radius) border border-border bg-muted/40 px-3 py-1.5 gap-2">
        <View class="flex-row items-center gap-3">
          <Text
            testID={`${prefix()}-tests-summary`}
            class="text-xs font-semibold text-foreground"
          >
            {results().length === 0
              ? t("testResults.noAssertionsRun")
              : t("testResults.v0CountPassed", { v0: counts().passed, count: results().length })}
          </Text>
          <Text
            class={
              counts().failed > 0
                ? "text-[11px] font-mono font-semibold text-rose-400"
                : "hidden"
            }
          >
            {t("testResults.v0Failed", { v0: counts().failed })}
          </Text>
          <Text
            testID={`${prefix()}-tests-skipped`}
            class={
              counts().skipped > 0
                ? "text-[11px] font-mono font-semibold text-muted-foreground"
                : "hidden"
            }
          >
            {t("testResults.v0Skipped", { v0: counts().skipped })}
          </Text>
          <Text
            class={
              errors().length > 0
                ? "text-[11px] font-mono font-semibold text-amber-400"
                : "hidden"
            }
          >
            {t(errors().length === 1 ? "testResults.scriptErrorOne" : "testResults.scriptErrorMany", { count: errors().length })}
          </Text>
        </View>
        <View class={props.onOpenConsole ? "" : "hidden"}>
          <AppButton
            testID={`${prefix()}-tests-open-console-btn`}
            label={t("response.openConsole")}
            variant="ghost"
            size="xs"
            onPress={() => props.onOpenConsole?.()}
          />
        </View>
      </View>

      {/* Script Errors Section */}
      <View
        testID={`${prefix()}-script-errors-box`}
        class={
          errors().length > 0
            ? "flex-col gap-1.5 rounded-(--radius) border border-destructive/40 bg-destructive/10 p-2.5"
            : "hidden"
        }
      >
        <Text class="text-[10px] font-bold uppercase text-rose-400">
          {t("testResults.scriptErrors")}
        </Text>
        <List
          bounces={false}
          each={errors()}
          keyExtractor={(se) => se.id}
          class="max-h-[110px]"
          contentClass="gap-1"
        >
          {(se) => (
            <View selectable class="flex-col gap-0.5">
              <Text class="text-[10px] font-mono text-rose-300">
                {formatScriptSourceLabel(se().source)}
              </Text>
              <Text class="text-xs font-mono text-foreground">
                {se().message}
              </Text>
            </View>
          )}
        </List>
      </View>

      {/* Empty State */}
      <View
        testID={`${prefix()}-tests-empty`}
        class={
          results().length === 0 && errors().length === 0
            ? "flex-1 items-center justify-center rounded-(--radius) border border-border bg-card p-6 gap-1.5"
            : "hidden"
        }
      >
        <Text class="text-xs font-semibold text-foreground">
          {t("testResults.noTestResultsYet")}
        </Text>
        <Text class="text-[11px] text-muted-foreground text-center">
          {t("testResults.addPmTestAssertionsInThe")}
        </Text>
      </View>

      {/* Assertions List */}
      <List
        testID={`${prefix()}-tests-list`}
        bounces={false}
        each={results()}
        keyExtractor={(t) => t.id}
        class={results().length > 0 ? "flex-1 rounded-(--radius) border border-border bg-card" : "hidden"}
      >
        {(result, index) => (
          <View
            testID={`${prefix()}-test-row-${index()}`}
            class={`flex-col border-b border-border/50 px-3 py-2 gap-1 ${
              index() % 2 === 1 ? "bg-muted/15" : ""
            }`}
          >
            <View class="flex-row items-center gap-2">
              <View class={`rounded border px-1.5 py-0.5 ${outcomeBadgeClass(result())}`}>
                <Text class={`font-mono text-[10px] font-bold ${outcomeTextClass(result())}`}>
                  {outcomeLabel(result())}
                </Text>
              </View>
              <Text class="flex-1 text-xs font-medium text-foreground">
                {result().name}
              </Text>
              <Text class="text-[10px] font-mono text-muted-foreground">
                {result().source.phase === "assertion"
                  ? "Assertion"
                  : result().source.scope === "request"
                    ? "Request"
                    : `${result().source.scope === "collection" ? "Collection" : "Folder"}: ${result().source.name}`}
              </Text>
              <Text class="text-[10px] font-mono text-muted-foreground">
                {formatDuration(result().durationMs)}
              </Text>
            </View>
            <View
              selectable
              class={result().error ? "pl-12" : "hidden"}
            >
              <Text class="text-[11px] font-mono text-rose-400">
                {result().error ?? ""}
              </Text>
            </View>
          </View>
        )}
      </List>
    </View>
  );
}
