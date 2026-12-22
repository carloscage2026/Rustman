/**
 * Settings: app-wide preferences (language, HTTP engine, load tests, scheduled tests).
 *
 * A persistent `<Visible>` pane like the scope inspector; options are
 * buttons styled as a segmented control, toggled by class (macOS 13 safe).
 */

import { Scroll, signal, Text, View } from "nsh";
import { Checkbox, Input } from "nsh/base";
import { Application, isAvailable as isDesktopAvailable } from "nsh/desktop";
import { useI18n } from "../i18n";
import type { TranslationKey } from "../i18n";
import { useLoadTests } from "../loadtest";
import { useNetwork } from "../net";
import type { HttpEnginePreference } from "../net";
import { useScheduler } from "../scheduler";
import { useWorkspace } from "../types/contracts";
import { AppButton } from "./ui";

const ENGINE_OPTIONS: {
  value: HttpEnginePreference;
  labelKey: TranslationKey;
  detailKey: TranslationKey;
}[] = [
  {
    value: "auto",
    labelKey: "settings.httpEngine.auto",
    detailKey: "settings.httpEngine.autoDetail",
  },
  {
    value: "native",
    labelKey: "settings.httpEngine.native",
    detailKey: "settings.httpEngine.nativeDetail",
  },
  {
    value: "system",
    labelKey: "settings.httpEngine.system",
    detailKey: "settings.httpEngine.systemDetail",
  },
];

function Toggle(props: {
  testID: string;
  checked: boolean;
  label: string;
  disabled?: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <View class="flex-row items-center gap-2">
      <Checkbox
        testID={props.testID}
        checked={props.checked}
        disabled={props.disabled}
        onChange={({ checked }) => props.onChange(checked)}
        accessibilityLabel={props.label}
        indicatorClass="w-4 h-4 rounded border border-input bg-card items-center justify-center checked:bg-primary checked:border-primary disabled:opacity-40"
        indicator={
          <Text
            class={
              props.checked
                ? "text-[10px] font-bold text-primary-foreground"
                : "text-[10px] opacity-0"
            }
          >
            ✓
          </Text>
        }
      />
      <Text
        class={
          props.disabled
            ? "text-xs text-muted-foreground"
            : "text-xs text-foreground"
        }
      >
        {props.label}
      </Text>
    </View>
  );
}

export function SettingsPanel() {
  const ws = useWorkspace();
  const net = useNetwork();
  const scheduler = useScheduler();
  const loads = useLoadTests();
  const i18n = useI18n();
  const { t } = i18n;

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
      const msg = err instanceof Error ? err.message : String(err);
      ws.showToast(
        t("settings.loginItemNotChangedMsg", { msg }),
        "error",
      );
    }
  }

  return (
    <Scroll testID="settings-panel" bounces={false} class="flex-1 bg-background" contentClass="flex-col gap-4 p-4">
      <View class="flex-row items-start justify-between gap-3">
        <View class="flex-col flex-1 gap-1">
          <Text class="text-sm font-bold text-foreground">{t("settings.title")}</Text>
          <Text class="text-[11px] text-muted-foreground">
            {t("settings.subtitle")}
          </Text>
        </View>
        <AppButton
          testID="settings-back-btn"
          label={t("common.backToRequest")}
          variant="secondary"
          size="sm"
          onPress={() => ws.showRequestView()}
        />
      </View>

      {/* Language selector */}
      <View
        testID="settings-language"
        class="flex-col gap-2 rounded-(--radius) border border-border bg-card p-3"
      >
        <Text class="text-xs font-semibold text-foreground">
          {t("settings.language.title")}
        </Text>
        <View class="flex-row items-center gap-2">
          {i18n.supportedLocales().map((option) => (
            <AppButton
              testID={`settings-locale-${option.code}`}
              label={option.nativeName}
              variant={i18n.locale() === option.code ? "primary" : "secondary"}
              size="sm"
              onPress={() => i18n.setLocale(option.code)}
            />
          ))}
        </View>
        <Text class="text-[11px] text-muted-foreground">
          {t("settings.language.detail")}
        </Text>
      </View>

      <View class="flex-col gap-2 rounded-(--radius) border border-border bg-card p-3">
        <Text class="text-xs font-semibold text-foreground">
          {t("settings.httpEngine.title")}
        </Text>
        <View class="flex-row items-center gap-2">
          {ENGINE_OPTIONS.map((option) => (
            <AppButton
              testID={`settings-engine-${option.value}`}
              label={t(option.labelKey)}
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
              {`${t(option.labelKey)}: ${t(option.detailKey)}`}
            </Text>
          ))}
        </View>
        <Text testID="settings-engine-current" class="text-[11px] font-mono text-foreground">
          {net.engine() === "native"
            ? t("settings.httpEngine.currentNative")
            : net.nativeAvailable()
              ? t("settings.httpEngine.currentSystem")
              : t("settings.httpEngine.currentSystemUnavailable")}
        </Text>
      </View>

      <View testID="settings-load-limits" class="flex-col gap-2 rounded-(--radius) border border-border bg-card p-3">
        <Text class="text-xs font-semibold text-foreground">
          {t("settings.loadTests.title")}
        </Text>
        <View class="flex-row items-center gap-2">
          <Text class="w-[220px] text-[11px] text-muted-foreground">
            {t("settings.loadTests.maxVus")}
          </Text>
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
          <Text class="w-[220px] text-[11px] text-muted-foreground">
            {t("settings.loadTests.maxRps")}
          </Text>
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
          {t("settings.loadTests.note")}
        </Text>
      </View>

      <View testID="settings-scheduling" class="flex-col gap-2 rounded-(--radius) border border-border bg-card p-3">
        <Text class="text-xs font-semibold text-foreground">
          {t("settings.scheduling.title")}
        </Text>
        <Toggle
          testID="settings-keep-running"
          checked={scheduler.prefs().keepRunningInTray}
          label={t("settings.scheduling.keepRunning")}
          onChange={(v) => scheduler.setKeepRunningInTray(v)}
        />
        <Toggle
          testID="settings-launch-at-login"
          checked={launchAtLogin() === true}
          disabled={launchAtLogin() === null}
          label={
            launchAtLogin() === null
              ? t("settings.scheduling.launchAtLoginUnavailable")
              : t("settings.scheduling.launchAtLogin")
          }
          onChange={(v) => void setLaunchAtLogin(v)}
        />
        <View class="flex-row items-center gap-2">
          <AppButton
            testID="settings-pause-schedules"
            label={
              scheduler.prefs().paused
                ? t("settings.scheduling.resumeAll")
                : t("settings.scheduling.pauseAll")
            }
            variant="secondary"
            size="sm"
            onPress={() => scheduler.setPaused(!scheduler.prefs().paused)}
          />
          <Text class="text-[11px] text-muted-foreground">
            {`${t("settings.scheduling.summary", {
              enabled: scheduler.schedules().filter((s) => s.enabled).length,
              total: scheduler.schedules().length,
            })}${scheduler.prefs().paused ? t("settings.scheduling.pausedSuffix") : ""}`}
          </Text>
        </View>
      </View>
    </Scroll>
  );
}
