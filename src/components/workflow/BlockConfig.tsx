/**
 * Settings of workflow blocks: if conditions, loops, parallel branches,
 * delays, scripts, variable assignments and sub-scenarios.
 *
 * Rows are a fixed set of slots shown or hidden with `hidden` (no list
 * that turns visible later, no deleted views): on macOS 13 NSH aborts when
 * it needs a display frame for either.
 */

import { Text, View } from "nsh";
import { Input } from "nsh/base";
import { ASSERTION_OPERATORS, operatorTakesExpected } from "../../engine/checks";
import { createConditionRule, createConditionSpec, useTesting } from "../../testing";
import type {
  ConditionSpec,
  DelayStep,
  IfStep,
  LoopStep,
  ParallelStep,
  ScenarioStep,
  ScriptStep,
  SetVariableStep,
  SubScenarioStep,
} from "../../testing";
import { MAX_LOOP_ITERATIONS } from "../../testing";
import type { AssertionOperator, VariableWriteScope } from "../../types/models";
import { createId } from "../../types/models";
import { AppButton, DropdownMenu } from "../ui";

const RULE_SLOTS = [0, 1, 2, 3, 4, 5, 6, 7] as const;
const ASSIGNMENT_SLOTS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
const MAX_BRANCHES = 8;

const OPERATOR_OPTIONS = ASSERTION_OPERATORS.filter((o) => o.value !== "matchesSchema").map((o) => ({
  value: o.value,
  label: o.label,
}));

const SCOPE_OPTIONS: { value: VariableWriteScope; label: string }[] = [
  { value: "local", label: "Run (pm.variables)" },
  { value: "environment", label: "Environment" },
  { value: "collection", label: "Collection" },
  { value: "global", label: "Global" },
];

const INPUT = "rounded border border-input bg-card px-2 py-1 text-xs text-foreground";
const MONO = "rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground";

function Label(props: { text: string }) {
  return <Text class="w-[96px] text-[11px] font-medium text-muted-foreground">{props.text}</Text>;
}

