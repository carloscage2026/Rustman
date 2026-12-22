/**
 * Lays a scenario's step tree out as a top-down flowchart: steps stacked on
 * a shared axis, if/else and parallel blocks as side-by-side columns between
 * a fork and a join bar, groups and loops as titled frames (a loop with a
 * back arrow), collapsed blocks as one card. Every gap between steps and
 * every empty slot has an insertion point.
 *
 * Pure: the same tree, collapsed set and labels give the same layout. All
 * connectors are horizontal or vertical segments.
 */

import { childSlots } from "../../../testing/scenarioOps";
import type { StepPosition } from "../../../testing/scenarioOps";
import type { ScenarioStep } from "../../../testing/types";

export const NODE_W = 240;
export const NODE_H = 64;
export const GAP_Y = 44;
export const COL_GAP = 40;
export const FRAME_PAD = 16;
export const FRAME_HEADER = 40;
export const LOOP_LANE = 24;
export const EMPTY_SLOT_H = 56;
export const TERMINAL_W = 120;
export const TERMINAL_H = 32;
export const FORK_DROP = 18;
export const BRANCH_DROP = 14;

export type CanvasNodeRole = "card" | "frameHeader" | "terminal";

export interface CanvasNode {
  key: string;
  /** The step, or `start` / `end` for the terminals. */
  stepId: string;
  kind: ScenarioStep["kind"] | "start" | "end";
  role: CanvasNodeRole;
  x: number;
  y: number;
  w: number;
  h: number;
  collapsed: boolean;
}

