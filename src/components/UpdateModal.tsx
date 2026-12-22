/**
 * UpdateModal — In-app Software Update dialog supporting Stable & Beta channels.
 *
 * macOS 13.7.8 Ventura safety:
 * - Built on `<ModalDialog>` from `./ui` (never `<Dialog>`).
 * - Zero `<If>` unmounts on interactive toggles (`class="hidden"` / `<Visible>`).
 * - Zero `<Scroll>` or `<List>` inside `<Overlay>` (uses readonly multiline `<Input>` for notes).
 * - Zero CSS `transition-*` / `animate-*`.
 */

import { Text, View } from "nsh";
import { Button, Checkbox, Input } from "nsh/base";
import {
  formatDownloadBytes,
  isPrereleaseVersion,
  useUpdater,
} from "../updater";
import { useI18n } from "../i18n";
import { AppButton, ModalDialog } from "./ui";

function formatCheckedTime(ts: number | null): string {
  if (!ts) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function UpdateModal() {
  const updater = useUpdater();
  const { t } = useI18n();

  const status = () => updater.status();
  const update = () => updater.availableUpdate();
  const progress = () => updater.downloadProgress();
  const channel = () => updater.channel();
  const shell = () => updater.shell();
  const busy = () => updater.busy();

  const showUpdateCard = () => {
    const st = status();
    return (
      update() !== null &&
      (st === "available" ||
        st === "downloading" ||
        st === "downloaded" ||
        st === "scheduled-on-quit" ||
        st === "installing")
    );
  };

  const progressPercent = () => {
    const p = progress();
    if (!p) return 0;
    if (p.percent !== null) return p.percent;
    return status() === "downloaded" ? 100 : 15;
  };

  const progressText = () => {
    const p = progress();
    if (!p) return "";
    if (p.total !== null) {
      return `${formatDownloadBytes(p.received)} / ${formatDownloadBytes(p.total)} (${p.percent ?? 0}%)`;
    }
    return `Downloaded ${formatDownloadBytes(p.received)}`;
  };

  const buildLabel = () => {
    const s = shell();
    if (!s.version) {
      return `Development Build · NSH ${s.nshVersion}`;
    }
    const buildPart = s.build !== null && s.build !== undefined ? ` (build ${s.build})` : "";
    return `v${s.version}${buildPart} · NSH ${s.nshVersion}`;
  };

  const releaseNotesText = () => {
    const notes = update()?.notes?.trim();
    return notes && notes.length > 0
      ? notes
      : t("update.noReleaseNotesProvidedForThis");
  };

  return (
    <ModalDialog
      testID="update-dialog"
      open={updater.modalOpen()}
      onClose={() => updater.closeModal()}
      title={t("topbar.softwareUpdates")}
      widthClass="w-[540px]"
    >
      {/* Current Version & Channel Summary */}
      <View class="flex-row items-center justify-between rounded border border-border bg-background/60 px-3 py-2.5 gap-2">
        <View class="flex-col gap-0.5 flex-1">
          <Text class="text-xs font-semibold text-foreground">
            Rustman
          </Text>
          <Text
            testID="update-current-version"
            class="text-[11px] font-mono text-muted-foreground"
          >
            {buildLabel()}
          </Text>
        </View>
        <View
          testID="update-active-channel-badge"
          class={
            channel() === "beta"
              ? "rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5"
              : "rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5"
          }
        >
          <Text
            class={
              channel() === "beta"
                ? "text-[10px] font-mono font-semibold text-amber-400 uppercase"
                : "text-[10px] font-mono font-semibold text-emerald-400 uppercase"
            }
          >
            {channel() === "beta" ? t("update.betaChannel") : t("update.stableChannel")}
          </Text>
        </View>
      </View>

      {/* Release Channel Selector */}
      <View class="flex-col gap-1.5">
        <Text class="text-xs font-medium text-foreground">
          {t("update.releaseChannel")}
        </Text>
        <View class="flex-row items-center gap-2">
          <Button
            testID="update-channel-stable"
            disabled={busy()}
            selected={channel() === "stable"}
            onPress={() => updater.setChannel("stable")}
            class={`flex-1 flex-col items-start gap-0.5 rounded-(--radius) border px-3 py-2 disabled:opacity-45 ${
              channel() === "stable"
                ? "border-primary bg-primary/10"
                : "border-border bg-secondary/40 hover:bg-accent"
            }`}
          >
            <Text
              class={`text-xs font-semibold ${
                channel() === "stable" ? "text-primary" : "text-foreground"
              }`}
            >
              {t("update.stable")}
            </Text>
            <Text class="text-[10px] text-muted-foreground">
              {t("update.verifiedProductionReleases")}
            </Text>
          </Button>

          <Button
            testID="update-channel-beta"
            disabled={busy()}
            selected={channel() === "beta"}
            onPress={() => updater.setChannel("beta")}
            class={`flex-1 flex-col items-start gap-0.5 rounded-(--radius) border px-3 py-2 disabled:opacity-45 ${
              channel() === "beta"
                ? "border-amber-500 bg-amber-500/10"
                : "border-border bg-secondary/40 hover:bg-accent"
            }`}
          >
            <Text
              class={`text-xs font-semibold ${
                channel() === "beta" ? "text-amber-400" : "text-foreground"
              }`}
            >
              {t("update.beta")}
            </Text>
            <Text class="text-[10px] text-muted-foreground">
              {t("update.earlyAccessBuildsUpcomingFeatures")}
            </Text>
          </Button>
        </View>
        <Text class="text-[10px] text-muted-foreground">
          {channel() === "beta"
            ? t("update.switchingBackToStableLaterWill")
            : t("update.onlySignedVerifiedStableReleasesFrom")}
        </Text>
      </View>

      {/* Startup Auto-Check Preference */}
      <View class="flex-row items-center gap-2 pt-0.5">
        <Checkbox
          testID="update-autocheck-checkbox"
          checked={updater.autoCheckOnStartup()}
          onChange={({ checked }) => updater.setAutoCheckOnStartup(checked)}
          accessibilityLabel={t("update.automaticallyCheckForUpdatesOnStartup")}
          indicatorClass="w-4 h-4 rounded border border-input bg-background items-center justify-center checked:bg-primary checked:border-primary"
          indicator={
            <Text
              class={
                updater.autoCheckOnStartup()
                  ? "text-[10px] font-bold text-primary-foreground"
                  : "text-[10px] opacity-0"
              }
            >
              ✓
            </Text>
          }
        />
        <Text class="text-xs text-foreground">
          {t("update.automaticallyCheckForUpdatesOnStartup")}
        </Text>
      </View>

      {/* Status: Checking */}
      <View
        testID="update-status-checking"
        class={
          status() === "checking"
            ? "rounded border border-border bg-muted/40 px-3 py-3"
            : "hidden"
        }
      >
        <Text class="text-xs text-muted-foreground">
          {t("update.checkingOnChannel", { channel: channel() === "beta" ? t("update.channelBetaName") : t("update.channelStableName") })}
        </Text>
      </View>

      {/* Status: Up to Date */}
      <View
        testID="update-status-uptodate"
        class={
          status() === "up-to-date"
            ? "flex-row items-center justify-between rounded border border-emerald-500/40 bg-emerald-500/10 px-3 py-2.5"
            : "hidden"
        }
      >
        <Text class="text-xs font-medium text-emerald-300">
          {t("update.rustmanIsUpToDate")}
        </Text>
        <Text class="text-[10px] font-mono text-emerald-300/80">
          {updater.lastCheckedAt()
            ? t("update.checkedTime", { time: formatCheckedTime(updater.lastCheckedAt()) })
            : ""}
        </Text>
      </View>

      {/* Status: Dev Mode */}
      <View
        testID="update-status-devmode"
        class={
          status() === "dev-mode"
            ? "flex-col gap-1 rounded border border-sky-500/40 bg-sky-500/10 px-3 py-2.5"
            : "hidden"
        }
      >
        <Text class="text-xs font-medium text-sky-300">
          {t("update.runningInDevelopmentMode")}
        </Text>
        <Text class="text-[11px] text-sky-200/80">
          {t("update.areActiveInPackagedDesktopBuilds")}
        </Text>
      </View>

      {/* Status: Available / Downloading / Downloaded / Scheduled on Quit / Installing */}
      <View
        testID="update-available-card"
        class={
          showUpdateCard()
            ? "flex-col gap-2.5 rounded border border-primary/40 bg-primary/5 p-3"
            : "hidden"
        }
      >
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2">
            <Text
              testID="update-available-version"
              class="text-xs font-bold text-foreground"
            >
              {update() ? `Rustman v${update()!.version} is available` : ""}
            </Text>
            <View
              class={
                isPrereleaseVersion(update()?.version)
                  ? "rounded bg-amber-500/20 border border-amber-500/40 px-1.5 py-0.5"
                  : "hidden"
              }
            >
              <Text class="text-[9px] font-mono font-semibold text-amber-400 uppercase">
                Beta
              </Text>
            </View>
          </View>
          <Text class="text-[10px] font-mono text-muted-foreground">
            {update()?.canInstall ? "In-app install" : "Manual download"}
          </Text>
        </View>

        {/* Release Notes (readonly multiline Input: safe inside <Overlay> on macOS 13) */}
        <Input
          testID="update-release-notes"
          multiline
          readonly
          value={releaseNotesText()}
          class="h-28 rounded border border-border bg-background p-2 text-[11px] font-mono text-foreground"
        />

        {/* Download Progress Bar */}
        <View
          testID="update-progress-section"
          class={
            status() === "downloading" || status() === "downloaded"
              ? "flex-col gap-1"
              : "hidden"
          }
        >
          <View class="h-2 w-full rounded-full bg-muted overflow-hidden">
            <View
              style={{ width: `${progressPercent()}%` }}
              class="h-full bg-primary"
            />
          </View>
          <View class="flex-row items-center justify-between">
            <Text class="text-[10px] font-mono text-muted-foreground">
              {status() === "downloaded"
                ? "Download verified — ready to install"
                : progressText() || "Downloading update…"}
            </Text>
            <Text class="text-[10px] font-mono text-muted-foreground">
              {`${progressPercent()}%`}
            </Text>
          </View>
        </View>

        {/* Scheduled on Quit Banner */}
        <View
          testID="update-scheduled-banner"
          class={
            status() === "scheduled-on-quit"
              ? "rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5"
              : "hidden"
          }
        >
          <Text class="text-[11px] text-emerald-300">
            Update verified and staged. Rustman will install it automatically when you quit.
          </Text>
        </View>

        {/* Installing Banner */}
        <View
          class={
            status() === "installing"
              ? "rounded border border-border bg-muted/40 px-2.5 py-1.5"
              : "hidden"
          }
        >
          <Text class="text-[11px] text-muted-foreground">
            Preparing update package…
          </Text>
        </View>
      </View>

      {/* Error Banner */}
      <View
        testID="update-error-banner"
        class={
          updater.errorMessage()
            ? "rounded border border-rose-500/50 bg-rose-500/15 px-2.5 py-2"
            : "hidden"
        }
      >
        <Text class="text-xs text-rose-300 font-medium">
          {updater.errorMessage() ?? ""}
        </Text>
      </View>

      {/* Footer Actions */}
      <View class="flex-row items-center justify-between gap-2 pt-1 border-t border-border">
        <View class="flex-row items-center gap-1.5">
          <AppButton
            testID="update-check-now-btn"
            label={status() === "checking" ? t("database.checking") : t("update.checkNow")}
            variant="secondary"
            disabled={busy()}
            onPress={() => void updater.checkForUpdates({ quiet: false })}
          />
          <View class={status() === "available" ? "" : "hidden"}>
            <AppButton
              testID="update-skip-btn"
              label={t("update.skipVersion")}
              variant="ghost"
              disabled={busy()}
              onPress={() => updater.skipAvailableVersion()}
            />
          </View>
          <AppButton
            testID="update-releases-link-btn"
            label={t("update.releases")}
            variant="ghost"
            onPress={() => void updater.openReleasesPage()}
          />
        </View>

        <View class="flex-row items-center gap-1.5">
          {/* Available -> Download or Open URL */}
          <View class={status() === "available" && update()?.canInstall ? "" : "hidden"}>
            <AppButton
              testID="update-download-btn"
              label={t("update.downloadUpdate")}
              variant="primary"
              disabled={busy()}
              onPress={() => void updater.downloadAvailableUpdate()}
            />
          </View>

          <View class={status() === "available" && update() && !update()!.canInstall ? "" : "hidden"}>
            <AppButton
              testID="update-open-url-btn"
              label={t("update.openDownloadPage")}
              variant="primary"
              onPress={() => void updater.openDownloadUrl()}
            />
          </View>

          {/* Downloaded -> Install on Quit + Install & Restart */}
          <View class={status() === "downloaded" ? "flex-row items-center gap-1.5" : "hidden"}>
            <AppButton
              testID="update-install-quit-btn"
              label={t("update.installOnQuit")}
              variant="secondary"
              disabled={busy()}
              onPress={() => void updater.scheduleInstallOnQuit()}
            />
            <AppButton
              testID="update-install-restart-btn"
              label={t("update.installRestart")}
              variant="primary"
              disabled={busy()}
              onPress={() => void updater.installAndRestartNow()}
            />
          </View>

          {/* Scheduled on quit -> Install & Restart Now */}
          <View class={status() === "scheduled-on-quit" ? "" : "hidden"}>
            <AppButton
              testID="update-restart-now-btn"
              label={t("update.restartNow")}
              variant="primary"
              disabled={busy()}
              onPress={() => void updater.installAndRestartNow()}
            />
          </View>

          <AppButton
            testID="update-close-btn"
            label={t("common.close")}
            variant="ghost"
            onPress={() => updater.closeModal()}
          />
        </View>
      </View>
    </ModalDialog>
  );
}
