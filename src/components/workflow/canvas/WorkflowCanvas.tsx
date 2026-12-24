/**
 * Structured canvas of a scenario: the step tree as an auto-laid-out
 * flowchart (`layout.ts`). Pan by dragging the background or scrolling,
 * zoom with the buttons, Command/Control + scroll or a pinch. "+" points
 * insert steps; dragging a card moves it to the nearest point it may go.
 *
 * macOS 13.7.8: nodes, frames, connectors and points are grow-only slot
 * pools (no view is ever deleted), there are no animations, and nothing
 * asks for a display frame; NSH aborts there when anything does.
 */

import { computed, Overlay, signal, Text, View } from "nsh";
import type { ViewRef } from "nsh";
import { Button } from "nsh/base";
import { BLOCK_KIND_OPTIONS, childSlots } from "../../../testing";
import type { NewStepKind, RequestStep, ScenarioStep, StepPosition } from "../../../testing";
import { MethodBadge, useGrowOnlySlots } from "../../ui";
import type { CanvasInsertPoint } from "./layout";
import { createCanvasLayout, nearestInsertPoint } from "./layout";

export interface CanvasView {
  zoom: number;
  panX: number;
  panY: number;
}

export interface StepRunStatus {
  passed: number;
  failed: number;
  errors: number;
  skipped: number;
}

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 2;

function clampZoom(z: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Math.round(z * 100) / 100));
}

const KIND_TITLES: Record<string, string> = {
  request: "Request",
  group: "Group",
  if: "If / Else",
  loop: "Loop",
  parallel: "Parallel",
  delay: "Delay",
  script: "Script",
  setVariable: "Set Variables",
  subScenario: "Run Scenario",
  start: "Start",
  end: "End",
};

const KIND_ACCENT: Record<string, string> = {
  if: "text-amber-400",
  loop: "text-violet-400",
  parallel: "text-sky-400",
  delay: "text-slate-400",
  script: "text-emerald-400",
  setVariable: "text-teal-400",
  subScenario: "text-pink-400",
  group: "text-muted-foreground",
};

