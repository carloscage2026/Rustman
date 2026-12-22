/**
 * Immutable edits of a scenario's step tree. Every edit returns a new array
 * and leaves the input untouched, so editors can keep earlier trees (undo).
 *
 * A position is a container (the root, or a slot of a block step: a group's
 * `children`) and an index in it.
 */

import { cloneRequestDraft, createId, createKeyValueRow } from "../types/models";
import type { Collection } from "../types/models";
import { findRequestLocationInCollection } from "../engine/collectionTree";
import type {
  ConditionRule,
  ConditionSpec,
  DelayStep,
  GroupStep,
  IfStep,
  LoopStep,
  ParallelStep,
  RequestStep,
  RequestStepRef,
  Scenario,
  ScenarioStep,
  ScriptStep,
  SetVariableStep,
  SubScenarioStep,
} from "./types";
import { DEFAULT_LOOP_MAX_ITERATIONS, MAX_SUB_SCENARIO_DEPTH } from "./types";

export interface StepPosition {
  /** The block step holding the steps, or `null` for the root. */
  parentId: string | null;
  /** The block's slot (`children` for groups). */
  slot?: string;
  index: number;
}

export interface StepLocation {
  step: ScenarioStep;
  parentId: string | null;
  slot: string;
  index: number;
  /** Ancestor blocks, outermost first. */
  ancestors: ScenarioStep[];
}

export interface FlatStepRow {
  step: ScenarioStep;
  depth: number;
  parentId: string | null;
  slot: string;
  index: number;
  /** Whether a disabled ancestor turns the step off too. */
  inheritedDisabled: boolean;
}

const ROOT_SLOT = "root";

/** The step lists inside a block step, by slot name. */
export function childSlots(step: ScenarioStep): { slot: string; steps: ScenarioStep[] }[] {
  switch (step.kind) {
    case "group":
      return [{ slot: "children", steps: step.children }];
    case "if":
      return [
        { slot: "then", steps: step.then },
        { slot: "else", steps: step.else },
      ];
    case "loop":
      return [{ slot: "body", steps: step.body }];
    case "parallel":
      return step.branches.map((steps, i) => ({ slot: `branch:${i}`, steps }));
    default:
      return [];
  }
}

/** The slot new children go to when a block itself is the target. */
export function defaultSlot(step: ScenarioStep): string | null {
  switch (step.kind) {
    case "group":
      return "children";
    case "if":
      return "then";
    case "loop":
      return "body";
    case "parallel":
      return step.branches.length > 0 ? "branch:0" : null;
    default:
      return null;
  }
}

/** A slot's label in editors ("Then", "Else", "Branch 2"). */
export function slotLabel(slot: string): string {
  if (slot === "then") return "Then";
  if (slot === "else") return "Else";
  if (slot === "body") return "Loop body";
  if (slot.startsWith("branch:")) return `Branch ${Number(slot.slice(7)) + 1}`;
  return "Steps";
}

function withSlot(step: ScenarioStep, slot: string, steps: ScenarioStep[]): ScenarioStep {
  switch (step.kind) {
    case "group":
      return slot === "children" ? { ...step, children: steps } : step;
    case "if":
      if (slot === "then") return { ...step, then: steps };
      if (slot === "else") return { ...step, else: steps };
      return step;
    case "loop":
      return slot === "body" ? { ...step, body: steps } : step;
    case "parallel": {
      if (!slot.startsWith("branch:")) return step;
      const i = Number(slot.slice(7));
      if (!Number.isInteger(i) || i < 0 || i >= step.branches.length) return step;
      return { ...step, branches: step.branches.map((b, j) => (j === i ? steps : b)) };
    }
    default:
      return step;
  }
}

export function isBlockStep(step: ScenarioStep): boolean {
  return childSlots(step).length > 0;
}

export function findStep(
  steps: ScenarioStep[],
  id: string,
  parentId: string | null = null,
  slot = ROOT_SLOT,
  ancestors: ScenarioStep[] = [],
): StepLocation | null {
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (step.id === id) return { step, parentId, slot, index, ancestors };
    for (const child of childSlots(step)) {
      const found = findStep(child.steps, id, step.id, child.slot, [...ancestors, step]);
      if (found) return found;
    }
  }
  return null;
}