export interface CanvasFrame {
  key: string;
  stepId: string;
  kind: "group" | "loop";
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A horizontal or vertical connector segment. */
export interface CanvasEdge {
  key: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Draws an arrowhead at the end (loop back arrows). */
  arrow?: boolean;
  /** A fork or join bar of a parallel block. */
  bar?: boolean;
}

export interface CanvasInsertPoint {
  key: string;
  /** Center of the "+". */
  x: number;
  y: number;
  position: StepPosition;
  /** The point is an empty slot's placeholder. */
  empty: boolean;
  /** Adds a branch to a parallel block instead of a step. */
  addBranchOf?: string;
}

export interface CanvasLabel {
  key: string;
  x: number;
  y: number;
  text: string;
}

export interface CanvasLayout {
  width: number;
  height: number;
  nodes: CanvasNode[];
  frames: CanvasFrame[];
  edges: CanvasEdge[];
  inserts: CanvasInsertPoint[];
  labels: CanvasLabel[];
}

interface Size {
  w: number;
  h: number;
}

interface Emit {
  nodes: CanvasNode[];
  frames: CanvasFrame[];
  edges: CanvasEdge[];
  inserts: CanvasInsertPoint[];
  labels: CanvasLabel[];
}

function isCollapsible(step: ScenarioStep): boolean {
  return childSlots(step).length > 0;
}

function edge(out: Emit, key: string, x1: number, y1: number, x2: number, y2: number, extra?: Partial<CanvasEdge>): void {
  if (x1 === x2 && y1 === y2) return;
  out.edges.push({ key, x1, y1, x2, y2, ...extra });
}

export function createCanvasLayout(
  steps: ScenarioStep[],
  collapsed: ReadonlySet<string> = new Set(),
): CanvasLayout {
  const sizes = new Map<string, Size>();

  const measureSequence = (list: ScenarioStep[]): Size => {
    if (list.length === 0) return { w: NODE_W, h: EMPTY_SLOT_H };
    let w = NODE_W;
    let h = GAP_Y;
    for (const step of list) {
      const size = measure(step);
      w = Math.max(w, size.w);
      h += size.h + GAP_Y;
    }
    return { w, h };
  };

  const measure = (step: ScenarioStep): Size => {
    const cached = sizes.get(step.id);
    if (cached) return cached;
    let size: Size = { w: NODE_W, h: NODE_H };
    if (isCollapsible(step) && !collapsed.has(step.id)) {
      if (step.kind === "group" || step.kind === "loop") {
        const inner = measureSequence(step.kind === "group" ? step.children : step.body);
        const lane = step.kind === "loop" ? LOOP_LANE : 0;
        size = { w: inner.w + 2 * FRAME_PAD + lane, h: FRAME_HEADER + inner.h + FRAME_PAD };
      } else if (step.kind === "if") {
        const left = measureSequence(step.then);
        const right = measureSequence(step.else);
        size = {
          w: Math.max(NODE_W, left.w + COL_GAP + right.w),
          h: NODE_H + FORK_DROP + BRANCH_DROP + Math.max(left.h, right.h) + BRANCH_DROP + FORK_DROP,
        };
      } else if (step.kind === "parallel") {
        const columns = step.branches.map(measureSequence);
        const width = columns.reduce((sum, c) => sum + c.w, 0) + COL_GAP * Math.max(0, columns.length - 1);
        const height = columns.reduce((max, c) => Math.max(max, c.h), EMPTY_SLOT_H);
        size = {
          w: Math.max(NODE_W, width) + COL_GAP,
          h: NODE_H + FORK_DROP + BRANCH_DROP + height + BRANCH_DROP + FORK_DROP,
        };
      }
    }
    sizes.set(step.id, size);
    return size;
  };

  /** Places a sequence centered on `cx` from `top`; returns its bottom. */
  const placeSequence = (
    list: ScenarioStep[],
    cx: number,
    top: number,
    container: { parentId: string | null; slot: string },
    out: Emit,
  ): number => {
    const keyBase = `${container.parentId ?? "root"}:${container.slot}`;
    if (list.length === 0) {
      edge(out, `${keyBase}:empty`, cx, top, cx, top + EMPTY_SLOT_H);
      out.inserts.push({
        key: `${keyBase}:0`,
        x: cx,
        y: top + EMPTY_SLOT_H / 2,
        position: { parentId: container.parentId, slot: container.slot, index: 0 },
        empty: true,
      });
      return top + EMPTY_SLOT_H;
    }
    let y = top;
    for (let i = 0; i <= list.length; i += 1) {
      edge(out, `${keyBase}:gap${i}`, cx, y, cx, y + GAP_Y);
      out.inserts.push({
        key: `${keyBase}:${i}`,
        x: cx,
        y: y + GAP_Y / 2,
        position: { parentId: container.parentId, slot: container.slot, index: i },
        empty: false,
      });
      y += GAP_Y;
      if (i < list.length) {
        const step = list[i];
        placeStep(step, cx, y, out);
        y += measure(step).h;
      }
    }
    return y;
  };

  const placeStep = (step: ScenarioStep, cx: number, top: number, out: Emit): void => {
    const size = measure(step);
    const left = cx - size.w / 2;
    const isCollapsed = isCollapsible(step) && collapsed.has(step.id);
    if (!isCollapsible(step) || isCollapsed) {
      out.nodes.push({
        key: `node:${step.id}`,
        stepId: step.id,
        kind: step.kind,
        role: "card",
        x: cx - NODE_W / 2,
        y: top,
        w: NODE_W,
        h: NODE_H,
        collapsed: isCollapsed,
      });
      return;
    }
    if (step.kind === "group" || step.kind === "loop") {
      const lane = step.kind === "loop" ? LOOP_LANE : 0;
      const frameLeft = left + lane;
      const frameW = size.w - lane;
      out.frames.push({ key: `frame:${step.id}`, stepId: step.id, kind: step.kind, x: frameLeft, y: top, w: frameW, h: size.h });
      out.nodes.push({
        key: `node:${step.id}`,
        stepId: step.id,
        kind: step.kind,
        role: "frameHeader",
        x: frameLeft,
        y: top,
        w: frameW,
        h: FRAME_HEADER,
        collapsed: false,
      });
      const innerCx = frameLeft + frameW / 2;
      const slot = step.kind === "group" ? "children" : "body";
      const inner = step.kind === "group" ? step.children : step.body;
      const bottom = placeSequence(inner, innerCx, top + FRAME_HEADER, { parentId: step.id, slot }, out);
      if (step.kind === "loop") {
        // Back arrow: out of the frame's bottom left, up the lane, into its top left.
        const laneX = left + lane / 2;
        const low = bottom - 4;
        const high = top + FRAME_HEADER / 2;
        edge(out, `loop:${step.id}:out`, frameLeft, low, laneX, low);
        edge(out, `loop:${step.id}:up`, laneX, low, laneX, high);
        edge(out, `loop:${step.id}:in`, laneX, high, frameLeft, high, { arrow: true });
      }
      return;
    }
    // if / parallel: a header card, a fork, columns, a join.
    out.nodes.push({
      key: `node:${step.id}`,
      stepId: step.id,
      kind: step.kind,
      role: "card",
      x: cx - NODE_W / 2,
      y: top,
      w: NODE_W,
      h: NODE_H,
      collapsed: false,
    });
    const columns: { steps: ScenarioStep[]; slot: string; label: string; size: Size }[] =
      step.kind === "if"
        ? [
            { steps: step.then, slot: "then", label: "Yes", size: measureSequence(step.then) },
            { steps: step.else, slot: "else", label: "No", size: measureSequence(step.else) },
          ]
        : step.kind === "parallel"
          ? step.branches.map((b, i) => ({ steps: b, slot: `branch:${i}`, label: `Branch ${i + 1}`, size: measureSequence(b) }))
          : [];
    const totalW =
      columns.reduce((sum, c) => sum + c.size.w, 0) + COL_GAP * Math.max(0, columns.length - 1);
    let x = cx - totalW / 2;
    const centers = columns.map((c) => {
      const center = x + c.size.w / 2;
      x += c.size.w + COL_GAP;
      return center;
    });
    const forkY = top + NODE_H + FORK_DROP;
    const colTop = forkY + BRANCH_DROP;
    const tallest = columns.reduce((max, c) => Math.max(max, c.size.h), EMPTY_SLOT_H);
    const joinY = colTop + tallest + BRANCH_DROP;
    const bottom = joinY + FORK_DROP;
    const isBar = step.kind === "parallel";
    edge(out, `fork:${step.id}:down`, cx, top + NODE_H, cx, forkY);
    if (centers.length > 0) {
      const minX = Math.min(cx, centers[0]);
      const maxX = Math.max(cx, centers[centers.length - 1]);
      edge(out, `fork:${step.id}:bar`, minX, forkY, maxX, forkY, { bar: isBar });
      edge(out, `join:${step.id}:bar`, minX, joinY, maxX, joinY, { bar: isBar });
    }
    edge(out, `join:${step.id}:down`, cx, joinY, cx, bottom);
    columns.forEach((column, i) => {
      const center = centers[i];
      edge(out, `fork:${step.id}:${i}`, center, forkY, center, colTop);
      out.labels.push({ key: `label:${step.id}:${i}`, x: center, y: forkY + 2, text: column.label });
      const colBottom = placeSequence(column.steps, center, colTop, { parentId: step.id, slot: column.slot }, out);
      edge(out, `join:${step.id}:${i}`, center, colBottom, center, joinY);
    });
    if (step.kind === "parallel") {
      const lastCenter = centers.length > 0 ? centers[centers.length - 1] : cx;
      const lastW = columns.length > 0 ? columns[columns.length - 1].size.w : NODE_W;
      out.inserts.push({
        key: `branch:${step.id}`,
        x: Math.max(lastCenter + lastW / 2 + COL_GAP / 2, cx + NODE_W / 2 + COL_GAP / 2),
        y: forkY,
        position: { parentId: step.id, slot: `branch:${step.branches.length}`, index: 0 },
        empty: false,
        addBranchOf: step.id,
      });
    }
  };

  const out: Emit = { nodes: [], frames: [], edges: [], inserts: [], labels: [] };
  const rootSize = measureSequence(steps);
  const margin = 48;
  const width = Math.max(rootSize.w, TERMINAL_W) + margin * 2;
  const cx = width / 2;
  out.nodes.push({
    key: "terminal:start",
    stepId: "start",
    kind: "start",
    role: "terminal",
    x: cx - TERMINAL_W / 2,
    y: margin,
    w: TERMINAL_W,
    h: TERMINAL_H,
    collapsed: false,
  });
  const bottom = placeSequence(steps, cx, margin + TERMINAL_H, { parentId: null, slot: "root" }, out);
  out.nodes.push({
    key: "terminal:end",
    stepId: "end",
    kind: "end",
    role: "terminal",
    x: cx - TERMINAL_W / 2,
    y: bottom,
    w: TERMINAL_W,
    h: TERMINAL_H,
    collapsed: false,
  });
  return {
    width,
    height: bottom + TERMINAL_H + margin,
    ...out,
  };
}

/** Whether `position` is inside `stepId`'s subtree (where the step cannot move to). */
export function positionInsideStep(
  steps: ScenarioStep[],
  stepId: string,
  position: StepPosition,
): boolean {
  if (position.parentId === null) return false;
  const contains = (step: ScenarioStep, id: string): boolean =>
    step.id === id || childSlots(step).some((slot) => slot.steps.some((s) => contains(s, id)));
  const find = (list: ScenarioStep[]): ScenarioStep | null => {
    for (const step of list) {
      if (step.id === stepId) return step;
      for (const slot of childSlots(step)) {
        const found = find(slot.steps);
        if (found) return found;
      }
    }
    return null;
  };
  const step = find(steps);
  return step ? contains(step, position.parentId) : false;
}

/**
 * The insertion point nearest to `(x, y)` (content coordinates) within
 * `maxDistance`, among those a dragged step may move to.
 */
export function nearestInsertPoint(
  layout: CanvasLayout,
  steps: ScenarioStep[],
  draggedId: string,
  x: number,
  y: number,
  maxDistance = 120,
): CanvasInsertPoint | null {
  let best: CanvasInsertPoint | null = null;
  let bestDistance = maxDistance;
  for (const point of layout.inserts) {
    if (point.addBranchOf) continue;
    if (positionInsideStep(steps, draggedId, point.position)) continue;
    const d = Math.hypot(point.x - x, point.y - y);
    if (d < bestDistance) {
      bestDistance = d;
      best = point;
    }
  }
  return best;
}
