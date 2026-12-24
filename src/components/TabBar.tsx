/**
 * Multi-tab request strip for Rustman.
 *
 * macOS 13.7.8 safety:
 * - Uses `<List horizontal>` (recycled cells) for dynamic tab list.
 * - Uses CSS `hidden` class instead of `<If>` for dirty/loading indicators.
 * - Uses native `Menu.popup` for tab context menus (zero dynamic view teardown).
 * - Zero CSS `transition-*` or `animate-*` classes.
 */

import { List, Text, View } from "nsh";
import { Button } from "nsh/base";
import { Menu } from "nsh/desktop";
import { shortcutLabel, useI18n } from "../i18n";
import { useWorkspace } from "../types/contracts";
import { getRequestBadgeLabel, isWebSocketDraft } from "../types/models";
import { MethodBadge, TextTooltip } from "./ui";

export function TabBar() {
  const ws = useWorkspace();
  const { t } = useI18n();

  function openTabContextMenu(tabId: string, at: { x: number; y: number }): void {
    const canCloseOthers = ws.tabs().length > 1;
    void Menu.popup(
      [
        {
          label: t("tab.menu.duplicate"),
          onSelect: () => ws.duplicateTab(tabId),
        },
        { type: "separator" },
        {
          label: t("tab.menu.closeCurrent"),
          onSelect: () => ws.closeTab(tabId),
        },
        {
          label: t("tab.menu.closeOthers"),
          disabled: !canCloseOthers,
          onSelect: () => ws.closeOtherTabs(tabId),
        },
      ],
      at,
    );
  }

  return (
    <View
      testID="tab-bar"
      class="flex-row items-center h-9 border-b border-border bg-sidebar px-1.5 gap-1"
    >
      <List
        horizontal
        bounces={false}
        scrollbar={false}
        class="flex-1 h-9"
        each={ws.tabs()}
        keyExtractor={(t) => t.id}
      >
        {(tab, index) => {
          const isActive = () => tab().id === ws.activeTabId();
          const isWs = () => isWebSocketDraft(tab().draft);
          const wsStatus = () => tab().wsRuntime.status;
          const title = () =>
            tab().draft.name.trim() ||
            (isWs() ? t("tab.untitledWebSocket") : t("tab.untitledRequest"));
          return (
            <View
              testID={`tab-item-${index()}`}
              onContextMenu={(e) => openTabContextMenu(tab().id, e.pagePosition)}
              class={`flex-row items-center gap-1 rounded-t border-x px-2 h-8 mr-1 mt-1 ${
                isActive()
                  ? "bg-background border-border border-t-2 border-t-primary"
                  : "bg-sidebar border-transparent border-t hover:bg-sidebar-accent"
              }`}
            >
              <Button
                testID={`tab-select-${index()}`}
                accessibilityLabel={`Select tab ${title()}`}
                selected={isActive()}
                onPress={() => ws.selectTab(tab().id)}
                class="flex-row items-center gap-1.5 py-1 pr-1"
              >
                <MethodBadge method={getRequestBadgeLabel(tab().draft)} compact />
                <View
                  testID={`tab-ws-dot-${index()}`}
                  class={
                    isWs() && wsStatus() === "connected"
                      ? "w-1.5 h-1.5 rounded-full bg-emerald-400"
                      : isWs() &&
                          (wsStatus() === "connecting" ||
                            wsStatus() === "closing")
                        ? "w-1.5 h-1.5 rounded-full bg-amber-400"
                        : "hidden"
                  }
                />
                <Text
                  class={`text-xs max-w-[152px] line-clamp-1 ${
                    isActive()
                      ? "font-medium text-foreground"
                      : "text-muted-foreground"
                  }`}
                >
                  {title()}
                </Text>
                <Text
                  testID={`tab-loading-${index()}`}
                  class={
                    tab().loading
                      ? "text-[10px] font-mono font-semibold text-amber-400"
                      : "hidden"
                  }
                >
                  …
                </Text>
                <Text
                  testID={`tab-dirty-${index()}`}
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
                testID={`tab-close-${index()}`}
                accessibilityLabel={`Close ${title()}`}
                onPress={() => ws.closeTab(tab().id)}
                class="w-5 h-5 items-center justify-center rounded hover:bg-accent"
              >
                <Text class="text-xs text-muted-foreground">×</Text>
              </Button>
            </View>
          );
        }}
      </List>

      <View class="w-[1px] h-4 bg-border mx-0.5" />

      <Button
        testID="tabbar-duplicate-btn"
        accessibilityLabel={t("tab.dupLabel")}
        tooltip={<TextTooltip text={t("tab.dupLabel")} />}
        onPress={() => ws.duplicateTab(ws.activeTabId())}
        class="h-7 px-2 items-center justify-center rounded hover:bg-accent active:bg-accent/80"
      >
        <Text class="text-[11px] font-medium text-muted-foreground">
          {t("tab.dup")}
        </Text>
      </Button>

      <Button
        testID="tabbar-new-btn"
        accessibilityLabel={t("tab.newLabel")}
        tooltip={<TextTooltip text={t("tab.newTooltip", { keys: shortcutLabel("mod+t") })} />}
        onPress={() => ws.newTab()}
        class="w-7 h-7 items-center justify-center rounded hover:bg-accent active:bg-accent/80"
      >
        <Text class="text-sm font-bold text-foreground">+</Text>
      </Button>

      <Button
        testID="tabbar-new-ws-btn"
        accessibilityLabel={t("tab.newWsLabel")}
        tooltip={<TextTooltip text={t("tab.newWsTooltip")} />}
        onPress={() => ws.newWebSocketTab()}
        class="h-7 px-2 items-center justify-center rounded border border-teal-500/35 bg-teal-500/10 hover:bg-teal-500/20 active:bg-teal-500/25"
      >
        <Text class="text-[10px] font-mono font-bold text-teal-400">+ WS</Text>
      </Button>
    </View>
  );
}