/** Replaces the steps of one container. */
function updateContainer(
  steps: ScenarioStep[],
  parentId: string | null,
  slot: string,
  fn: (list: ScenarioStep[]) => ScenarioStep[],
): ScenarioStep[] {
  if (parentId === null) return fn(steps);
  let changed = false;
  const next = steps.map((step) => {
    if (changed) return step;
    if (step.id === parentId) {
      const current = childSlots(step).find((s) => s.slot === slot);
      if (!current) return step;
      changed = true;
      return withSlot(step, slot, fn(current.steps));
    }
    let updated = step;
    for (const child of childSlots(step)) {
      const nextChild = updateContainer(child.steps, parentId, slot, fn);
      if (nextChild !== child.steps) {
        updated = withSlot(updated, child.slot, nextChild);
        changed = true;
      }
    }
    return updated;
  });
  return changed ? next : steps;
}

export function updateStep(
  steps: ScenarioStep[],
  id: string,
  fn: (step: ScenarioStep) => ScenarioStep,
): ScenarioStep[] {
  const loc = findStep(steps, id);
  if (!loc) return steps;
  return updateContainer(steps, loc.parentId, loc.slot, (list) =>
    list.map((s, i) => (i === loc.index ? fn(s) : s)),
  );
}

export function insertStep(
  steps: ScenarioStep[],
  step: ScenarioStep,
  position: StepPosition,
): ScenarioStep[] {
  const slot = position.parentId === null ? ROOT_SLOT : (position.slot ?? "children");
  return updateContainer(steps, position.parentId, slot, (list) => {
    const index = Math.max(0, Math.min(position.index, list.length));
    return [...list.slice(0, index), step, ...list.slice(index)];
  });
}

export function removeStep(steps: ScenarioStep[], id: string): ScenarioStep[] {
  const loc = findStep(steps, id);
  if (!loc) return steps;
  return updateContainer(steps, loc.parentId, loc.slot, (list) =>
    list.filter((_, i) => i !== loc.index),
  );
}

function containsStep(step: ScenarioStep, id: string): boolean {
  if (step.id === id) return true;
  return childSlots(step).some((slot) => slot.steps.some((s) => containsStep(s, id)));
}

/**
 * Moves a step to `position` (an index in the target container as it is
 * before the move). Moving a block into itself or its descendants is refused
 * (the tree is returned unchanged).
 */
export function moveStep(
  steps: ScenarioStep[],
  id: string,
  position: StepPosition,
): ScenarioStep[] {
  const loc = findStep(steps, id);
  if (!loc) return steps;
  if (position.parentId !== null && containsStep(loc.step, position.parentId)) return steps;
  const targetSlot = position.parentId === null ? ROOT_SLOT : (position.slot ?? "children");
  let index = position.index;
  if (loc.parentId === position.parentId && loc.slot === targetSlot && loc.index < index) {
    index -= 1;
  }
  const without = removeStep(steps, id);
  return insertStep(without, loc.step, { parentId: position.parentId, slot: targetSlot, index });
}

/** Moves a step one place up (`-1`) or down (`1`) among its siblings. */
export function moveStepBy(steps: ScenarioStep[], id: string, delta: -1 | 1): ScenarioStep[] {
  const loc = findStep(steps, id);
  if (!loc) return steps;
  return updateContainer(steps, loc.parentId, loc.slot, (list) => {
    const target = loc.index + delta;
    if (target < 0 || target >= list.length) return list;
    const next = [...list];
    [next[loc.index], next[target]] = [next[target], next[loc.index]];
    return next;
  });
}

/** Moves a step into the block just above it, at the end of its default slot. */
export function indentStep(steps: ScenarioStep[], id: string): ScenarioStep[] {
  const loc = findStep(steps, id);
  if (!loc || loc.index === 0) return steps;
  const siblings =
    loc.parentId === null
      ? steps
      : (childSlots(loc.ancestors[loc.ancestors.length - 1]).find((s) => s.slot === loc.slot)
          ?.steps ?? []);
  const previous = siblings[loc.index - 1];
  const slot = previous ? defaultSlot(previous) : null;
  if (!previous || !slot) return steps;
  const target = childSlots(previous).find((s) => s.slot === slot);
  return moveStep(steps, id, { parentId: previous.id, slot, index: target?.steps.length ?? 0 });
}

