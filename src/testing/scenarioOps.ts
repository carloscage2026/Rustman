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
import type { GroupStep, RequestStep, RequestStepRef, ScenarioStep } from "./types";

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
  if (step.kind === "group") return [{ slot: "children", steps: step.children }];
  return [];
}

function withSlot(step: ScenarioStep, slot: string, steps: ScenarioStep[]): ScenarioStep {
  if (step.kind === "group" && slot === "children") return { ...step, children: steps };
  return step;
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

/** Moves a step into the group just above it, as its last child. */
export function indentStep(steps: ScenarioStep[], id: string): ScenarioStep[] {
  const loc = findStep(steps, id);
  if (!loc || loc.index === 0) return steps;
  const siblings =
    loc.parentId === null
      ? steps
      : (childSlots(loc.ancestors[loc.ancestors.length - 1]).find((s) => s.slot === loc.slot)
          ?.steps ?? []);
  const previous = siblings[loc.index - 1];
  if (!previous || previous.kind !== "group") return steps;
  return moveStep(steps, id, { parentId: previous.id, slot: "children", index: previous.children.length });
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

/** A deep copy with new ids (for duplicate and paste). */
export function cloneStepWithNewIds(step: ScenarioStep): ScenarioStep {
  if (step.kind === "group") {
    return {
      ...step,
      id: createId("step"),
      children: step.children.map(cloneStepWithNewIds),
    };
  }
  return {
    ...step,
    id: createId("step"),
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
  if (copy.kind === "group" || copy.name) {
    copy.name = `${copy.name ?? ""} copy`.trim();
  }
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

/** Replaces a group with its children. */
export function unwrapGroup(steps: ScenarioStep[], id: string): ScenarioStep[] {
  const loc = findStep(steps, id);
  if (!loc || loc.step.kind !== "group") return steps;
  const children = loc.step.children;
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

/** Problems that keep a scenario from running as written. */
export function validateSteps(steps: ScenarioStep[], collections: Collection[]): string[] {
  const problems: string[] = [];
  const walk = (list: ScenarioStep[]) => {
    for (const step of list) {
      if (step.kind === "request") {
        if (step.mode === "copy" && !step.draft) {
          problems.push(`Step "${step.name || step.id}" has no request.`);
        } else if (step.mode === "ref" && resolveStepRequest(step, collections).missing) {
          problems.push(`Step "${step.name || step.id}" refers to a request that was deleted.`);
        }
      }
      for (const child of childSlots(step)) walk(child.steps);
    }
  };
  walk(steps);
  return problems;
}
