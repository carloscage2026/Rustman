/**
 * TopBar — Rustman application header bar.
 *
 * Features:
 * - Rustman brand badge
 * - Import (cURL / Postman v2.1) trigger
 * - Export active request as cURL shortcut
 * - Active Environment dropdown selector + quick variables preview popover
 * - Dark / Light theme toggle
 *
 * macOS 13.7.8 safety:
 * - No `<If>` unmounts on interactive toggles; uses `class="hidden"`.
 * - No `<Scroll>` or `<List>` inside the toggleable env preview `<Overlay>`.
 * - No CSS `transition-*` / `animate-*`.
 */

import { colorScheme, Image, Overlay, platform, setColorScheme, signal, Text, View } from "nsh";
import type { ViewRef } from "nsh";
import { Button } from "nsh/base";
import { Menu } from "nsh/desktop";
import appIcon from "../../assets/icon.png";
import { shortcutLabel, useI18n } from "../i18n";
import { useWorkspace } from "../types/contracts";
import type { EnvVariable } from "../types/models";
import { isWebSocketDraft } from "../types/models";
import { useUpdater } from "../updater";
import { AppButton, DropdownMenu, TextTooltip } from "./ui";

const NO_ENV_VALUE = "__none__";
const MAX_PREVIEW_SLOTS = 10;
const PREVIEW_SLOT_INDICES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

function supportsNativeImageView(): boolean {
  if (platform.os !== "macos") return true;
  const major = Number.parseInt(platform.version.split(".")[0] ?? "", 10);
  // NSH 0.8.1's macOS <Image> calls NSView.displayLinkWithTarget:selector: (macOS 14+ API).
  // Allow macOS 14+ and headless test hosts (version "0.0" / empty), while keeping macOS 13.x crash-free.
  return Number.isNaN(major) || major === 0 || major >= 14;
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "request";
}