/** Moves a step out of its block, just after it. */
export function outdentStep(steps: ScenarioStep[], id: string): ScenarioStep[] {
  const loc = findStep(steps, id);
  if (!loc || loc.parentId === null) return steps;
  const parentLoc = findStep(steps, loc.parentId);
  if (!parentLoc) return steps;
  return moveStep(steps, id, {
    parentId: parentLoc.parentId,
    slot: parentLoc.slot,
    index: parentLoc.index + 1,
  });
}

function cloneCondition(spec: ConditionSpec): ConditionSpec {
  return { ...spec, rules: spec.rules.map((r) => ({ ...r, id: createId("cond") })) };
}

/** A deep copy with new ids (for duplicate and paste). */
export function cloneStepWithNewIds(step: ScenarioStep): ScenarioStep {
  const id = createId("step");
  switch (step.kind) {
    case "group":
      return { ...step, id, children: step.children.map(cloneStepWithNewIds) };
    case "if":
      return {
        ...step,
        id,
        condition: cloneCondition(step.condition),
        then: step.then.map(cloneStepWithNewIds),
        else: step.else.map(cloneStepWithNewIds),
      };
    case "loop":
      return {
        ...step,
        id,
        ...(step.source ? { source: { ...step.source } } : {}),
        ...(step.condition ? { condition: cloneCondition(step.condition) } : {}),
        ...(step.breakCondition ? { breakCondition: cloneCondition(step.breakCondition) } : {}),
        body: step.body.map(cloneStepWithNewIds),
      };
    case "parallel":
      return { ...step, id, branches: step.branches.map((b) => b.map(cloneStepWithNewIds)) };
    case "setVariable":
      return { ...step, id, assignments: step.assignments.map((a) => ({ ...a, id: createId("assign") })) };
    case "delay":
    case "script":
    case "subScenario":
      return { ...step, id };
    case "request":
      break;
  }
  return {
    ...step,
    id,
    ...(step.ref ? { ref: { ...step.ref } } : {}),
    ...(step.draft ? { draft: cloneRequestDraft(step.draft) } : {}),
    ...(step.caseVariables
      ? { caseVariables: step.caseVariables.map((r) => ({ ...r, id: createId("kv") })) }
      : {}),
    ...(step.assertions
      ? { assertions: step.assertions.map((r) => ({ ...r, id: createId("assert") })) }
      : {}),
    ...(step.extractors
      ? { extractors: step.extractors.map((r) => ({ ...r, id: createId("extract") })) }
      : {}),
    ...(step.retry ? { retry: { ...step.retry } } : {}),
  };
}

export function duplicateStep(steps: ScenarioStep[], id: string): { steps: ScenarioStep[]; newId: string | null } {
  const loc = findStep(steps, id);
  if (!loc) return { steps, newId: null };
  const copy = cloneStepWithNewIds(loc.step);
  if (copy.name) copy.name = `${copy.name} copy`;
  return {
    steps: insertStep(steps, copy, { parentId: loc.parentId, slot: loc.slot, index: loc.index + 1 }),
    newId: copy.id,
  };
}

export function setStepEnabled(steps: ScenarioStep[], id: string, enabled: boolean): ScenarioStep[] {
  return updateStep(steps, id, (s) => ({ ...s, enabled }));
}

/** Puts a step inside a new group at its place. */
export function wrapInGroup(
  steps: ScenarioStep[],
  id: string,
  name = "Group",
): { steps: ScenarioStep[]; groupId: string | null } {
  const loc = findStep(steps, id);
  if (!loc) return { steps, groupId: null };
  const group: GroupStep = {
    kind: "group",
    id: createId("step"),
    enabled: true,
    name,
    children: [loc.step],
  };
  return {
    steps: updateContainer(steps, loc.parentId, loc.slot, (list) =>
      list.map((s, i) => (i === loc.index ? group : s)),
    ),
    groupId: group.id,
  };
}

