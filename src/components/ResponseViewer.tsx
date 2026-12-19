/**
 * ResponseViewer pane stub.
 * Owned by `request-response-ui-builder` in Phase 2.
 */

import { Scroll, Text, View } from "nsh";
import { formatByteSize, formatDuration } from "../engine";
import { useWorkspace } from "../types/contracts";
import { EmptyState, StatusBadge, Visible } from "./ui";

export function ResponseViewer() {
  const ws = useWorkspace();
  const tab = () => ws.activeTab();
  const resp = () => tab().response;
  const err = () => tab().error;

  return (
    <View
      testID="response-viewer"
      class="flex-col flex-1 bg-background border-t border-border p-3 gap-2"
    >
      <View class="flex-row items-center justify-between border-b border-border pb-2">
        <Text class="text-xs font-semibold text-muted-foreground uppercase">
          Response
        </Text>
        <View
          class={
            resp() ? "flex-row items-center gap-2" : "hidden"
          }
        >
          <StatusBadge
            status={resp()?.status ?? 0}
            statusText={resp()?.statusText ?? ""}
          />
          <Text class="text-xs font-mono text-muted-foreground">
            {formatDuration(resp()?.elapsedMs ?? 0)}
          </Text>
          <Text class="text-xs font-mono text-muted-foreground">
            {formatByteSize(resp()?.sizeBytes ?? 0)}
          </Text>
        </View>
      </View>

      <Visible when={tab().loading}>
        <EmptyState title="Sending request…" />
      </Visible>

      <Visible when={!tab().loading && Boolean(err())}>
        <View class="rounded border border-destructive/40 bg-destructive/10 p-3">
          <Text class="text-xs font-semibold text-rose-400">
            {err()?.message ?? ""}
          </Text>
        </View>
      </Visible>

      <Visible when={!tab().loading && !err() && !resp()}>
        <EmptyState
          title="Ready to send"
          subtitle="Enter a URL above and click Send (or press Cmd+Enter) to inspect the response."
        />
      </Visible>

      <Visible when={!tab().loading && !err() && Boolean(resp())}>
        <Scroll class="flex-1 rounded border border-border bg-card p-3">
          <View selectable>
            <Text class="font-mono text-xs text-foreground">
              {resp()?.bodyText || "(Empty response body)"}
            </Text>
          </View>
        </Scroll>
      </Visible>
    </View>
  );
}