export function WorkflowCanvas(props: {
  steps: ScenarioStep[];
  collapsed: ReadonlySet<string>;
  selectedId: string | null;
  label: (step: ScenarioStep) => string;
  summary: (step: ScenarioStep) => string;
  requestInfo: (step: RequestStep) => { method: string; url: string; missing: boolean };
  status: (stepId: string) => StepRunStatus | null;
  runningStepId: string | null;
  view: CanvasView;
  onViewChange: (view: CanvasView) => void;
  onSelect: (stepId: string | null) => void;
  onToggleCollapse: (stepId: string) => void;
  onInsert: (position: StepPosition, kind: NewStepKind | "request") => void;
  onAddBranch: (parallelId: string) => void;
  onMove: (stepId: string, position: StepPosition) => void;
  onContextMenu?: (stepId: string, pagePosition: { x: number; y: number }) => void;
  /** No insertion points, drags or menus (a report's view of a run). */
  readOnly?: boolean;
}) {
  const layout = computed(() => createCanvasLayout(props.steps, props.collapsed));
  const stepById = computed(() => {
    const map = new Map<string, ScenarioStep>();
    const walk = (list: ScenarioStep[]) => {
      for (const step of list) {
        map.set(step.id, step);
        for (const slot of childSlots(step)) walk(slot.steps);
      }
    };
    walk(props.steps);
    return map;
  });

  const nodeSlots = useGrowOnlySlots(() => layout().nodes.length, 16);
  const frameSlots = useGrowOnlySlots(() => layout().frames.length, 4);
  const edgeSlots = useGrowOnlySlots(() => layout().edges.length, 32);
  const insertSlots = useGrowOnlySlots(() => layout().inserts.length, 16);
  const labelSlots = useGrowOnlySlots(() => layout().labels.length, 4);

  const viewport = signal({ w: 800, h: 600 });
  const menu = signal<{ point: CanvasInsertPoint; anchor: ViewRef | null } | null>(null);
  const insertRefs: (ViewRef | null)[] = [];

  // Pointer state (not reactive where only handlers read it). Positions are
  // page (window) points; `contentOrigin` is where content (0, 0) is on the
  // page, measured at each press on a card.
  let pressedNode: { stepId: string } | null = null;
  let contentOrigin = { x: 0, y: 0 };
  const panDrag = signal<{ startX: number; startY: number; panX: number; panY: number } | null>(null);
  /** The card being dragged and the pointer, in viewport points. */
  const drag = signal<{ stepId: string; x: number; y: number } | null>(null);
  const dropKey = signal<string | null>(null);

  const transform = computed(
    () => `translate(${props.view.panX}px, ${props.view.panY}px) scale(${props.view.zoom})`,
  );

  function toContent(x: number, y: number): { x: number; y: number } {
    return { x: (x - props.view.panX) / props.view.zoom, y: (y - props.view.panY) / props.view.zoom };
  }

  /** A page point in content points. */
  function pageToContent(p: { x: number; y: number }): { x: number; y: number } {
    return { x: (p.x - contentOrigin.x) / props.view.zoom, y: (p.y - contentOrigin.y) / props.view.zoom };
  }

  /** A page point in viewport points. */
  function pageToViewport(p: { x: number; y: number }): { x: number; y: number } {
    return { x: p.x - contentOrigin.x + props.view.panX, y: p.y - contentOrigin.y + props.view.panY };
  }

  /** Follows the dragged card to `page`: the ghost and the nearest point it may drop on. */
  function dragTo(stepId: string, page: { x: number; y: number }): CanvasInsertPoint | null {
    const at = pageToContent(page);
    const target = nearestInsertPoint(layout(), props.steps, stepId, at.x, at.y, 160);
    const v = pageToViewport(page);
    drag.set({ stepId, x: v.x, y: v.y });
    dropKey.set(target?.key ?? null);
    return target;
  }

  /** Drops the dragged card (the pan's end or the mouse's release, whichever comes first). */
  function drop(page?: { x: number; y: number }): void {
    const d = drag();
    if (d) {
      const target = page
        ? dragTo(d.stepId, page)
        : (layout().inserts.find((p) => p.key === dropKey()) ?? null);
      if (target) props.onMove(d.stepId, target.position);
    }
    drag.set(null);
    dropKey.set(null);
    pressedNode = null;
  }

  function zoomAt(next: number, at: { x: number; y: number }): void {
    const zoom = clampZoom(next);
    const content = toContent(at.x, at.y);
    props.onViewChange({ zoom, panX: at.x - content.x * zoom, panY: at.y - content.y * zoom });
  }

  function fit(): void {
    const l = layout();
    const vp = viewport();
    const zoom = clampZoom(Math.min(1, (vp.w - 32) / l.width, (vp.h - 32) / l.height));
    props.onViewChange({ zoom, panX: (vp.w - l.width * zoom) / 2, panY: 16 });
  }

  function endPointer(): void {
    drop();
    panDrag.set(null);
  }

  const draggedLabel = computed(() => {
    const d = drag();
    const step = d ? stepById().get(d.stepId) : undefined;
    return step ? props.label(step) : "";
  });

  return (
    <View testID="workflow-canvas" class="flex-col flex-1 rounded-(--radius) border border-border bg-background">
      <View
        testID="workflow-viewport"
        class="flex-1 overflow-hidden relative"
        onLayout={(e) => viewport.set({ w: e.bounds.size.width, h: e.bounds.size.height })}
        onWheel={(e) => {
          const scale = e.deltaMode === "lines" ? 20 : 1;
          if (e.modifiers.control || e.modifiers.platform) {
            zoomAt(props.view.zoom * (1 - (e.delta.y * scale) / 300), e.position);
          } else {
            props.onViewChange({
              ...props.view,
              panX: props.view.panX - e.delta.x * scale,
              panY: props.view.panY - e.delta.y * scale,
            });
          }
        }}
        onPinch={(e) => zoomAt(props.view.zoom * (1 + e.delta), e.position)}
        onPressDown={(e) => {
          if (pressedNode) return;
          panDrag.set({ startX: e.position.x, startY: e.position.y, panX: props.view.panX, panY: props.view.panY });
        }}
        onMouseMove={(e) => {
          if (!e.pressedButton) {
            if (drag() || panDrag()) endPointer();
            return;
          }
          const pd = panDrag();
          if (pd) {
            props.onViewChange({
              ...props.view,
              panX: pd.panX + e.position.x - pd.startX,
              panY: pd.panY + e.position.y - pd.startY,
            });
            return;
          }
          const d = drag();
          if (d) dragTo(d.stepId, e.pagePosition);
        }}
        onMouseUp={() => endPointer()}
        onMouseLeave={() => {
          if (drag()) {
            drag.set(null);
            dropKey.set(null);
          }
          panDrag.set(null);
          pressedNode = null;
        }}
      >
        <View
          testID="workflow-content"
          class="absolute top-0 left-0"
          style={{
            transform: transform(),
            transformOrigin: "0 0",
            width: layout().width,
            height: layout().height,
          }}
        >
          {/* Frames of groups and loops, behind everything */}
          <Each of={frameSlots()} key={(i) => i}>
            {(slot) => {
              const frame = () => layout().frames[slot()];
              return (
                <View
                  class={
                    frame()
                      ? frame()!.kind === "loop"
                        ? "absolute rounded-lg border border-violet-500/40 bg-violet-500/5"
                        : "absolute rounded-lg border border-border bg-muted/20"
                      : "hidden"
                  }
                  style={{
                    left: frame()?.x ?? 0,
                    top: frame()?.y ?? 0,
                    width: frame()?.w ?? 0,
                    height: frame()?.h ?? 0,
                  }}
                />
              );
            }}
          </Each>

          {/* Connectors */}
          <Each of={edgeSlots()} key={(i) => i}>
            {(slot) => {
              const e = () => layout().edges[slot()];
              const horizontal = () => (e() ? e()!.y1 === e()!.y2 : false);
              const thickness = () => (e()?.bar ? 3 : 1.5);
              return (
                <View
                  class={e() ? (e()!.bar ? "absolute bg-sky-500/70" : "absolute bg-border") : "hidden"}
                  style={{
                    left: e() ? Math.min(e()!.x1, e()!.x2) - (horizontal() ? 0 : thickness() / 2) : 0,
                    top: e() ? Math.min(e()!.y1, e()!.y2) - (horizontal() ? thickness() / 2 : 0) : 0,
                    width: e() ? (horizontal() ? Math.abs(e()!.x2 - e()!.x1) : thickness()) : 0,
                    height: e() ? (horizontal() ? thickness() : Math.abs(e()!.y2 - e()!.y1)) : 0,
                  }}
                />
              );
            }}
          </Each>

          {/* Branch labels */}
          <Each of={labelSlots()} key={(i) => i}>
            {(slot) => {
              const label = () => layout().labels[slot()];
              return (
                <View
                  testID={label() ? `canvas-label-${slot()}` : undefined}
                  class={label() ? "absolute rounded bg-background px-1" : "hidden"}
                  style={{ left: (label()?.x ?? 0) + 6, top: (label()?.y ?? 0) - 1 }}
                >
                  <Text class="text-[9px] font-semibold uppercase text-muted-foreground">{label()?.text ?? ""}</Text>
                </View>
              );
            }}
          </Each>

          {/* Steps */}
          <Each of={nodeSlots()} key={(i) => i}>
            {(slot) => {
              const node = () => layout().nodes[slot()];
              const step = () => {
                const n = node();
                return n ? (stepById().get(n.stepId) ?? null) : null;
              };
              const status = () => {
                const s = step();
                return s ? props.status(s.id) : null;
              };
              const selected = () => Boolean(node() && props.selectedId === node()!.stepId);
              const running = () => Boolean(node() && props.runningStepId === node()!.stepId);
              const disabled = () => step()?.enabled === false;
              const cardClass = () => {
                const n = node();
                if (!n) return "hidden";
                if (n.role === "terminal") {
                  return "absolute flex-row items-center justify-center rounded-full border border-border bg-muted";
                }
                const border = running()
                  ? "border-sky-400"
                  : selected()
                    ? "border-primary"
                    : status() && status()!.failed + status()!.errors > 0
                      ? "border-rose-500/70"
                      : status() && status()!.passed > 0
                        ? "border-emerald-500/60"
                        : "border-border";
                const base = n.role === "frameHeader" ? "absolute flex-row items-center gap-2 rounded-t-lg px-3" : "absolute flex-col justify-center gap-0.5 rounded-lg px-3 py-2 bg-card";
                return `${base} border ${border} ${disabled() ? "opacity-50" : ""}`;
              };
              return (
                <View
                  testID={node() ? `canvas-node-${node()!.stepId}` : undefined}
                  class={cardClass()}
                  style={{
                    left: node()?.x ?? 0,
                    top: node()?.y ?? 0,
                    width: node()?.w ?? 0,
                    height: node()?.h ?? 0,
                    borderStyle: disabled() ? "dashed" : "solid",
                  }}
                  onPressDown={(e) => {
                    const n = node();
                    if (!n || n.role === "terminal") return;
                    pressedNode = { stepId: n.stepId };
                    const zoom = props.view.zoom;
                    contentOrigin = {
                      x: e.pagePosition.x - (n.x + e.position.x) * zoom,
                      y: e.pagePosition.y - (n.y + e.position.y) * zoom,
                    };
                    props.onSelect(n.stepId);
                  }}
                  onPanStart={(e) => {
                    const n = node();
                    if (!n || n.role === "terminal" || props.readOnly) return;
                    panDrag.set(null);
                    dragTo(n.stepId, e.origin);
                  }}
                  onPanEnd={(e) => {
                    if (e.cancelled) {
                      drag.set(null);
                      dropKey.set(null);
                      return;
                    }
                    drop({ x: e.origin.x + e.translation.x, y: e.origin.y + e.translation.y });
                  }}
                  onContextMenu={(e) => {
                    const n = node();
                    if (n && n.role !== "terminal" && !props.readOnly) props.onContextMenu?.(n.stepId, e.pagePosition);
                  }}
                >
                  {/* Terminal */}
                  <Text class={node()?.role === "terminal" ? "text-[11px] font-semibold text-muted-foreground" : "hidden"}>
                    {node() ? KIND_TITLES[node()!.kind] : ""}
                  </Text>
                  {/* Card / frame header */}
                  <View class={node() && node()!.role !== "terminal" ? "flex-row items-center gap-1.5" : "hidden"}>
                    <View class={step()?.kind === "request" ? "" : "hidden"}>
                      <MethodBadge
                        method={step()?.kind === "request" ? props.requestInfo(step() as RequestStep).method : "GET"}
                        compact
                      />
                    </View>
                    <Text
                      class={
                        step() && step()!.kind !== "request"
                          ? `text-[9px] font-bold uppercase ${KIND_ACCENT[step()!.kind] ?? "text-muted-foreground"}`
                          : "hidden"
                      }
                    >
                      {step() ? KIND_TITLES[step()!.kind] : ""}
                    </Text>
                    <Text class="flex-1 text-xs font-medium text-foreground" style={{ numberOfLines: 1 }}>
                      {step() ? props.label(step()!) : ""}
                    </Text>
                    <Text
                      testID={node() ? `canvas-status-${node()!.stepId}` : undefined}
                      class={
                        status()
                          ? status()!.failed + status()!.errors > 0
                            ? "text-[10px] font-mono text-rose-400"
                            : "text-[10px] font-mono text-emerald-400"
                          : "hidden"
                      }
                    >
                      {status()
                        ? status()!.failed + status()!.errors > 0
                          ? `✗ ${status()!.failed + status()!.errors}/${status()!.passed + status()!.failed + status()!.errors}`
                          : `✓ ${status()!.passed}`
                        : ""}
                    </Text>
                    <Button
                      testID={node() ? `canvas-collapse-${node()!.stepId}` : undefined}
                      accessibilityLabel="Collapse or expand"
                      onPress={() => {
                        const n = node();
                        if (n) props.onToggleCollapse(n.stepId);
                      }}
                      class={step() && childSlots(step()!).length > 0 ? "w-5 h-5 items-center justify-center rounded hover:bg-accent" : "hidden"}
                    >
                      <Text class="text-[10px] text-muted-foreground">{node()?.collapsed ? "▸" : "▾"}</Text>
                    </Button>
                  </View>
                  <Text
                    class={node()?.role === "card" ? "text-[10px] font-mono text-muted-foreground" : "hidden"}
                    style={{ numberOfLines: 1 }}
                  >
                    {step()
                      ? step()!.kind === "request"
                        ? props.requestInfo(step() as RequestStep).missing
                          ? "Deleted request"
                          : props.requestInfo(step() as RequestStep).url
                        : node()?.collapsed
                          ? `${childSlots(step()!).reduce((n, s) => n + s.steps.length, 0)} steps inside`
                          : props.summary(step()!)
                      : ""}
                  </Text>
                </View>
              );
            }}
          </Each>

          {/* Insertion points */}
          <Each of={insertSlots()} key={(i) => i}>
            {(slot) => {
              const point = () => layout().inserts[slot()];
              const highlighted = () => Boolean(point() && dropKey() === point()!.key);
              return (
                <View
                  ref={(node) => {
                    insertRefs[slot()] = node;
                  }}
                  class={point() && !props.readOnly ? "absolute" : "hidden"}
                  style={{
                    left: (point()?.x ?? 0) - (point()?.empty ? 60 : 9),
                    top: (point()?.y ?? 0) - 9,
                  }}
                >
                  <Button
                    testID={point() ? `canvas-insert-${point()!.key}` : undefined}
                    accessibilityLabel={point()?.addBranchOf ? "Add a branch" : "Add a step here"}
                    onPress={() => {
                      const p = point();
                      if (!p) return;
                      if (p.addBranchOf) {
                        props.onAddBranch(p.addBranchOf);
                        return;
                      }
                      menu.set({ point: p, anchor: insertRefs[slot()] ?? null });
                    }}
                    class={
                      highlighted()
                        ? "flex-row items-center justify-center rounded-full border-2 border-primary bg-primary/30 h-[18px] px-1"
                        : point()?.empty
                          ? "flex-row items-center justify-center rounded-full border border-border bg-card h-[18px] w-[120px] hover:border-primary"
                          : point()?.addBranchOf
                            ? "flex-row items-center justify-center rounded-full border border-sky-500/60 bg-card h-[18px] px-1.5 hover:bg-sky-500/20"
                            : "flex-row items-center justify-center rounded-full border border-border bg-card w-[18px] h-[18px] hover:border-primary"
                    }
                  >
                    <Text class="text-[10px] leading-none text-muted-foreground">
                      {point()?.addBranchOf ? "+ Branch" : point()?.empty ? "+ Add step" : "+"}
                    </Text>
                  </Button>
                </View>
              );
            }}
          </Each>
        </View>

        {/* Drag ghost */}
        <View
          testID="canvas-drag-ghost"
          class={drag() ? "absolute rounded-lg border border-primary bg-card/80 px-3 py-2" : "hidden"}
          style={{
            left: (drag()?.x ?? 0) + 8,
            top: (drag()?.y ?? 0) + 8,
            width: 200,
            pointerEvents: "none",
          }}
        >
          <Text class="text-xs text-foreground" style={{ numberOfLines: 1 }}>{draggedLabel()}</Text>
          <Text class="text-[10px] text-muted-foreground">{dropKey() ? "Release to move here" : "Move over a + point"}</Text>
        </View>

        {/* Zoom controls */}
        <View class="absolute top-2 right-2 flex-row items-center gap-1 rounded border border-border bg-card px-1 py-0.5">
          <Button testID="canvas-zoom-out" accessibilityLabel="Zoom out" onPress={() => zoomAt(props.view.zoom - 0.25, { x: viewport().w / 2, y: viewport().h / 2 })} class="w-6 h-6 items-center justify-center rounded hover:bg-accent">
            <Text class="text-xs text-foreground">−</Text>
          </Button>
          <Button testID="canvas-zoom-reset" accessibilityLabel="Actual size" onPress={() => props.onViewChange({ ...props.view, zoom: 1 })} class="px-1.5 h-6 items-center justify-center rounded hover:bg-accent">
            <Text testID="canvas-zoom-label" class="text-[10px] font-mono text-foreground">{`${Math.round(props.view.zoom * 100)}%`}</Text>
          </Button>
          <Button testID="canvas-zoom-in" accessibilityLabel="Zoom in" onPress={() => zoomAt(props.view.zoom + 0.25, { x: viewport().w / 2, y: viewport().h / 2 })} class="w-6 h-6 items-center justify-center rounded hover:bg-accent">
            <Text class="text-xs text-foreground">+</Text>
          </Button>
          <Button testID="canvas-fit" accessibilityLabel="Fit the flow" onPress={fit} class="px-1.5 h-6 items-center justify-center rounded hover:bg-accent">
            <Text class="text-[10px] text-foreground">Fit</Text>
          </Button>
        </View>
      </View>

      {/* Insert menu */}
      <Overlay
        anchor={menu()?.anchor ?? null}
        placement="bottom"
        align="center"
        offset={4}
        margin={8}
        // Hidden while closed: let right clicks reach context menus (see DropdownMenu).
        closing={!menu()}
        onPressOutside={() => {
          if (menu()) menu.set(null);
        }}
        onCancel={() => {
          if (menu()) menu.set(null);
        }}
        class={menu() ? "min-w-[170px] rounded-(--radius) border border-border bg-popover p-1" : "hidden"}
      >
        <View testID="canvas-insert-menu" class="flex-col">
          <Button
            testID="canvas-insert-opt-request"
            onPress={() => {
              const m = menu();
              menu.set(null);
              if (m) props.onInsert(m.point.position, "request");
            }}
            class="rounded px-2.5 py-1.5 hover:bg-accent"
          >
            <Text class="text-xs font-medium text-popover-foreground">Request…</Text>
          </Button>
          <View class="h-px bg-border my-1" />
          {BLOCK_KIND_OPTIONS.map((opt) => (
            <Button
              testID={`canvas-insert-opt-${opt.value}`}
              onPress={() => {
                const m = menu();
                menu.set(null);
                if (m) props.onInsert(m.point.position, opt.value);
              }}
              class="rounded px-2.5 py-1.5 hover:bg-accent"
            >
              <Text class={`text-xs ${KIND_ACCENT[opt.value] ?? "text-popover-foreground"}`}>{opt.label}</Text>
            </Button>
          ))}
        </View>
      </Overlay>
    </View>
  );
}