/** Puts a step inside a new block of `kind` (its default slot) at its place. */
export function wrapInBlock(
  steps: ScenarioStep[],
  id: string,
  kind: "group" | "if" | "loop" | "parallel",
): { steps: ScenarioStep[]; blockId: string | null } {
  const loc = findStep(steps, id);
  if (!loc) return { steps, blockId: null };
  let block: ScenarioStep;
  if (kind === "group") block = createGroupStep("Group", [loc.step]);
  else if (kind === "if") block = { ...createIfStep(), then: [loc.step] };
  else if (kind === "loop") block = { ...createLoopStep(), body: [loc.step] };
  else block = { ...createParallelStep(), branches: [[loc.step], []] };
  return {
    steps: updateContainer(steps, loc.parentId, loc.slot, (list) =>
      list.map((s, i) => (i === loc.index ? block : s)),
    ),
    blockId: block.id,
  };
}

/** Replaces a block with the steps of all its slots, in slot order. */
export function unwrapGroup(steps: ScenarioStep[], id: string): ScenarioStep[] {
  const loc = findStep(steps, id);
  if (!loc || !isBlockStep(loc.step)) return steps;
  const children = childSlots(loc.step).flatMap((slot) => slot.steps);
  return updateContainer(steps, loc.parentId, loc.slot, (list) => [
    ...list.slice(0, loc.index),
    ...children,
    ...list.slice(loc.index + 1),
  ]);
}

/** Rows for a list view: depth first, children of collapsed blocks left out. */
export function flattenSteps(
  steps: ScenarioStep[],
  collapsed: ReadonlySet<string> = new Set(),
): FlatStepRow[] {
  const rows: FlatStepRow[] = [];
  const walk = (
    list: ScenarioStep[],
    depth: number,
    parentId: string | null,
    slot: string,
    inheritedDisabled: boolean,
  ) => {
    list.forEach((step, index) => {
      rows.push({ step, depth, parentId, slot, index, inheritedDisabled });
      if (collapsed.has(step.id)) return;
      for (const child of childSlots(step)) {
        walk(child.steps, depth + 1, step.id, child.slot, inheritedDisabled || !step.enabled);
      }
    });
  };
  walk(steps, 0, null, ROOT_SLOT, false);
  return rows;
}

export function countRequestSteps(steps: ScenarioStep[]): number {
  let n = 0;
  for (const step of steps) {
    if (step.kind === "request") n += 1;
    for (const child of childSlots(step)) n += countRequestSteps(child.steps);
  }
  return n;
}

export function createRequestStep(
  ref: RequestStepRef,
  overrides?: Partial<RequestStep>,
): RequestStep {
  return {
    kind: "request",
    id: createId("step"),
    enabled: true,
    mode: "ref",
    ref: { ...ref },
    ...overrides,
  };
}

export function createGroupStep(name = "Group", children: ScenarioStep[] = []): GroupStep {
  return { kind: "group", id: createId("step"), enabled: true, name, children };
}

export function createConditionRule(overrides?: Partial<ConditionRule>): ConditionRule {
  return { id: createId("cond"), left: "", op: "eq", right: "", ...overrides };
}

export function createConditionSpec(overrides?: Partial<ConditionSpec>): ConditionSpec {
  return { mode: "rules", combine: "and", rules: [createConditionRule()], ...overrides };
}

export function createIfStep(): IfStep {
  return {
    kind: "if",
    id: createId("step"),
    enabled: true,
    condition: createConditionSpec(),
    then: [],
    else: [],
  };
}

export function createLoopStep(): LoopStep {
  return {
    kind: "loop",
    id: createId("step"),
    enabled: true,
    mode: "count",
    count: "3",
    itemVariable: "item",
    maxIterations: DEFAULT_LOOP_MAX_ITERATIONS,
    body: [],
  };
}

export function createParallelStep(): ParallelStep {
  return { kind: "parallel", id: createId("step"), enabled: true, branches: [[], []], maxConcurrency: 4 };
}

export function createDelayStep(ms = "1000"): DelayStep {
  return { kind: "delay", id: createId("step"), enabled: true, ms };
}

export function createScriptStep(code = ""): ScriptStep {
  return { kind: "script", id: createId("step"), enabled: true, code };
}

