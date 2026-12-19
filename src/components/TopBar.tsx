/**
 * TopBar component stub.
 * Owned by `chrome-sidebar-ui-builder` in Phase 2.
 */

import { colorScheme, setColorScheme, Text, View } from "nsh";
import { useWorkspace } from "../types/contracts";
import { AppButton, DropdownMenu } from "./ui";

export function TopBar() {
  const ws = useWorkspace();

  const envOptions = () => [
    { value: "", label: "No Environment" },
    ...ws.environments().map((e) => ({ value: e.id, label: e.name })),
  ];

  return (
    <View
      testID="top-bar"
      class="flex-row items-center justify-between h-11 px-3 border-b border-border bg-sidebar"
    >
      <View class="flex-row items-center gap-3">
        <View class="flex-row items-center gap-2">
          <View class="w-6 h-6 rounded-(--radius) bg-primary items-center justify-center">
            <Text class="text-xs font-bold text-primary-foreground">R</Text>
          </View>
          <Text class="text-sm font-bold text-foreground">Rustman</Text>
        </View>
        <AppButton
          testID="topbar-import-btn"
          label="Import"
          variant="secondary"
          size="xs"
          onPress={() => ws.openImportModal("curl")}
        />
      </View>

      <View class="flex-row items-center gap-2">
        <DropdownMenu
          triggerTestID="topbar-env-select"
          options={envOptions()}
          value={ws.activeEnvId() ?? ""}
          onChange={(val) => ws.setActiveEnvId(val || null)}
          placeholder="No Environment"
          triggerClass="min-w-[150px]"
          align="end"
        />
        <AppButton
          testID="topbar-theme-btn"
          label={colorScheme() === "dark" ? "Light" : "Dark"}
          variant="ghost"
          size="xs"
          onPress={() =>
            setColorScheme(colorScheme() === "dark" ? "light" : "dark")
          }
        />
      </View>
    </View>
  );
}
