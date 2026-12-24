/**
 * Settings of the selected scenario step: a request step's name, whether it
 * references the saved request or keeps a copy, its case variables, retries
 * and checks; a group's name.
 */

import { Text, View } from "nsh";
import { Input } from "nsh/base";
import { findRequestLocationInCollection, findRequestAncestorPath } from "../../engine/collectionTree";
import type { RequestStep, ScenarioStep } from "../../testing";
import { resolveStepRequest } from "../../testing";
import { useWorkspace } from "../../types/contracts";
import { HTTP_METHODS, cloneRequestDraft } from "../../types/models";
import type { HttpMethod } from "../../types/models";
import { AppButton, DropdownMenu, EmptyState, KeyValueTable } from "../ui";

const MODE_OPTIONS = [
  { value: "ref", label: "Saved request (always current)" },
  { value: "copy", label: "Copy (a snapshot to edit)" },
] as const;

const METHOD_OPTIONS = HTTP_METHODS.map((m) => ({ value: m, label: m }));

function clampText(text: string, min: number, max: number): number | null {
  const n = Number.parseInt(text.trim(), 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : null;
}

export function StepConfigPanel(props: {
  step: ScenarioStep | null;
  /** Hides the "No step selected" hint (another panel edits the selected step). */
  hideEmpty?: boolean;
  onChange: (updater: (step: ScenarioStep) => ScenarioStep) => void;
}) {
  const ws = useWorkspace();

  const requestStep = (): RequestStep | null =>
    props.step && props.step.kind === "request" ? props.step : null;

  const location = () => {
    const step = requestStep();
    if (!step?.ref) return null;
    const col = ws.collections().find((c) => c.id === step.ref!.collectionId);
    if (!col) return null;
    const loc = findRequestLocationInCollection(col, step.ref.requestId);
    if (!loc) return null;
    const folders = findRequestAncestorPath(col.folders, step.ref.requestId) ?? [];
    return { col, loc, label: [col.name, ...folders.map((f) => f.name), loc.item.name].join(" / ") };
  };

  const resolved = () => {
    const step = requestStep();
    return step ? resolveStepRequest(step, ws.collections()) : null;
  };

  function updateRequest(fn: (step: RequestStep) => RequestStep): void {
    props.onChange((s) => (s.kind === "request" ? fn(s) : s));
  }

  function setMode(mode: "ref" | "copy"): void {
    if (mode === "copy") {
      const loc = location();
      if (!loc) return;
      // A copy keeps its own body: read one the workspace load left out.
      void ws.completeDraft(loc.loc.item.draft).then(
        (draft) =>
          updateRequest((s) => (s.mode === "copy" ? s : { ...s, mode: "copy", draft: cloneRequestDraft(draft) })),
        (err: unknown) => ws.showToast(err instanceof Error ? err.message : String(err), "error"),
      );
      return;
    }
    updateRequest((s) => {
      if (mode === s.mode || !location()) return s;
      const { draft: _draft, ...rest } = s;
      return { ...rest, mode: "ref" };
    });
  }

  function openRequest(): void {
    const loc = location();
    if (loc) ws.openCollectionRequest(loc.col.id, loc.loc.folderId, loc.loc.item);
  }

  return (
    <View testID="step-config" class="flex-col flex-1 gap-2.5">
      <View class={props.step || props.hideEmpty ? "hidden" : "flex-1"}>
        <EmptyState title="No step selected" subtitle="Select a step to edit it, or add a request." />
      </View>

      {/* Group */}
      <View class={props.step?.kind === "group" ? "flex-col gap-2" : "hidden"}>
        <Text class="text-[11px] font-medium text-muted-foreground">Group name</Text>
        <Input
          testID="step-group-name"
          autoCorrect={false}
          value={props.step?.kind === "group" ? props.step.name : ""}
          onChange={({ value }) => props.onChange((s) => (s.kind === "group" ? { ...s, name: value } : s))}
          class="rounded border border-input bg-card px-2 py-1 text-xs text-foreground"
        />
        <Text class="text-[11px] text-muted-foreground">
          Groups organize steps; reports show their names in each step's path.
        </Text>
      </View>

      {/* Request */}
      <View class={requestStep() ? "flex-col gap-2.5" : "hidden"}>
        <View class="flex-row items-center gap-2">
          <Text class="w-[90px] text-[11px] font-medium text-muted-foreground">Name</Text>
          <Input
            testID="step-name"
            autoCorrect={false}
            value={requestStep()?.name ?? ""}
            placeholder={location()?.loc.item.name ?? resolved()?.name ?? "Step name"}
            onChange={({ value }) => updateRequest((s) => ({ ...s, name: value || undefined }))}
            class="flex-1 rounded border border-input bg-card px-2 py-1 text-xs text-foreground"
          />
        </View>

        <View class="flex-row items-center gap-2">
          <Text class="w-[90px] text-[11px] font-medium text-muted-foreground">Sends</Text>
          <DropdownMenu
            options={MODE_OPTIONS}
            value={requestStep()?.mode ?? "ref"}
            onChange={(v) => setMode(v as "ref" | "copy")}
            triggerTestID="step-mode"
            optionTestIDPrefix="step-mode-opt"
            triggerClass="min-w-[240px]"
          />
        </View>

        <View class="flex-row items-center gap-2">
          <Text class="w-[90px] text-[11px] font-medium text-muted-foreground">
            {requestStep()?.mode === "copy" ? "Copied from" : "Request"}
          </Text>
          <Text
            testID="step-ref-label"
            class={location() ? "flex-1 text-xs text-foreground" : "flex-1 text-xs text-rose-400"}
            style={{ numberOfLines: 1 }}
          >
            {location()?.label ?? (requestStep()?.mode === "copy" ? "(no longer in a collection)" : "Deleted request")}
          </Text>
          <AppButton
            testID="step-open-request"
            label="Open"
            variant="ghost"
            size="xs"
            disabled={!location()}
            onPress={openRequest}
          />
        </View>

        {/* Copy: method and URL */}
        <View class={requestStep()?.mode === "copy" ? "flex-row items-center gap-2" : "hidden"}>
          <Text class="w-[90px] text-[11px] font-medium text-muted-foreground">Method / URL</Text>
          <DropdownMenu
            options={METHOD_OPTIONS}
            value={requestStep()?.draft?.method ?? "GET"}
            onChange={(v) =>
              updateRequest((s) => (s.draft ? { ...s, draft: { ...s.draft, method: v as HttpMethod } } : s))
            }
            triggerTestID="step-copy-method"
            optionTestIDPrefix="step-copy-method-opt"
          />
          <Input
            testID="step-copy-url"
            value={requestStep()?.draft?.url ?? ""}
            autoCapitalize="none"
            autoCorrect={false}
            onChange={({ value }) => updateRequest((s) => (s.draft ? { ...s, draft: { ...s.draft, url: value } } : s))}
            class="flex-1 rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
          />
        </View>

        <View class="flex-row items-center gap-2">
          <Text class="w-[90px] text-[11px] font-medium text-muted-foreground">Retry</Text>
          <Input
            testID="step-retry-count"
            value={String(requestStep()?.retry?.count ?? 0)}
            keyboardType="number-pad"
            onChange={({ value }) => {
              const n = clampText(value, 0, 10);
              if (n === null) return;
              updateRequest((s) => ({ ...s, retry: { count: n, delayMs: s.retry?.delayMs ?? 0 } }));
            }}
            class="w-[60px] rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
          />
          <Text class="text-[11px] text-muted-foreground">times after a failure, waiting</Text>
          <Input
            testID="step-retry-delay"
            value={String(requestStep()?.retry?.delayMs ?? 0)}
            keyboardType="number-pad"
            onChange={({ value }) => {
              const n = clampText(value, 0, 600_000);
              if (n === null) return;
              updateRequest((s) => ({ ...s, retry: { count: s.retry?.count ?? 0, delayMs: n } }));
            }}
            class="w-[80px] rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
          />
          <Text class="text-[11px] text-muted-foreground">ms</Text>
        </View>

        <View class="flex-col gap-1">
          <Text class="text-[11px] font-semibold uppercase text-muted-foreground">Case variables</Text>
          <Text class="text-[10px] text-muted-foreground">
            Only this step sees them; they win over data, environment and collection values.
          </Text>
          <View class="flex-col h-[150px]">
            <KeyValueTable
              rows={requestStep()?.caseVariables ?? []}
              onChange={(rows) => updateRequest((s) => ({ ...s, caseVariables: rows }))}
              testIDPrefix="step-case-var"
              addLabel="+ Add Variable"
              emptyHint="No case variables."
            />
          </View>
        </View>
      </View>
    </View>
  );
}