export function TopBar() {
  const ws = useWorkspace();
  const updater = useUpdater();
  const i18n = useI18n();
  const { t } = i18n;
  const sidebarToggleLabel = () =>
    t(ws.sidebarCollapsed() ? "topbar.expandSidebar" : "topbar.collapseSidebar", {
      keys: shortcutLabel("mod+b"),
    });
  const previewOpen = signal(false);
  const previewTriggerRef = signal<ViewRef | null>(null);

  const envOptions = () => [
    { value: NO_ENV_VALUE, label: t("topbar.noEnvironment"), labelClass: "text-muted-foreground" },
    ...ws.environments().map((e) => ({
      value: e.id,
      label: e.name,
    })),
  ];

  const activeEnv = () => ws.activeEnvironment();

  const activeVarList = (): EnvVariable[] => activeEnv()?.variables ?? [];

  const enabledVarCount = (): number =>
    activeVarList().filter((v) => v.enabled && v.key.trim().length > 0).length;

  const extraVarCount = (): number =>
    Math.max(0, activeVarList().length - MAX_PREVIEW_SLOTS);

  function handleExportCurl() {
    if (isWebSocketDraft(ws.activeTab().draft)) {
      ws.showToast(t("topbar.curlWsUnsupported"), "info");
      return;
    }
    const curl = ws.exportActiveRequestAsCurl();
    const tabName = ws.activeTab().draft.name || "request";
    ws.openExportModal({
      title: t("topbar.exportCurlTitle"),
      format: "curl",
      content: curl,
      suggestedFilename: `${sanitizeSlug(tabName)}.sh`,
    });
  }

  function handleManageEnvironments() {
    previewOpen.set(false);
    ws.setSidebarCollapsed(false);
    ws.setSidebarSection("environments");
  }

  return (
    <View
      testID="top-bar"
      class="flex-row items-center justify-between h-11 px-3 border-b border-border bg-sidebar"
    >
      {/* Left: Sidebar Toggle, Brand & Import/Export actions */}
      <View class="flex-row items-center gap-2">
        <Button
          testID="topbar-sidebar-toggle-btn"
          accessibilityLabel={sidebarToggleLabel()}
          tooltip={<TextTooltip text={sidebarToggleLabel()} />}
          selected={!ws.sidebarCollapsed()}
          onPress={() => ws.toggleSidebarCollapsed()}
          class={`w-7 h-7 items-center justify-center rounded-(--radius) border hover:bg-accent ${
            ws.sidebarCollapsed()
              ? "border-primary/50 bg-primary/10"
              : "border-border bg-secondary"
          }`}
        >
          <Text
            class={`text-xs font-mono font-bold ${
              ws.sidebarCollapsed() ? "text-primary" : "text-foreground"
            }`}
          >
            {ws.sidebarCollapsed() ? "»" : "«"}
          </Text>
        </Button>

        <View class="flex-row items-center gap-2">
          {supportsNativeImageView() ? (
            <Image
              testID="topbar-app-icon"
              src={appIcon}
              fadeDuration={0}
              class="w-6 h-6 rounded-(--radius)"
            />
          ) : (
            <View
              testID="topbar-app-icon"
              class="w-6 h-6 rounded-(--radius) bg-[#12151c] border border-primary/50 items-center justify-center"
            >
              <Text class="text-xs font-bold text-primary">R</Text>
            </View>
          )}
          <Text class="text-sm font-bold text-foreground">Rustman</Text>
          <View class="rounded bg-primary/15 border border-primary/30 px-1.5 py-0.5">
            <Text class="text-[10px] font-mono font-semibold text-primary">
              API
            </Text>
          </View>
        </View>

        <View class="w-px h-5 bg-border mx-1" />

        <AppButton
          testID="topbar-import-btn"
          label={t("topbar.import")}
          variant="secondary"
          size="xs"
          onPress={() => ws.openImportModal("curl")}
        />

        <AppButton
          testID="topbar-migrate-btn"
          label={t("topbar.migrate")}
          variant="secondary"
          size="xs"
          onPress={() => ws.openMigrationWizard()}
        />

        <AppButton
          testID="topbar-export-curl-btn"
          label={t("topbar.exportCurl")}
          variant="ghost"
          size="xs"
          onPress={handleExportCurl}
        />
      </View>

      {/* Right: Environment Selector + Quick Preview Popover + Theme/Language Toggle */}
      <View class="flex-row items-center gap-2">
        <View class="flex-row items-center gap-1.5">
          <View
            class={
              activeEnv()
                ? "w-2 h-2 rounded-full bg-emerald-400"
                : "w-2 h-2 rounded-full bg-muted-foreground/40"
            }
          />
          <DropdownMenu
            triggerTestID="topbar-env-select"
            optionTestIDPrefix="topbar-env-opt"
            options={envOptions()}
            value={ws.activeEnvId() ?? NO_ENV_VALUE}
            onChange={(val) =>
              ws.setActiveEnvId(val === NO_ENV_VALUE ? null : val)
            }
            placeholder={t("topbar.noEnvironment")}
            triggerClass="min-w-[148px]"
            align="end"
          />

          {/* Quick Env Variables Preview Popover Trigger */}
          <View ref={(node) => previewTriggerRef.set(node)}>
            <Button
              testID="topbar-env-preview-btn"
              accessibilityLabel={t("topbar.envPreviewTooltip")}
              tooltip={<TextTooltip text={t("topbar.envPreviewTooltip")} />}
              expanded={previewOpen()}
              hasPopup
              onPress={() => previewOpen.update((v) => !v)}
              class={`flex-row items-center gap-1 rounded-(--radius) border px-2 py-1.5 hover:bg-accent ${
                previewOpen()
                  ? "border-primary bg-accent"
                  : "border-border bg-secondary"
              }`}
            >
              <Text class="text-[11px] font-mono font-semibold text-foreground">
                {"{}"}
              </Text>
              <Text class="text-[11px] font-medium text-muted-foreground">
                {activeEnv() ? String(enabledVarCount()) : "0"}
              </Text>
            </Button>

            {/* macOS-13-safe anchored Overlay with fixed slots (NO <Scroll>, NO <If>) */}
            <Overlay
              anchor={previewTriggerRef()}
              placement="bottom"
              align="end"
              offset={6}
              margin={8}
              // Hidden while closed: let right clicks reach context menus (see DropdownMenu).
              closing={!previewOpen()}
              onPressOutside={() => {
                if (previewOpen()) previewOpen.set(false);
              }}
              onCancel={() => {
                if (previewOpen()) previewOpen.set(false);
              }}
              class={
                previewOpen()
                  ? "w-[340px] rounded-(--radius) border border-border bg-popover p-3 gap-2.5"
                  : "hidden"
              }
            >
              <View
                testID="topbar-env-preview-popover"
                class="flex-col gap-2"
              >
                {/* Popover header */}
                <View class="flex-row items-center justify-between border-b border-border pb-2">
                  <View class="flex-col gap-0.5 flex-1">
                    <Text class="text-xs font-semibold text-popover-foreground line-clamp-1">
                      {activeEnv()?.name ?? t("topbar.noActiveEnvironment")}
                    </Text>
                    <Text class="text-[10px] text-muted-foreground">
                      {activeEnv()
                        ? t(
                            activeVarList().length === 1
                              ? "topbar.envPreviewCountOne"
                              : "topbar.envPreviewCountMany",
                            {
                              enabled: enabledVarCount(),
                              total: activeVarList().length,
                            },
                          )
                        : t("topbar.envPreviewInterpolate")}
                    </Text>
                  </View>
                  <Button
                    testID="topbar-env-preview-close"
                    accessibilityLabel={t("topbar.envPreviewClose")}
                    onPress={() => previewOpen.set(false)}
                    class="w-6 h-6 items-center justify-center rounded hover:bg-accent"
                  >
                    <Text class="text-xs text-muted-foreground">×</Text>
                  </Button>
                </View>

                {/* Empty / No environment state */}
                <View
                  class={
                    activeVarList().length === 0
                      ? "py-3 px-2 rounded bg-muted/40 items-center"
                      : "hidden"
                  }
                >
                  <Text class="text-xs text-muted-foreground text-center">
                    {activeEnv()
                      ? t("topbar.envPreviewEmpty")
                      : t("topbar.envPreviewNone")}
                  </Text>
                </View>

                {/* Column labels */}
                <View
                  class={
                    activeVarList().length > 0
                      ? "flex-row items-center gap-2 px-1.5"
                      : "hidden"
                  }
                >
                  <Text class="flex-1 text-[10px] font-semibold uppercase text-muted-foreground">
                    {t("topbar.variable")}
                  </Text>
                  <Text class="flex-1 text-[10px] font-semibold uppercase text-muted-foreground">
                    {t("common.value")}
                  </Text>
                </View>

                {/* Fixed preview slots — zero view teardown on env switch */}
                <View
                  class={
                    activeVarList().length > 0 ? "flex-col gap-1" : "hidden"
                  }
                >
                  {PREVIEW_SLOT_INDICES.map((slotIdx) => {
                    const item = () => activeVarList()[slotIdx] ?? null;
                    const displayValue = () => {
                      const v = item();
                      if (!v) return "";
                      if (v.secret) return "••••••••";
                      return v.value || t("common.empty");
                    };
                    return (
                      <View
                        class={
                          item()
                            ? `flex-row items-center gap-2 rounded px-1.5 py-1 bg-card/80 border border-border/60 ${
                                item()?.enabled ? "" : "opacity-45"
                              }`
                            : "hidden"
                        }
                      >
                        <Text class="flex-1 text-[11px] font-mono font-medium text-amber-400 line-clamp-1">
                          {item()?.key ? `{{${item()!.key}}}` : t("common.unnamed")}
                        </Text>
                        <Text class="flex-1 text-[11px] font-mono text-popover-foreground line-clamp-1">
                          {displayValue()}
                        </Text>
                      </View>
                    );
                  })}
                </View>

                {/* Overflow notice when > MAX_PREVIEW_SLOTS */}
                <View class={extraVarCount() > 0 ? "px-1" : "hidden"}>
                  <Text class="text-[10px] text-muted-foreground">
                    {t(
                      extraVarCount() === 1
                        ? "topbar.envPreviewMoreOne"
                        : "topbar.envPreviewMoreMany",
                      { count: extraVarCount() },
                    )}
                  </Text>
                </View>

                {/* Popover footer */}
                <View class="flex-row items-center justify-end border-t border-border pt-2">
                  <AppButton
                    testID="topbar-env-preview-manage-btn"
                    label={t("topbar.manageEnvironments")}
                    variant="secondary"
                    size="xs"
                    onPress={handleManageEnvironments}
                  />
                </View>
              </View>
            </Overlay>
          </View>
        </View>

        <View class="w-px h-5 bg-border mx-0.5" />

        <AppButton
          testID="topbar-cookies-btn"
          label={t("topbar.cookies")}
          variant="ghost"
          size="xs"
          onPress={() => ws.openMainView({ kind: "cookies" })}
        />

        <AppButton
          testID="topbar-database-btn"
          label={t("topbar.storage")}
          variant="ghost"
          size="xs"
          onPress={() => ws.openDatabaseModal()}
        />

        <AppButton
          testID="topbar-settings-btn"
          label={t("topbar.settings")}
          variant="ghost"
          size="xs"
          onPress={() => ws.openMainView({ kind: "settings" })}
        />

        <Button
          testID="topbar-update-btn"
          accessibilityLabel={t("topbar.softwareUpdates")}
          tooltip={<TextTooltip text={t("topbar.updatesTooltip")} />}
          onPress={() => updater.openModal()}
          class={`flex-row items-center gap-1.5 rounded-(--radius) border px-2 py-1 hover:bg-accent ${
            updater.hasActionableUpdate()
              ? "border-primary/60 bg-primary/15"
              : "border-transparent bg-transparent"
          }`}
        >
          <View
            testID="topbar-update-dot"
            class={
              updater.hasActionableUpdate()
                ? "w-1.5 h-1.5 rounded-full bg-primary"
                : updater.channel() === "beta"
                  ? "w-1.5 h-1.5 rounded-full bg-amber-400"
                  : "hidden"
            }
          />
          <Text
            class={`text-[11px] font-medium ${
              updater.hasActionableUpdate()
                ? "text-primary font-semibold"
                : "text-muted-foreground"
            }`}
          >
            {updater.hasActionableUpdate()
              ? updater.status() === "scheduled-on-quit"
                ? t("topbar.updateReady")
                : t("topbar.update")
              : t("topbar.updates")}
          </Text>
        </Button>

        <AppButton
          testID="topbar-locale-btn"
          label={(() => {
            const locales = i18n.supportedLocales();
            if (locales.length === 2) {
              const target = locales.find((item) => item.code !== i18n.locale()) ?? locales[0];
              return target.shortLabel;
            }
            return i18n.currentLocaleMeta().shortLabel;
          })()}
          accessibilityLabel={t("topbar.switchLanguage")}
          variant="ghost"
          size="xs"
          onPress={() => {
            const locales = i18n.supportedLocales();
            if (locales.length <= 2) {
              i18n.cycleLocale();
              return;
            }
            void Menu.popup(
              locales.map((item) => ({
                label: item.nativeName,
                checked: item.code === i18n.locale(),
                onSelect: () => i18n.setLocale(item.code),
              })),
            );
          }}
        />

        <AppButton
          testID="topbar-theme-btn"
          label={colorScheme() === "dark" ? t("topbar.themeLight") : t("topbar.themeDark")}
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
