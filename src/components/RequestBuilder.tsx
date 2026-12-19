/**
 * RequestBuilder pane stub.
 * Owned by `request-response-ui-builder` in Phase 2.
 */

import { Text, View } from "nsh";
import { Input, Tab, Tabs } from "nsh/base";
import { useWorkspace } from "../types/contracts";
import { HTTP_METHODS } from "../types/models";
import type { HttpMethod } from "../types/models";
import {
  AppButton,
  DropdownMenu,
  KeyValueTable,
  methodTextColorClass,
  Visible,
} from "./ui";

export function RequestBuilder() {
  const ws = useWorkspace();
  const tab = () => ws.activeTab();
  const draft = () => tab().draft;

  const methodOptions = HTTP_METHODS.map((m) => ({
    value: m,
    label: m,
    labelClass: `font-mono font-bold ${methodTextColorClass(m)}`,
  }));

  return (
    <View
      testID="request-builder"
      class="flex-col flex-1 bg-background p-3 gap-3"
    >
      {/* Method + URL + Send Bar */}
      <View class="flex-row items-center gap-2">
        <DropdownMenu
          triggerTestID="request-method-select"
          optionTestIDPrefix="request-method-opt"
          options={methodOptions}
          value={draft().method}
          onChange={(m) =>
            ws.updateActiveDraft((d) => ({ ...d, method: m as HttpMethod }))
          }
          triggerClass="w-[104px]"
        />
        <Input
          testID="request-url-input"
          value={draft().url}
          placeholder="https://api.example.com/v1/resource"
          autoCapitalize="none"
          autoCorrect={false}
          submitBehavior="submit"
          onChange={({ value }) => ws.setActiveUrl(value)}
          onSubmit={() => {
            void ws.sendActiveRequest();
          }}
          class="flex-1 rounded-(--radius) border border-input bg-card px-3 py-1.5 text-xs font-mono text-foreground"
        />
        {/* Single persistent Send/Cancel button (avoids unmount crash on macOS 13) */}
        <AppButton
          testID="request-send-btn"
          label={tab().loading ? "Cancel" : "Send"}
          variant={tab().loading ? "danger" : "primary"}
          size="md"
          onPress={() => {
            if (tab().loading) {
              ws.cancelActiveRequest();
            } else {
              void ws.sendActiveRequest();
            }
          }}
        />
        <AppButton
          testID="request-save-btn"
          label="Save"
          variant="secondary"
          size="md"
          onPress={() => ws.saveActiveTab()}
        />
      </View>

      {/* Request Config Sub-Tabs */}
      <Tabs
        orientation="horizontal"
        accessibilityLabel="Request sections"
        class="flex-row border-b border-border gap-4"
      >
        <Tab
          testID="req-tab-params"
          selected={tab().activeRequestTab === "params"}
          onPress={() => ws.setActiveRequestSubTab("params")}
          class="pb-2 border-b-2 border-transparent selected:border-primary"
        >
          <Text class="text-xs font-medium text-foreground">Params</Text>
        </Tab>
        <Tab
          testID="req-tab-auth"
          selected={tab().activeRequestTab === "auth"}
          onPress={() => ws.setActiveRequestSubTab("auth")}
          class="pb-2 border-b-2 border-transparent selected:border-primary"
        >
          <Text class="text-xs font-medium text-foreground">Auth</Text>
        </Tab>
        <Tab
          testID="req-tab-headers"
          selected={tab().activeRequestTab === "headers"}
          onPress={() => ws.setActiveRequestSubTab("headers")}
          class="pb-2 border-b-2 border-transparent selected:border-primary"
        >
          <Text class="text-xs font-medium text-foreground">Headers</Text>
        </Tab>
        <Tab
          testID="req-tab-body"
          selected={tab().activeRequestTab === "body"}
          onPress={() => ws.setActiveRequestSubTab("body")}
          class="pb-2 border-b-2 border-transparent selected:border-primary"
        >
          <Text class="text-xs font-medium text-foreground">Body</Text>
        </Tab>
        <Tab
          testID="req-tab-settings"
          selected={tab().activeRequestTab === "settings"}
          onPress={() => ws.setActiveRequestSubTab("settings")}
          class="pb-2 border-b-2 border-transparent selected:border-primary"
        >
          <Text class="text-xs font-medium text-foreground">Settings</Text>
        </Tab>
      </Tabs>

      {/* Active Sub-Tab Body (macOS-13-safe Visible toggles) */}
      <View class="flex-1">
        <Visible when={tab().activeRequestTab === "params"}>
          <KeyValueTable
            rows={draft().params}
            onChange={(rows) => ws.setActiveParams(rows)}
            keyPlaceholder="Parameter"
            valuePlaceholder="Value"
            testIDPrefix="params"
          />
        </Visible>
        <Visible
          when={tab().activeRequestTab !== "params"}
          class="flex-1 items-center justify-center"
        >
          <Text class="text-xs text-muted-foreground">
            {`${tab().activeRequestTab.toUpperCase()} editor`}
          </Text>
        </Visible>
      </View>
    </View>
  );
}
