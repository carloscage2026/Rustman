/**
 * Sidebar component stub (Collections / History / Environments).
 * Owned by `chrome-sidebar-ui-builder` in Phase 2.
 */

import { Scroll, Text, View } from "nsh";
import { Button, Input, Tab, Tabs } from "nsh/base";
import { useWorkspace } from "../types/contracts";
import { MethodBadge } from "./ui";

export function Sidebar() {
  const ws = useWorkspace();

  return (
    <View
      testID="sidebar"
      class="flex-col flex-1 bg-sidebar border-r border-border"
    >
      <Tabs
        orientation="horizontal"
        accessibilityLabel="Sidebar sections"
        class="flex-row border-b border-border px-1.5 pt-1.5 gap-1"
      >
        <Tab
          testID="sidebar-tab-collections"
          selected={ws.sidebarSection() === "collections"}
          onPress={() => ws.setSidebarSection("collections")}
          class="flex-1 py-1.5 items-center rounded-t border-b-2 border-transparent selected:border-primary selected:bg-card"
        >
          <Text class="text-xs font-medium text-foreground">Collections</Text>
        </Tab>
        <Tab
          testID="sidebar-tab-history"
          selected={ws.sidebarSection() === "history"}
          onPress={() => ws.setSidebarSection("history")}
          class="flex-1 py-1.5 items-center rounded-t border-b-2 border-transparent selected:border-primary selected:bg-card"
        >
          <Text class="text-xs font-medium text-foreground">History</Text>
        </Tab>
        <Tab
          testID="sidebar-tab-environments"
          selected={ws.sidebarSection() === "environments"}
          onPress={() => ws.setSidebarSection("environments")}
          class="flex-1 py-1.5 items-center rounded-t border-b-2 border-transparent selected:border-primary selected:bg-card"
        >
          <Text class="text-xs font-medium text-foreground">Envs</Text>
        </Tab>
      </Tabs>

      <View class="p-2 border-b border-border">
        <Input
          testID="sidebar-search-input"
          value={ws.sidebarSearch()}
          placeholder="Filter..."
          onChange={({ value }) => ws.setSidebarSearch(value)}
          class="rounded border border-input bg-card px-2 py-1 text-xs text-foreground"
        />
      </View>

      <Scroll class="flex-1 p-2">
        <View class="flex-col gap-1">
          <Each of={ws.collections()} key={(c) => c.id}>
            {(col) => (
              <View class="flex-col gap-1 mb-2">
                <Text class="text-xs font-semibold text-foreground px-1">
                  {col().name}
                </Text>
                <Each of={col().requests} key={(r) => r.id}>
                  {(req) => (
                    <Button
                      onPress={() =>
                        ws.openCollectionRequest(col().id, null, req())
                      }
                      class="flex-row items-center gap-2 rounded px-2 py-1.5 hover:bg-sidebar-accent"
                    >
                      <MethodBadge method={req().draft.method} compact />
                      <Text class="text-xs text-sidebar-foreground flex-1">
                        {req().name}
                      </Text>
                    </Button>
                  )}
                </Each>
              </View>
            )}
          </Each>
        </View>
      </Scroll>
    </View>
  );
}
