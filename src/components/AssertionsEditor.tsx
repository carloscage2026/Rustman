/**
 * Editors for declarative assertions and variable extractors, used by the
 * request builder (and by scenario steps).
 *
 * macOS 13.7.8: rows are recycled `<List>` cells; fields that do not apply
 * to a row's source or operator are hidden with `hidden`, never unmounted.
 */

import { List, Text, View } from "nsh";
import { Button, Checkbox, Input } from "nsh/base";
import {
  ASSERTION_OPERATORS,
  ASSERTION_SOURCES,
  EXTRACTOR_SOURCES,
  VARIABLE_WRITE_SCOPES,
  describeAssertion,
  operatorTakesExpected,
  sourceNeedsTarget,
} from "../engine/checks";
import type {
  AssertionOperator,
  AssertionRule,
  AssertionSource,
  ExtractorRule,
  ExtractorSource,
  VariableWriteScope,
} from "../types/models";
import { createAssertionRule, createExtractorRule } from "../types/models";
import { useI18n } from "../i18n";
import { AppButton, DropdownMenu } from "./ui";

const SOURCE_OPTIONS = ASSERTION_SOURCES.map((s) => ({ value: s.value, label: s.label }));
const OPERATOR_OPTIONS = ASSERTION_OPERATORS.map((o) => ({ value: o.value, label: o.label }));
const EXTRACTOR_OPTIONS = EXTRACTOR_SOURCES.map((s) => ({ value: s.value, label: s.label }));
const SCOPE_OPTIONS = VARIABLE_WRITE_SCOPES.map((s) => ({ value: s.value, label: s.label }));

function EnabledCheckbox(props: { testID: string; checked: boolean; label: string; onChange: (checked: boolean) => void }) {
  return (
    <Checkbox
      testID={props.testID}
      checked={props.checked}
      onChange={({ checked }) => props.onChange(checked)}
      accessibilityLabel={props.label}
      indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary"
      indicator={
        <Text class={props.checked ? "text-[10px] font-bold text-primary-foreground" : "text-[10px] opacity-0"}>
          ✓
        </Text>
      }
    />
  );
}

