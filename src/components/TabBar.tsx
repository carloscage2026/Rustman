/**
 * Multi-tab request strip stub.
 * Owned by `request-response-ui-builder` in Phase 2.
 */

import { List, Text, View } from "nsh";
import { Button } from "nsh/base";
import { useWorkspace } from "../types/contracts";
import { MethodBadge } from "./ui";

export function TabBar() {
  const ws = useWorkspace();

  return (
    <View
      testID="tab-bar"
      class="flex-row items-center h-9 border-b border-border bg-sidebar px-1 gap-1"
    >
      <List
        horizontal
        scrollbar={false}
        class="flex-1 h-9"
        each={ws.tabs()}
        keyExtractor={(t) => t.id}
      >
        {(tab) => {
          const isActive = () => tab().id === ws.activeTabId();
          return (
            <View
              class={`flex-row items-center gap-1.5 rounded-t border-t border-x px-2.5 h-8 mr-1 mt-1 ${
                isActive()
                  ? "bg-background border-border"
                  : "bg-sidebar border-transparent hover:bg-sidebar-accent"
              }`}
            >
              <Button
                onPress={() => ws.selectTab(tab().id)}
                class="flex-row items-center gap-1.5"
              >
                <MethodBadge method={tab().draft.method} compact />
                <Text class="text-xs text-foreground">
                  {tab().draft.name || "Untitled"}
                </Text>
                <Text
                  class={
                    tab().dirty
                      ? "text-xs text-primary font-bold"
                      : "hidden"
                  }
                >
                  •
                </Text>
              </Button>
              <Button
                accessibilityLabel={`Close ${tab().draft.name}`}
                onPress={() => ws.closeTab(tab().id)}
                class="px-1 rounded hover:bg-accent"
              >
                <Text class="text-xs text-muted-foreground">×</Text>
              </Button>
            </View>
          );
        }}
      </List>

      <Button
        testID="tabbar-new-btn"
        accessibilityLabel="New Request Tab"
        onPress={() => ws.newTab()}
        class="w-7 h-7 items-center justify-center rounded hover:bg-accent"
      >
        <Text class="text-sm font-bold text-foreground">+</Text>
      </Button>
    </View>
  );
}
