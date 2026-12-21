/**
 * Settings: app-wide preferences (currently the HTTP engine).
 *
 * A persistent `<Visible>` pane like the scope inspector; options are
 * buttons styled as a segmented control, toggled by class (macOS 13 safe).
 */

import { Text, View } from "nsh";
import { useNetwork } from "../net";
import type { HttpEnginePreference } from "../net";
import { useWorkspace } from "../types/contracts";
import { AppButton } from "./ui";

const ENGINE_OPTIONS: { value: HttpEnginePreference; label: string; detail: string }[] = [
  {
    value: "auto",
    label: "Automatic",
    detail: "Rustman's engine in the app; the system stack where the engine is unavailable.",
  },
  {
    value: "native",
    label: "Rustman engine",
    detail: "Same behavior on every OS, its own cookie jar (see Cookies), timing breakdown. HTTP/1.1 and HTTP/2.",
  },
  {
    value: "system",
    label: "System network stack",
    detail: "The OS networking (NSURLSession on macOS): system cookies and HTTP/3, no timing breakdown.",
  },
];

export function SettingsPanel() {
  const ws = useWorkspace();
  const net = useNetwork();

  return (
    <View testID="settings-panel" class="flex-col flex-1 gap-4 p-4 bg-background">
      <View class="flex-row items-start justify-between gap-3">
        <View class="flex-col flex-1 gap-1">
          <Text class="text-sm font-bold text-foreground">Settings</Text>
          <Text class="text-[11px] text-muted-foreground">
            Preferences that apply to the whole workspace.
          </Text>
        </View>
        <AppButton
          testID="settings-back-btn"
          label="← Back to Request"
          variant="secondary"
          size="sm"
          onPress={() => ws.showRequestView()}
        />
      </View>

      <View class="flex-col gap-2 rounded-(--radius) border border-border bg-card p-3">
        <Text class="text-xs font-semibold text-foreground">HTTP engine</Text>
        <View class="flex-row items-center gap-2">
          {ENGINE_OPTIONS.map((option) => (
            <AppButton
              testID={`settings-engine-${option.value}`}
              label={option.label}
              variant={net.enginePreference() === option.value ? "primary" : "secondary"}
              size="sm"
              disabled={option.value === "native" && !net.nativeAvailable()}
              onPress={() => net.setEnginePreference(option.value)}
            />
          ))}
        </View>
        <View class="flex-col gap-1">
          {ENGINE_OPTIONS.map((option) => (
            <Text class="text-[11px] text-muted-foreground">
              {`${option.label}: ${option.detail}`}
            </Text>
          ))}
        </View>
        <Text testID="settings-engine-current" class="text-[11px] font-mono text-foreground">
          {net.engine() === "native"
            ? "Requests now use Rustman's HTTP engine."
            : net.nativeAvailable()
              ? "Requests now use the system network stack."
              : "Requests use the system network stack (Rustman's engine is not available in this build)."}
        </Text>
      </View>
    </View>
  );
}