export function AssertionsEditor(props: {
  assertions: AssertionRule[];
  extractors: ExtractorRule[];
  onAssertionsChange: (rules: AssertionRule[]) => void;
  onExtractorsChange: (rules: ExtractorRule[]) => void;
  testIDPrefix?: string;
}) {
  const { t } = useI18n();
  const prefix = () => props.testIDPrefix ?? "checks";

  function updateAssertion(id: string, patch: Partial<AssertionRule>): void {
    props.onAssertionsChange(props.assertions.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  }

  function updateExtractor(id: string, patch: Partial<ExtractorRule>): void {
    props.onExtractorsChange(props.extractors.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  }

  return (
    <View class="flex-col flex-1 gap-3">
      {/* Assertions */}
      <View class="flex-col flex-1 gap-1.5">
        <View class="flex-row items-center justify-between">
          <Text class="text-[11px] font-semibold uppercase text-muted-foreground">
            {t("request.assertions")}
          </Text>
          <Text class="text-[10px] text-muted-foreground">
            {t("assertions.checkedAfterTheResponseArrivesBefore")}
          </Text>
        </View>
        <View class={props.assertions.length === 0 ? "py-2 px-1" : "hidden"}>
          <Text class="text-xs text-muted-foreground">
            {t("assertions.noAssertionsAddOneToCheck")}
          </Text>
        </View>
        <List
          bounces={false}
          estimatedItemSize={34}
          each={props.assertions}
          keyExtractor={(r) => r.id}
          class={props.assertions.length > 0 ? "flex-1" : "hidden"}
          contentClass="gap-1.5 pb-1"
        >
          {(rule, index) => (
            <View class="flex-row items-center gap-2 px-1">
              <EnabledCheckbox
                testID={`${prefix()}-assert-check-${index()}`}
                checked={rule().enabled}
                label={`Toggle ${describeAssertion(rule())}`}
                onChange={(checked) => updateAssertion(rule().id, { enabled: checked })}
              />
              <DropdownMenu
                triggerTestID={`${prefix()}-assert-source-${index()}`}
                optionTestIDPrefix={`${prefix()}-assert-source-${index()}-opt`}
                options={SOURCE_OPTIONS}
                value={rule().source}
                onChange={(value) => updateAssertion(rule().id, { source: value as AssertionSource })}
                triggerClass="w-[132px]"
              />
              <View class={sourceNeedsTarget(rule().source) ? "flex-1" : "hidden"}>
                <Input
                  testID={`${prefix()}-assert-target-${index()}`}
                  value={rule().target ?? ""}
                  placeholder={ASSERTION_SOURCES.find((s) => s.value === rule().source)?.target ?? ""}
                  autoCapitalize="none"
                  autoCorrect={false}
                  onChange={({ value }) => updateAssertion(rule().id, { target: value })}
                  class="rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
                />
              </View>
              <DropdownMenu
                triggerTestID={`${prefix()}-assert-op-${index()}`}
                optionTestIDPrefix={`${prefix()}-assert-op-${index()}-opt`}
                options={OPERATOR_OPTIONS}
                value={rule().op}
                onChange={(value) => updateAssertion(rule().id, { op: value as AssertionOperator })}
                triggerClass="w-[150px]"
              />
              <View class={operatorTakesExpected(rule().op) ? "flex-1" : "hidden"}>
                <Input
                  testID={`${prefix()}-assert-expected-${index()}`}
                  value={rule().expected ?? ""}
                  placeholder={
                    rule().op === "matchesSchema"
                      ? '{"type": "object", "required": ["id"]}'
                      : rule().op === "typeIs"
                        ? "string, number, integer, boolean, object, array, null"
                        : rule().op === "in"
                          ? "200, 201, 204"
                          : t("assertions.expectedValue")
                  }
                  autoCapitalize="none"
                  autoCorrect={false}
                  onChange={({ value }) => updateAssertion(rule().id, { expected: value })}
                  class="rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
                />
              </View>
              <View class={operatorTakesExpected(rule().op) ? "hidden" : "flex-1"} />
              <Button
                testID={`${prefix()}-assert-del-${index()}`}
                accessibilityLabel="Delete assertion"
                onPress={() => props.onAssertionsChange(props.assertions.filter((r) => r.id !== rule().id))}
                class="w-7 h-7 items-center justify-center rounded hover:bg-destructive/20"
              >
                <Text class="text-xs text-muted-foreground">×</Text>
              </Button>
            </View>
          )}
        </List>
        <View class="flex-row items-center">
          <AppButton
            testID={`${prefix()}-assert-add`}
            label={t("assertions.addAssertion")}
            variant="secondary"
            size="xs"
            onPress={() => props.onAssertionsChange([...props.assertions, createAssertionRule()])}
          />
        </View>
      </View>

      {/* Extractors */}
      <View class="flex-col flex-1 gap-1.5 border-t border-border pt-2">
        <View class="flex-row items-center justify-between">
          <Text class="text-[11px] font-semibold uppercase text-muted-foreground">
            {t("assertions.extractVariables")}
          </Text>
          <Text class="text-[10px] text-muted-foreground">
            {t("assertions.runBeforeTheAssertionsTheNext")}
          </Text>
        </View>
        <View class={props.extractors.length === 0 ? "py-2 px-1" : "hidden"}>
          <Text class="text-xs text-muted-foreground">
            {t("assertions.noExtractorsSaveATokenAn")}
          </Text>
        </View>
        <List
          bounces={false}
          estimatedItemSize={34}
          each={props.extractors}
          keyExtractor={(r) => r.id}
          class={props.extractors.length > 0 ? "flex-1" : "hidden"}
          contentClass="gap-1.5 pb-1"
        >
          {(rule, index) => (
            <View class="flex-row items-center gap-2 px-1">
              <EnabledCheckbox
                testID={`${prefix()}-extract-check-${index()}`}
                checked={rule().enabled}
                label={`Toggle extractor ${rule().varName || index()}`}
                onChange={(checked) => updateExtractor(rule().id, { enabled: checked })}
              />
              <DropdownMenu
                triggerTestID={`${prefix()}-extract-source-${index()}`}
                optionTestIDPrefix={`${prefix()}-extract-source-${index()}-opt`}
                options={EXTRACTOR_OPTIONS}
                value={rule().source}
                onChange={(value) => updateExtractor(rule().id, { source: value as ExtractorSource })}
                triggerClass="w-[120px]"
              />
              <View class={sourceNeedsTarget(rule().source) ? "flex-1" : "hidden"}>
                <Input
                  testID={`${prefix()}-extract-expr-${index()}`}
                  value={rule().expression ?? ""}
                  placeholder={EXTRACTOR_SOURCES.find((s) => s.value === rule().source)?.expression ?? ""}
                  autoCapitalize="none"
                  autoCorrect={false}
                  onChange={({ value }) => updateExtractor(rule().id, { expression: value })}
                  class="rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
                />
              </View>
              <View class={sourceNeedsTarget(rule().source) ? "hidden" : "flex-1"} />
              <Text class="text-xs text-muted-foreground">→</Text>
              <Input
                testID={`${prefix()}-extract-var-${index()}`}
                value={rule().varName}
                placeholder="variableName"
                autoCapitalize="none"
                autoCorrect={false}
                onChange={({ value }) => updateExtractor(rule().id, { varName: value })}
                class="w-[150px] rounded border border-input bg-card px-2 py-1 text-xs font-mono font-semibold text-amber-400"
              />
              <DropdownMenu
                triggerTestID={`${prefix()}-extract-scope-${index()}`}
                optionTestIDPrefix={`${prefix()}-extract-scope-${index()}-opt`}
                options={SCOPE_OPTIONS}
                value={rule().scope}
                onChange={(value) => updateExtractor(rule().id, { scope: value as VariableWriteScope })}
                triggerClass="w-[124px]"
              />
              <Input
                testID={`${prefix()}-extract-default-${index()}`}
                value={rule().defaultValue ?? ""}
                placeholder={t("assertions.default")}
                autoCapitalize="none"
                autoCorrect={false}
                onChange={({ value }) =>
                  updateExtractor(rule().id, value.length > 0 ? { defaultValue: value } : { defaultValue: undefined })
                }
                class="w-[100px] rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
              />
              <Button
                testID={`${prefix()}-extract-del-${index()}`}
                accessibilityLabel="Delete extractor"
                onPress={() => props.onExtractorsChange(props.extractors.filter((r) => r.id !== rule().id))}
                class="w-7 h-7 items-center justify-center rounded hover:bg-destructive/20"
              >
                <Text class="text-xs text-muted-foreground">×</Text>
              </Button>
            </View>
          )}
        </List>
        <View class="flex-row items-center">
          <AppButton
            testID={`${prefix()}-extract-add`}
            label={t("assertions.addExtractor")}
            variant="secondary"
            size="xs"
            onPress={() => props.onExtractorsChange([...props.extractors, createExtractorRule()])}
          />
        </View>
      </View>
    </View>
  );
}