export function createSetVariableStep(): SetVariableStep {
  return {
    kind: "setVariable",
    id: createId("step"),
    enabled: true,
    assignments: [{ id: createId("assign"), key: "", value: "", scope: "local" }],
  };
}

export function createSubScenarioStep(scenarioId = ""): SubScenarioStep {
  return { kind: "subScenario", id: createId("step"), enabled: true, scenarioId };
}

export type NewStepKind = Exclude<ScenarioStep["kind"], "request">;

export const BLOCK_KIND_OPTIONS: { value: NewStepKind; label: string }[] = [
  { value: "group", label: "Group" },
  { value: "if", label: "If / Else" },
  { value: "loop", label: "Loop" },
  { value: "parallel", label: "Parallel" },
  { value: "delay", label: "Delay" },
  { value: "script", label: "Script" },
  { value: "setVariable", label: "Set Variables" },
  { value: "subScenario", label: "Run Scenario" },
];

export function createStepOfKind(kind: NewStepKind): ScenarioStep {
  switch (kind) {
    case "group":
      return createGroupStep();
    case "if":
      return createIfStep();
    case "loop":
      return createLoopStep();
    case "parallel":
      return createParallelStep();
    case "delay":
      return createDelayStep();
    case "script":
      return createScriptStep();
    case "setVariable":
      return createSetVariableStep();
    case "subScenario":
      return createSubScenarioStep();
  }
}

/** A condition as one line ("{{status}} eq 200 and …", or the expression). */
export function describeCondition(spec: ConditionSpec | null | undefined): string {
  if (!spec) return "";
  if (spec.mode === "expression") return spec.expression?.trim() || "(no expression)";
  const parts = spec.rules.map((r) => `${r.left || "?"} ${r.op}${r.right ? ` ${r.right}` : ""}`);
  return parts.length > 0 ? parts.join(` ${spec.combine} `) : "(no condition)";
}

/** What a step shows in editors and reports. */
export function stepLabel(
  step: ScenarioStep,
  collections: Collection[],
  scenarios: readonly Pick<Scenario, "id" | "name">[] = [],
): string {
  switch (step.kind) {
    case "request":
      return resolveStepRequest(step, collections).name;
    case "group":
      return step.name || "Group";
    case "if":
      return step.name || `If ${describeCondition(step.condition)}`;
    case "loop": {
      if (step.name) return step.name;
      if (step.mode === "count") return `Repeat ${step.count || "?"}×`;
      if (step.mode === "while") return `While ${describeCondition(step.condition)}`;
      const source = step.source;
      return `For each ${source?.kind === "data" ? "data row" : source?.value || "?"}`;
    }
    case "parallel":
      return step.name || `Parallel · ${step.branches.length} branches`;
    case "delay":
      return step.name || `Wait ${step.ms || "0"} ms`;
    case "script":
      return step.name || "Script";
    case "setVariable": {
      if (step.name) return step.name;
      const keys = step.assignments.map((a) => a.key.trim()).filter(Boolean);
      return keys.length > 0 ? `Set ${keys.join(", ")}` : "Set variables";
    }
    case "subScenario": {
      if (step.name) return step.name;
      const target = scenarios.find((s) => s.id === step.scenarioId);
      return target ? `Run "${target.name}"` : "Run scenario";
    }
  }
}

/**
 * The scenarios `scenarioId` runs through sub-scenario steps, nearest
 * first. Returns the chain that leads back to it when there is a cycle,
 * else `null`.
 */
export function findScenarioCycle(
  scenarioId: string,
  scenarios: readonly Pick<Scenario, "id" | "steps">[],
): string[] | null {
  const byId = new Map(scenarios.map((s) => [s.id, s]));
  const subTargets = (steps: ScenarioStep[], out: string[]) => {
    for (const step of steps) {
      if (step.kind === "subScenario" && step.enabled && step.scenarioId) out.push(step.scenarioId);
      for (const slot of childSlots(step)) subTargets(slot.steps, out);
    }
    return out;
  };
  const visit = (id: string, trail: string[]): string[] | null => {
    if (trail.length > MAX_SUB_SCENARIO_DEPTH + 1) return null;
    const scenario = byId.get(id);
    if (!scenario) return null;
    for (const next of subTargets(scenario.steps, [])) {
      if (next === scenarioId) return [...trail, next];
      if (trail.includes(next)) continue;
      const found = visit(next, [...trail, next]);
      if (found) return found;
    }
    return null;
  };
  return visit(scenarioId, [scenarioId]);
}

