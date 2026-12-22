/**
 * Settings: app-wide preferences (currently the HTTP engine).
 *
 * A persistent `<Visible>` pane like the scope inspector; options are
 * buttons styled as a segmented control, toggled by class (macOS 13 safe).
 */

import { signal, Text, View } from "nsh";
import { Checkbox } from "nsh/base";
import { Application, isAvailable as isDesktopAvailable } from "nsh/desktop";
import { useNetwork } from "../net";
import { useScheduler } from "../scheduler";
import { useLoadTests } from "../loadtest";
import { Input } from "nsh/base";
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

function Toggle(props: { testID: string; checked: boolean; label: string; disabled?: boolean; onChange: (v: boolean) => void }) {
  return (
    <View class="flex-row items-center gap-2">
      <Checkbox
        testID={props.testID}
        checked={props.checked}
        disabled={props.disabled}
        onChange={({ checked }) => props.onChange(checked)}
        accessibilityLabel={props.label}
        indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary disabled:opacity-40"
        indicator={<Text class={props.checked ? "text-[10px] font-bold text-primary-foreground" : "text-[10px] opacity-0"}>✓</Text>}
      />
      <Text class={props.disabled ? "text-xs text-muted-foreground" : "text-xs text-foreground"}>{props.label}</Text>
    </View>
  );
}

export function SettingsPanel() {
  const ws = useWorkspace();
  const net = useNetwork();
  const scheduler = useScheduler();
  const loads = useLoadTests();
  const launchAtLogin = signal<boolean | null>(null);
  if (isDesktopAvailable) {
    void Application.launchAtLogin()
      .then((on) => launchAtLogin.set(on))
      .catch(() => launchAtLogin.set(null));
  }

  async function setLaunchAtLogin(on: boolean): Promise<void> {
    try {
      await Application.setLaunchAtLogin(on);
      launchAtLogin.set(await Application.launchAtLogin());
    } catch (err) {
      ws.showToast(`Login item not changed: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }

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

      <View testID="settings-load-limits" class="flex-col gap-2 rounded-(--radius) border border-border bg-card p-3">
        <Text class="text-xs font-semibold text-foreground">Load tests</Text>
        <View class="flex-row items-center gap-2">
          <Text class="w-[200px] text-[11px] text-muted-foreground">Most virtual users (up to 10,000)</Text>
          <Input
            testID="settings-load-max-vus"
            value={String(loads.prefs().maxVus)}
            keyboardType="number-pad"
            onChange={({ value }) => {
              const n = Number.parseInt(value, 10);
              if (Number.isFinite(n)) loads.setPrefs({ maxVus: n });
            }}
            class="w-[100px] rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
          />
        </View>
        <View class="flex-row items-center gap-2">
          <Text class="w-[200px] text-[11px] text-muted-foreground">Most iterations per second</Text>
          <Input
            testID="settings-load-max-rps"
            value={String(loads.prefs().maxRps)}
            keyboardType="number-pad"
            onChange={({ value }) => {
              const n = Number.parseInt(value, 10);
              if (Number.isFinite(n)) loads.setPrefs({ maxRps: n });
            }}
            class="w-[100px] rounded border border-input bg-card px-2 py-1 text-xs font-mono text-foreground"
          />
        </View>
        <Text class="text-[10px] text-muted-foreground">
          Load tests run at most 2 hours. Hosts outside this Mac and private networks need your confirmation that you may test them.
        </Text>
      </View>

      <View testID="settings-scheduling" class="flex-col gap-2 rounded-(--radius) border border-border bg-card p-3">
        <Text class="text-xs font-semibold text-foreground">Scheduled tests</Text>
        <Toggle
          testID="settings-keep-running"
          checked={scheduler.prefs().keepRunningInTray}
          label="Keep running in the menu bar after the window closes, while schedules are on"
          onChange={(v) => scheduler.setKeepRunningInTray(v)}
        />
        <Toggle
          testID="settings-launch-at-login"
          checked={launchAtLogin() === true}
          disabled={launchAtLogin() === null}
          label={launchAtLogin() === null ? "Open at login (not available in this build)" : "Open Rustman when you log in"}
          onChange={(v) => void setLaunchAtLogin(v)}
        />
        <View class="flex-row items-center gap-2">
          <AppButton
            testID="settings-pause-schedules"
            label={scheduler.prefs().paused ? "Resume All Schedules" : "Pause All Schedules"}
            variant="secondary"
            size="sm"
            onPress={() => scheduler.setPaused(!scheduler.prefs().paused)}
          />
          <Text class="text-[11px] text-muted-foreground">
            {`${scheduler.schedules().filter((s) => s.enabled).length} of ${scheduler.schedules().length} schedules on${scheduler.prefs().paused ? " · paused" : ""}`}
          </Text>
        </View>
      </View>
    </View>
  );
}