function parseCount(text: string, min: number, max: number): number | null {
  const n = Number.parseInt(text.trim(), 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : null;
}

export function ConditionEditor(props: {
  condition: ConditionSpec | null | undefined;
  onChange: (next: ConditionSpec) => void;
  testIDPrefix: string;
}) {
  const p = () => props.testIDPrefix;
  const spec = () => props.condition ?? createConditionSpec();
  const rules = () => spec().rules;

  function setRule(index: number, patch: Partial<ConditionSpec["rules"][number]>): void {
    props.onChange({ ...spec(), rules: rules().map((r, i) => (i === index ? { ...r, ...patch } : r)) });
  }

  return (
    <View testID={`${p()}-condition`} class="flex-col gap-1.5">
      <View class="flex-row items-center gap-1">
        <AppButton
          testID={`${p()}-mode-rules`}
          label="Compare values"
          size="xs"
          variant={spec().mode === "rules" ? "primary" : "ghost"}
          onPress={() => props.onChange({ ...spec(), mode: "rules" })}
        />
        <AppButton
          testID={`${p()}-mode-expression`}
          label="JS expression"
          size="xs"
          variant={spec().mode === "expression" ? "primary" : "ghost"}
          onPress={() => props.onChange({ ...spec(), mode: "expression" })}
        />
        <View class={spec().mode === "rules" && rules().length > 1 ? "flex-row items-center gap-1 pl-2" : "hidden"}>
          <Text class="text-[11px] text-muted-foreground">Match</Text>
          <DropdownMenu
            options={[
              { value: "and", label: "all" },
              { value: "or", label: "any" },
            ]}
            value={spec().combine}
            onChange={(v) => props.onChange({ ...spec(), combine: v as "and" | "or" })}
            triggerTestID={`${p()}-combine`}
            optionTestIDPrefix={`${p()}-combine-opt`}
          />
        </View>
      </View>

      <View class={spec().mode === "rules" ? "flex-col gap-1" : "hidden"}>
        {RULE_SLOTS.map((slot) => (
          <View class={rules()[slot] ? "flex-row items-center gap-1" : "hidden"}>
            <Input
              testID={`${p()}-left-${slot}`}
              value={rules()[slot]?.left ?? ""}
              placeholder="{{variable}}"
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) => setRule(slot, { left: value })}
              class={`flex-1 ${MONO}`}
            />
            <DropdownMenu
              options={OPERATOR_OPTIONS}
              value={rules()[slot]?.op ?? "eq"}
              onChange={(v) => setRule(slot, { op: v as AssertionOperator })}
              triggerTestID={`${p()}-op-${slot}`}
              optionTestIDPrefix={`${p()}-op-${slot}-opt`}
            />
            <Input
              testID={`${p()}-right-${slot}`}
              value={rules()[slot]?.right ?? ""}
              placeholder="value"
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) => setRule(slot, { right: value })}
              class={operatorTakesExpected(rules()[slot]?.op ?? "eq") ? `flex-1 ${MONO}` : "hidden"}
            />
            <AppButton
              testID={`${p()}-del-${slot}`}
              label="×"
              size="xs"
              variant="ghost"
              onPress={() => props.onChange({ ...spec(), rules: rules().filter((_, i) => i !== slot) })}
            />
          </View>
        ))}
        <View class="flex-row">
          <AppButton
            testID={`${p()}-add`}
            label="+ Comparison"
            size="xs"
            variant="secondary"
            disabled={rules().length >= RULE_SLOTS.length}
            onPress={() => props.onChange({ ...spec(), rules: [...rules(), createConditionRule()] })}
          />
        </View>
      </View>

      <View class={spec().mode === "expression" ? "flex-col gap-1" : "hidden"}>
        <Input
          testID={`${p()}-expression`}
          value={spec().expression ?? ""}
          placeholder={'pm.variables.get("role") === "admin"'}
          autoCapitalize="none"
          autoCorrect={false}
          onChange={({ value }) => props.onChange({ ...spec(), expression: value })}
          class={MONO}
        />
        <Text class="text-[10px] text-muted-foreground">
          Runs in the script sandbox with pm, the run's variables and the last response.
        </Text>
      </View>
    </View>
  );
}

