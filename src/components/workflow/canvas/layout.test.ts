import { describe, expect, test } from "nsh/test";
import {
  createDelayStep,
  createGroupStep,
  createIfStep,
  createLoopStep,
  createParallelStep,
  createRequestStep,
  createScriptStep,
  createSetVariableStep,
  findStep,
  insertStep,
} from "../../../testing/scenarioOps";
import type { ScenarioStep } from "../../../testing/types";
import type { CanvasNode } from "./layout";
import { createCanvasLayout, nearestInsertPoint, NODE_W } from "./layout";

function tree() {
  const first = createRequestStep({ collectionId: "c", requestId: "a" });
  const yes = createRequestStep({ collectionId: "c", requestId: "b" });
  const inLoop = createRequestStep({ collectionId: "c", requestId: "d" });
  const loop = { ...createLoopStep(), body: [inLoop] };
  const branch = { ...createIfStep(), then: [yes], else: [loop] };
  const inBranch = createRequestStep({ collectionId: "c", requestId: "e" });
  const parallel = { ...createParallelStep(), branches: [[inBranch], []] };
  const group = createGroupStep("Setup", [createDelayStep("10"), createScriptStep("1")]);
  const steps: ScenarioStep[] = [first, branch, parallel, group, createSetVariableStep()];
  return { steps, first, yes, inLoop, loop, branch, parallel, group, inBranch };
}

function overlaps(a: CanvasNode, b: CanvasNode): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

describe("canvas layout", () => {
  test("cards never overlap, connectors are straight, the flow starts and ends on one axis", () => {
    const { steps } = tree();
    const layout = createCanvasLayout(steps);
    for (const e of layout.edges) {
      expect(e.x1 === e.x2 || e.y1 === e.y2).toBe(true);
    }
    for (let i = 0; i < layout.nodes.length; i += 1) {
      for (let j = i + 1; j < layout.nodes.length; j += 1) {
        if (overlaps(layout.nodes[i], layout.nodes[j])) {
          throw new Error(`${layout.nodes[i].key} overlaps ${layout.nodes[j].key}`);
        }
      }
    }
    const start = layout.nodes.find((n) => n.kind === "start")!;
    const end = layout.nodes.find((n) => n.kind === "end")!;
    expect(start.x + start.w / 2).toBe(end.x + end.w / 2);
    expect(end.y > start.y).toBe(true);
    for (const n of layout.nodes) {
      expect(n.x >= 0 && n.y >= 0 && n.x + n.w <= layout.width && n.y + n.h <= layout.height).toBe(true);
    }
  });

  test("if/else puts Yes left of No, frames hold their steps, empty slots get a placeholder", () => {
    const t = tree();
    const layout = createCanvasLayout(t.steps);
    const node = (id: string) => layout.nodes.find((n) => n.stepId === id)!;
    expect(node(t.yes.id).x < node(t.loop.id).x).toBe(true);
    const loopFrame = layout.frames.find((f) => f.stepId === t.loop.id)!;
    const inLoop = node(t.inLoop.id);
    expect(inLoop.x >= loopFrame.x && inLoop.x + inLoop.w <= loopFrame.x + loopFrame.w).toBe(true);
    expect(inLoop.y >= loopFrame.y && inLoop.y + inLoop.h <= loopFrame.y + loopFrame.h).toBe(true);
    expect(layout.edges.some((e) => e.arrow)).toBe(true);
    const emptyBranch = layout.inserts.find((p) => p.empty && p.position.parentId === t.parallel.id);
    expect(emptyBranch?.position.slot).toBe("branch:1");
    expect(layout.inserts.some((p) => p.addBranchOf === t.parallel.id)).toBe(true);
    expect(layout.labels.map((l) => l.text)).toEqual(["Yes", "No", "Branch 1", "Branch 2"]);
    expect(node(t.first.id).w).toBe(NODE_W);
  });

  test("every insertion point is a valid place in the tree", () => {
    const { steps } = tree();
    const layout = createCanvasLayout(steps);
    for (const point of layout.inserts) {
      if (point.addBranchOf) continue;
      const marker = createDelayStep("0");
      const next = insertStep(steps, marker, point.position);
      const found = findStep(next, marker.id);
      if (!found) throw new Error(`insert point ${point.key} is not a place in the tree`);
      expect(found.parentId).toBe(point.position.parentId);
      expect(found.index).toBe(point.position.index);
    }
  });

  test("collapsed blocks become one card; drops never land inside the dragged block", () => {
    const t = tree();
    const collapsed = createCanvasLayout(t.steps, new Set([t.branch.id]));
    expect(collapsed.nodes.some((n) => n.stepId === t.yes.id)).toBe(false);
    expect(collapsed.nodes.find((n) => n.stepId === t.branch.id)?.collapsed).toBe(true);

    const layout = createCanvasLayout(t.steps);
    const inside = layout.inserts.find((p) => p.position.parentId === t.loop.id)!;
    const nearest = nearestInsertPoint(layout, t.steps, t.branch.id, inside.x, inside.y, 400);
    expect(nearest === null || nearest.position.parentId !== t.loop.id).toBe(true);
    const own = nearestInsertPoint(layout, t.steps, t.first.id, inside.x, inside.y, 400);
    expect(own?.position.parentId).toBe(t.loop.id);
  });
});
