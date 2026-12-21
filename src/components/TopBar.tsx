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
import appIcon from "../../assets/icon.png";
import { useWorkspace } from "../types/contracts";
import type { EnvVariable } from "../types/models";
import { isWebSocketDraft } from "../types/models";
import { useUpdater } from "../updater";
import { AppButton, DropdownMenu } from "./ui";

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
  const previewOpen = signal(false);
  const previewTriggerRef = signal<ViewRef | null>(null);

  const envOptions = () => [
    { value: NO_ENV_VALUE, label: "No Environment", labelClass: "text-muted-foreground" },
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
      ws.showToast("cURL export is only supported for HTTP requests", "info");
      return;
    }
    const curl = ws.exportActiveRequestAsCurl();
    const tabName = ws.activeTab().draft.name || "request";
    ws.openExportModal({
      title: "Export Request as cURL",
      format: "curl",
      content: curl,
      suggestedFilename: `${sanitizeSlug(tabName)}.sh`,
    });
  }

  function handleManageEnvironments() {
    previewOpen.set(false);
    ws.setSidebarSection("environments");
  }

  return (
    <View
      testID="top-bar"
      class="flex-row items-center justify-between h-11 px-3 border-b border-border bg-sidebar"
    >
      {/* Left: Brand & Import/Export actions */}
      <View class="flex-row items-center gap-2.5">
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
          label="Import"
          variant="secondary"
          size="xs"
          onPress={() => ws.openImportModal("curl")}
        />

        <AppButton
          testID="topbar-migrate-btn"
          label="Migrate"
          variant="secondary"
          size="xs"
          onPress={() => ws.openMigrationWizard()}
        />

        <AppButton
          testID="topbar-export-curl-btn"
          label="Export cURL"
          variant="ghost"
          size="xs"
          onPress={handleExportCurl}
        />
      </View>

      {/* Right: Environment Selector + Quick Preview Popover + Theme Toggle */}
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
            placeholder="No Environment"
            triggerClass="min-w-[156px]"
            align="end"
          />

          {/* Quick Env Variables Preview Popover Trigger */}
          <View ref={(node) => previewTriggerRef.set(node)}>
            <Button
              testID="topbar-env-preview-btn"
              accessibilityLabel="Preview active environment variables"
              tooltip="Preview active environment variables"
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
                      {activeEnv()?.name ?? "No Active Environment"}
                    </Text>
                    <Text class="text-[10px] text-muted-foreground">
                      {activeEnv()
                        ? `${enabledVarCount()} enabled of ${activeVarList().length} variable${activeVarList().length === 1 ? "" : "s"}`
                        : "Select an environment to interpolate {{variables}}"}
                    </Text>
                  </View>
                  <Button
                    testID="topbar-env-preview-close"
                    accessibilityLabel="Close environment preview"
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
                      ? "No variables defined in this environment yet."
                      : "No active environment selected."}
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
                    Variable
                  </Text>
                  <Text class="flex-1 text-[10px] font-semibold uppercase text-muted-foreground">
                    Value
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
                      return v.value || "(empty)";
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
                          {item()?.key ? `{{${item()!.key}}}` : "(unnamed)"}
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
                    {`+${extraVarCount()} more variable${extraVarCount() === 1 ? "" : "s"} — open Envs to view all`}
                  </Text>
                </View>

                {/* Popover footer */}
                <View class="flex-row items-center justify-end border-t border-border pt-2">
                  <AppButton
                    testID="topbar-env-preview-manage-btn"
                    label="Manage Environments"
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
          label="Cookies"
          variant="ghost"
          size="xs"
          onPress={() => ws.openMainView({ kind: "cookies" })}
        />

        <AppButton
          testID="topbar-database-btn"
          label="Storage"
          variant="ghost"
          size="xs"
          onPress={() => ws.openDatabaseModal()}
        />

        <AppButton
          testID="topbar-settings-btn"
          label="Settings"
          variant="ghost"
          size="xs"
          onPress={() => ws.openMainView({ kind: "settings" })}
        />

        <Button
          testID="topbar-update-btn"
          accessibilityLabel="Software Updates"
          tooltip="Check for updates and switch Stable / Beta channel"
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
                ? "Update Ready"
                : "Update"
              : "Updates"}
          </Text>
        </Button>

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