export function BlockConfig(props: {
  step: ScenarioStep | null;
  scenarioId: string | null;
  onChange: (updater: (step: ScenarioStep) => ScenarioStep, coalesceKey?: string) => void;
}) {
  const testing = useTesting();
  const kind = () => props.step?.kind ?? null;
  const as = <K extends ScenarioStep["kind"]>(k: K) =>
    (props.step && props.step.kind === k ? props.step : null) as Extract<ScenarioStep, { kind: K }> | null;
  const update = <K extends ScenarioStep["kind"]>(
    k: K,
    fn: (step: Extract<ScenarioStep, { kind: K }>) => Extract<ScenarioStep, { kind: K }>,
    coalesceKey?: string,
  ) => props.onChange((s) => (s.kind === k ? fn(s as Extract<ScenarioStep, { kind: K }>) : s), coalesceKey);

  const ifStep = () => as("if") as IfStep | null;
  const loop = () => as("loop") as LoopStep | null;
  const parallel = () => as("parallel") as ParallelStep | null;
  const delay = () => as("delay") as DelayStep | null;
  const script = () => as("script") as ScriptStep | null;
  const setVar = () => as("setVariable") as SetVariableStep | null;
  const sub = () => as("subScenario") as SubScenarioStep | null;

  const isBlock = () => kind() !== null && kind() !== "request" && kind() !== "group";

  const scenarioOptions = () =>
    testing
      .scenarios()
      .filter((s) => s.id !== props.scenarioId)
      .map((s) => ({ value: s.id, label: s.name }));

  return (
    <View testID="block-config" class={isBlock() ? "flex-col gap-2.5" : "hidden"}>
      <View class="flex-row items-center gap-2">
        <Label text="Name" />
        <Input
          testID="block-name"
          autoCorrect={false}
          value={(props.step && "name" in props.step ? props.step.name : "") ?? ""}
          placeholder="Shown on the canvas and in reports"
          onChange={({ value }) =>
            props.onChange(
              (s) => (s.kind === "request" || s.kind === "group" ? s : ({ ...s, name: value || undefined } as ScenarioStep)),
              "block-name",
            )
          }
          class={`flex-1 ${INPUT}`}
        />
      </View>

      {/* If */}
      <View class={ifStep() ? "flex-col gap-1.5" : "hidden"}>
        <Text class="text-[11px] font-semibold uppercase text-muted-foreground">Run "Yes" when</Text>
        <ConditionEditor
          testIDPrefix="if"
          condition={ifStep()?.condition}
          onChange={(condition) => update("if", (s) => ({ ...s, condition }), "if-condition")}
        />
      </View>

      {/* Loop */}
      <View class={loop() ? "flex-col gap-2" : "hidden"}>
        <View class="flex-row items-center gap-2">
          <Label text="Repeat" />
          <DropdownMenu
            options={[
              { value: "count", label: "A number of times" },
              { value: "forEach", label: "For each item" },
              { value: "while", label: "While a condition holds" },
            ]}
            value={loop()?.mode ?? "count"}
            onChange={(v) =>
              update("loop", (s) => ({
                ...s,
                mode: v as LoopStep["mode"],
                ...(v === "forEach" && !s.source ? { source: { kind: "variable" as const, value: "" } } : {}),
                ...(v === "while" && !s.condition ? { condition: createConditionSpec() } : {}),
              }))
            }
            triggerTestID="loop-mode"
            optionTestIDPrefix="loop-mode-opt"
            triggerClass="min-w-[200px]"
          />
        </View>
        <View class={loop()?.mode === "count" ? "flex-row items-center gap-2" : "hidden"}>
          <Label text="Times" />
          <Input
            testID="loop-count"
            value={loop()?.count ?? ""}
            placeholder="3 or {{times}}"
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => update("loop", (s) => ({ ...s, count: value }), "loop-count")}
            class={`w-[140px] ${MONO}`}
          />
        </View>
        <View class={loop()?.mode === "forEach" ? "flex-col gap-2" : "hidden"}>
          <View class="flex-row items-center gap-2">
            <Label text="Items" />
            <DropdownMenu
              options={[
                { value: "variable", label: "A variable's JSON array" },
                { value: "jsonpath", label: "JSONPath of the last response" },
                { value: "data", label: "The data file's rows" },
              ]}
              value={loop()?.source?.kind ?? "variable"}
              onChange={(v) =>
                update("loop", (s) => ({ ...s, source: { kind: v as "variable" | "jsonpath" | "data", value: s.source?.value ?? "" } }))
              }
              triggerTestID="loop-source"
              optionTestIDPrefix="loop-source-opt"
              triggerClass="min-w-[220px]"
            />
          </View>
          <View class={loop()?.source?.kind === "data" ? "hidden" : "flex-row items-center gap-2"}>
            <Label text={loop()?.source?.kind === "jsonpath" ? "JSONPath" : "Variable"} />
            <Input
              testID="loop-source-value"
              value={loop()?.source?.value ?? ""}
              placeholder={loop()?.source?.kind === "jsonpath" ? "$.items" : "ids"}
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) =>
                update("loop", (s) => ({ ...s, source: { kind: s.source?.kind ?? "variable", value } }), "loop-source")
              }
              class={`flex-1 ${MONO}`}
            />
          </View>
          <View class="flex-row items-center gap-2">
            <Label text="Each item as" />
            <Input
              testID="loop-item-variable"
              value={loop()?.itemVariable ?? "item"}
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) => update("loop", (s) => ({ ...s, itemVariable: value }), "loop-item")}
              class={`w-[140px] ${MONO}`}
            />
            <Text class="flex-1 text-[10px] text-muted-foreground">
              {`{{${loop()?.itemVariable || "item"}}}, and {{${loop()?.itemVariable || "item"}.field}} for objects`}
            </Text>
          </View>
        </View>
        <View class={loop()?.mode === "while" ? "flex-col gap-1" : "hidden"}>
          <Text class="text-[11px] font-semibold uppercase text-muted-foreground">Repeat while</Text>
          <ConditionEditor
            testIDPrefix="loop-while"
            condition={loop()?.condition}
            onChange={(condition) => update("loop", (s) => ({ ...s, condition }), "loop-while")}
          />
        </View>
        <View class="flex-row items-center gap-2">
          <Label text="At most" />
          <Input
            testID="loop-max"
            value={String(loop()?.maxIterations ?? 100)}
            keyboardType="number-pad"
            onChange={({ value }) => {
              const n = parseCount(value, 1, MAX_LOOP_ITERATIONS);
              if (n !== null) update("loop", (s) => ({ ...s, maxIterations: n }), "loop-max");
            }}
            class={`w-[90px] ${MONO}`}
          />
          <Text class="text-[11px] text-muted-foreground">passes · {"{{$loop.index}}"} counts from 0</Text>
        </View>
        <View class="flex-col gap-1">
          <View class="flex-row items-center gap-2">
            <Text class="text-[11px] font-semibold uppercase text-muted-foreground">Leave the loop when</Text>
            <AppButton
              testID="loop-break-toggle"
              label={loop()?.breakCondition ? "Remove" : "+ Add"}
              size="xs"
              variant="ghost"
              onPress={() =>
                update("loop", (s) => ({ ...s, breakCondition: s.breakCondition ? null : createConditionSpec() }))
              }
            />
          </View>
          <View class={loop()?.breakCondition ? "flex-col" : "hidden"}>
            <ConditionEditor
              testIDPrefix="loop-break"
              condition={loop()?.breakCondition ?? null}
              onChange={(breakCondition) => update("loop", (s) => ({ ...s, breakCondition }), "loop-break")}
            />
          </View>
        </View>
      </View>

      {/* Parallel */}
      <View class={parallel() ? "flex-col gap-2" : "hidden"}>
        <View class="flex-row items-center gap-2">
          <Label text="Branches" />
          <Text testID="parallel-branch-count" class="text-xs text-foreground">{String(parallel()?.branches.length ?? 0)}</Text>
          <AppButton
            testID="parallel-add-branch"
            label="+ Branch"
            size="xs"
            variant="secondary"
            disabled={(parallel()?.branches.length ?? 0) >= MAX_BRANCHES}
            onPress={() => update("parallel", (s) => ({ ...s, branches: [...s.branches, []] }))}
          />
          <AppButton
            testID="parallel-remove-branch"
            label="Remove last empty"
            size="xs"
            variant="ghost"
            disabled={(() => {
              const b = parallel()?.branches ?? [];
              return b.length <= 1 || b[b.length - 1].length > 0;
            })()}
            onPress={() => update("parallel", (s) => ({ ...s, branches: s.branches.slice(0, -1) }))}
          />
        </View>
        <View class="flex-row items-center gap-2">
          <Label text="At once" />
          <Input
            testID="parallel-concurrency"
            value={String(parallel()?.maxConcurrency ?? 4)}
            keyboardType="number-pad"
            onChange={({ value }) => {
              const n = parseCount(value, 1, 16);
              if (n !== null) update("parallel", (s) => ({ ...s, maxConcurrency: n }), "parallel-concurrency");
            }}
            class={`w-[90px] ${MONO}`}
          />
          <Text class="flex-1 text-[10px] text-muted-foreground">
            Branches share environment and global variables; their pm.variables join in branch order.
          </Text>
        </View>
      </View>

      {/* Delay */}
      <View class={delay() ? "flex-row items-center gap-2" : "hidden"}>
        <Label text="Wait (ms)" />
        <Input
          testID="delay-ms"
          value={delay()?.ms ?? ""}
          placeholder="1000 or {{wait}}"
          autoCapitalize="none"
          autoCorrect={false}
          onChange={({ value }) => update("delay", (s) => ({ ...s, ms: value }), "delay-ms")}
          class={`w-[160px] ${MONO}`}
        />
      </View>

      {/* Script */}
      <View class={script() ? "flex-col gap-1" : "hidden"}>
        <Text class="text-[10px] text-muted-foreground">
          pm.variables, pm.environment, pm.test and pm.sendRequest work; pm.response is the last response.
        </Text>
        <Input
          testID="script-code"
          value={script()?.code ?? ""}
          multiline
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={'pm.test("token is set", () => pm.expect(pm.variables.get("token")).to.be.a("string"));'}
          onChange={({ value }) => update("script", (s) => ({ ...s, code: value }), "script-code")}
          class={`h-[220px] ${MONO}`}
        />
      </View>

      {/* Set variables */}
      <View class={setVar() ? "flex-col gap-1" : "hidden"}>
        {ASSIGNMENT_SLOTS.map((slot) => (
          <View class={setVar()?.assignments[slot] ? "flex-row items-center gap-1" : "hidden"}>
            <Input
              testID={`set-key-${slot}`}
              value={setVar()?.assignments[slot]?.key ?? ""}
              placeholder="name"
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) =>
                update("setVariable", (s) => ({
                  ...s,
                  assignments: s.assignments.map((a, i) => (i === slot ? { ...a, key: value } : a)),
                }), `set-key-${slot}`)
              }
              class={`w-[120px] ${MONO}`}
            />
            <Input
              testID={`set-value-${slot}`}
              value={setVar()?.assignments[slot]?.value ?? ""}
              placeholder="value or {{template}}"
              autoCapitalize="none"
              autoCorrect={false}
              onChange={({ value }) =>
                update("setVariable", (s) => ({
                  ...s,
                  assignments: s.assignments.map((a, i) => (i === slot ? { ...a, value } : a)),
                }), `set-value-${slot}`)
              }
              class={`flex-1 ${MONO}`}
            />
            <DropdownMenu
              options={SCOPE_OPTIONS}
              value={setVar()?.assignments[slot]?.scope ?? "local"}
              onChange={(v) =>
                update("setVariable", (s) => ({
                  ...s,
                  assignments: s.assignments.map((a, i) => (i === slot ? { ...a, scope: v as VariableWriteScope } : a)),
                }))
              }
              triggerTestID={`set-scope-${slot}`}
              optionTestIDPrefix={`set-scope-${slot}-opt`}
            />
            <AppButton
              testID={`set-del-${slot}`}
              label="×"
              size="xs"
              variant="ghost"
              onPress={() =>
                update("setVariable", (s) => ({ ...s, assignments: s.assignments.filter((_, i) => i !== slot) }))
              }
            />
          </View>
        ))}
        <View class="flex-row">
          <AppButton
            testID="set-add"
            label="+ Variable"
            size="xs"
            variant="secondary"
            disabled={(setVar()?.assignments.length ?? 0) >= ASSIGNMENT_SLOTS.length}
            onPress={() =>
              update("setVariable", (s) => ({
                ...s,
                assignments: [...s.assignments, { id: createId("assign"), key: "", value: "", scope: "local" }],
              }))
            }
          />
        </View>
      </View>

      {/* Sub-scenario */}
      <View class={sub() ? "flex-col gap-1" : "hidden"}>
        <View class="flex-row items-center gap-2">
          <Label text="Scenario" />
          <DropdownMenu
            options={scenarioOptions()}
            value={sub()?.scenarioId ?? ""}
            placeholder="Choose a scenario"
            onChange={(v) => update("subScenario", (s) => ({ ...s, scenarioId: v }))}
            triggerTestID="sub-scenario"
            optionTestIDPrefix="sub-scenario-opt"
            triggerClass="min-w-[220px]"
          />
        </View>
        <Text class="text-[10px] text-muted-foreground">
          Runs that scenario's steps here with this run's variables and cookies (its own run settings are not used).
        </Text>
      </View>
    </View>
  );
}