export function createCaseVariable(key = "", value = "") {
  return createKeyValueRow(key, value, true);
}

/** The request a step sends now: its copy, or the referenced request (null when it was deleted). */
export function resolveStepRequest(
  step: RequestStep,
  collections: Collection[],
): { name: string; method: string; url: string; missing: boolean } {
  if (step.mode === "copy" && step.draft) {
    return {
      name: step.name || step.draft.name || "Untitled Request",
      method: step.draft.method,
      url: step.draft.url,
      missing: false,
    };
  }
  const collection = step.ref ? collections.find((c) => c.id === step.ref!.collectionId) : undefined;
  const loc = collection && step.ref ? findRequestLocationInCollection(collection, step.ref.requestId) : null;
  if (!loc) {
    return { name: step.name || "Missing request", method: "GET", url: "", missing: true };
  }
  return {
    name: step.name || loc.item.name,
    method: loc.item.draft.method,
    url: loc.item.draft.url,
    missing: false,
  };
}

function conditionProblem(spec: ConditionSpec | null | undefined): string | null {
  if (!spec) return "has no condition";
  if (spec.mode === "expression") return spec.expression?.trim() ? null : "has an empty expression";
  if (spec.rules.length === 0) return "has no condition";
  if (spec.rules.some((r) => !r.left.trim())) return "has a condition without a value to check";
  return null;
}

/** Problems that keep a scenario from running as written. */
export function validateSteps(
  steps: ScenarioStep[],
  collections: Collection[],
  context?: { scenarioId?: string; scenarios?: readonly Pick<Scenario, "id" | "name" | "steps">[] },
): string[] {
  const problems: string[] = [];
  const scenarios = context?.scenarios ?? [];
  const walk = (list: ScenarioStep[]) => {
    for (const step of list) {
      if (!step.enabled) continue;
      const label = `"${stepLabel(step, collections, scenarios)}"`;
      if (step.kind === "request") {
        if (step.mode === "copy" && !step.draft) {
          problems.push(`Step ${label} has no request.`);
        } else if (step.mode === "ref" && resolveStepRequest(step, collections).missing) {
          problems.push(`Step ${label} refers to a request that was deleted.`);
        }
      } else if (step.kind === "if") {
        const problem = conditionProblem(step.condition);
        if (problem) problems.push(`${label} ${problem}.`);
      } else if (step.kind === "loop") {
        if (step.mode === "while") {
          const problem = conditionProblem(step.condition);
          if (problem) problems.push(`${label} ${problem}.`);
        } else if (step.mode === "forEach" && step.source?.kind !== "data" && !step.source?.value.trim()) {
          problems.push(`${label} has nothing to loop over.`);
        }
        if (step.breakCondition) {
          const problem = conditionProblem(step.breakCondition);
          if (problem) problems.push(`The exit condition of ${label} ${problem.replace("has ", "is ")}.`);
        }
      } else if (step.kind === "subScenario") {
        if (!step.scenarioId) problems.push(`${label} has no scenario to run.`);
        else if (!scenarios.some((s) => s.id === step.scenarioId)) {
          problems.push(`${label} runs a scenario that was deleted.`);
        }
      } else if (step.kind === "parallel" && step.branches.every((b) => b.length === 0)) {
        problems.push(`${label} has no steps in its branches.`);
      }
      for (const child of childSlots(step)) walk(child.steps);
    }
  };
  walk(steps);
  if (context?.scenarioId && scenarios.length > 0) {
    const current = scenarios.map((s) => (s.id === context.scenarioId ? { ...s, steps } : s));
    const cycle = findScenarioCycle(context.scenarioId, current);
    if (cycle) {
      const names = cycle.map((id) => scenarios.find((s) => s.id === id)?.name ?? id);
      problems.push(`Sub-scenarios run in a circle: ${names.join(" → ")}.`);
    }
  }
  return problems;
}
