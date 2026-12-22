/**
 * Rustman — Native macOS API Client built on NSH 0.8.1.
 *
 * CRITICAL macOS 13.7.8 rule:
 * - Mount with plain `mount(App)` returning `<View class="flex-1 ...">`.
 * - Do NOT wrap in `<Window>` from `nsh/desktop`.
 */

import { effect, ErrorBoundary, keymap, mount, Notifications, openUrl, Text, View, wakeCount } from "nsh";
import { Application, isAvailable as isDesktopAvailable } from "nsh/desktop";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { ConsoleDrawer, StatusBar } from "./src/components/ConsoleDrawer";
import { CookieManager } from "./src/components/CookieManager";
import { Modals } from "./src/components/Modals";
import { RequestBuilder } from "./src/components/RequestBuilder";
import { ResponseViewer } from "./src/components/ResponseViewer";
import { ScopeInspector } from "./src/components/ScopeInspector";
import { SettingsPanel } from "./src/components/SettingsPanel";
import { Sidebar } from "./src/components/Sidebar";
import { TabBar } from "./src/components/TabBar";
import { TopBar } from "./src/components/TopBar";
import { WebSocketBuilder } from "./src/components/WebSocketBuilder";
import { WebSocketMessagesViewer } from "./src/components/WebSocketMessagesViewer";
import { AppButton, ToastBanner, Visible } from "./src/components/ui";
import { setupSingleInstanceLifecycle } from "./src/desktop/singleInstance";
import { setupSystemTray } from "./src/desktop/tray";
import { createOAuthStore, OAuthContext } from "./src/auth";
import { createI18nStore, I18nContext, useI18n } from "./src/i18n";
import { TokenManager } from "./src/components/TokenManager";
import { createNetworkStore, NetworkContext } from "./src/net";
import { createWorkspaceStore } from "./src/state/workspace";
import { createStoreAdapter } from "./src/storage/adapter";
import { createDefaultWorkspaceRepository } from "./src/storage/sqliteRepo";
import { createTestingRepositoryFor, createTestingStore, TestingContext } from "./src/testing";
import { ReportView } from "./src/components/testing/ReportView";
import { RunnerView } from "./src/components/testing/RunnerView";
import { ScenarioEditor } from "./src/components/testing/ScenarioEditor";
import { ScheduleEditor } from "./src/components/scheduler/ScheduleEditor";
import { LoadRunView } from "./src/components/loadtest/LoadRunView";
import { LoadTestEditor } from "./src/components/loadtest/LoadTestEditor";
import { createLoadTestRepositoryFor, createLoadTestStore, LoadTestContext } from "./src/loadtest";
import {
  createScheduleRepositoryFor,
  createSchedulerStore,
  formatLocalTime,
  SchedulerContext,
} from "./src/scheduler";
import { WorkspaceContext } from "./src/types/contracts";
import { isWebSocketDraft } from "./src/types/models";
import { createUpdaterStore, UpdaterContext } from "./src/updater";

function WorkspaceShell() {
  const i18n = createI18nStore();
  const repository = createDefaultWorkspaceRepository();
  const ws = createWorkspaceStore(repository, {
    resolveFetch: () => network.fetchImpl(),
    cookieHeaderFor: (url) => network.cookieHeaderFor(url),
    authRuntime: () => ({
      oauth2Token: (config, ctx) => oauth.getToken(config, ctx),
      interactive: true,
    }),
  });
  const network = createNetworkStore({
    onNotify: (text, kind) => ws.showToast(text, kind),
  });
  const oauth = createOAuthStore({
    fetchImpl: () => network.fetchImpl(),
    openUrl: (url) => openUrl(url),
  });
  const updater = createUpdaterStore({
    onNotify: (text, kind) => ws.showToast(text, kind),
  });
  const testing = createTestingStore({
    repository: createTestingRepositoryFor(repository, createStoreAdapter()),
    workspace: ws,
    openRunSession: (copyWorkspaceCookies) => network.openRunSession(copyWorkspaceCookies),
    authRuntime: (interactive) => ({
      oauth2Token: (config, ctx) => oauth.getToken(config, ctx),
      interactive,
    }),
  });

  const scheduler = createSchedulerStore({
    repository: createScheduleRepositoryFor(repository, createStoreAdapter()),
    testing,
    workspace: ws,
    fetchImpl: () => network.fetchImpl(),
    notifications: {
      show: (o) => Notifications.show(o).catch(() => false),
    },
    prefsAdapter: createStoreAdapter(),
    wakeCount,
  });

  const loads = createLoadTestStore({
    repository: createLoadTestRepositoryFor(repository, createStoreAdapter()),
    workspace: ws,
    scenario: (id) => testing.scenario(id),
    dataFile: (id) => createTestingRepositoryFor(repository, createStoreAdapter()).getDataFile(id),
    authRuntime: () => ({
      oauth2Token: (config, ctx) => oauth.getToken(config, ctx),
      interactive: true,
    }),
    prefsAdapter: createStoreAdapter(),
  });

  // A notification of a scheduled run opens its report.
  try {
    Notifications.on("press", (press) => {
      if (press.id.startsWith("run:")) testing.openReport(press.id.slice(4));
      else if (press.id.startsWith("schedule:")) scheduler.openSchedule(press.id.slice(9));
    });
  } catch {
    // Notifications are not available in this build.
  }

  if (isDesktopAvailable) {
    // Schedules keep the app running (in the menu bar) after its window closes.
    effect(() => {
      const keep = scheduler.prefs().keepRunningInTray && scheduler.schedules().some((s) => s.enabled);
      try {
        Application.setQuitMode(keep ? "explicit" : "platform");
      } catch {
        // Not a standalone app.
      }
    });
    // Quitting stops running tests first and saves what is pending.
    try {
      Application.on("quitRequest", async () => {
        try {
          for (const run of testing.liveRuns()) {
            if (run.report.status === "running") testing.cancelRun(run.runId);
          }
          // A load test stops gracefully for up to 3 s, then at once; its result is saved.
          if (loads.running()) loads.stop(true);
          const busy = () => loads.running() || testing.liveRuns().some((r) => r.report.status === "running");
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline && busy()) {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          if (loads.running()) {
            loads.stop(false);
            const hard = Date.now() + 2000;
            while (Date.now() < hard && loads.running()) await new Promise((resolve) => setTimeout(resolve, 100));
          }
          scheduler.stop();
          await Promise.all([ws.flushPersistence(), testing.flush(), network.flush(), i18n.flush()]);
        } finally {
          Application.quit();
        }
      });
    } catch {
      // Not a standalone app.
    }
  }

  // Trigger non-blocking quiet update check on startup (packaged builds only)
  void updater.runStartupCheck();

  // Ensure single-instance reopen / secondInstance events restore & focus the main window
  setupSingleInstanceLifecycle();

  // Register system tray icon (shares assets/icon.png with app icon & TopBar)
  setupSystemTray({
    t: i18n.t,
    onNewTab: () => ws.newTab(),
    scheduleSummary: () => {
      const on = scheduler.schedules().filter((s) => s.enabled).length;
      if (on === 0) return { label: null, paused: scheduler.prefs().paused };
      const next = scheduler.nextUp();
      const label = scheduler.prefs().paused
        ? i18n.t(
            on === 1
              ? "tray.scheduleSummaryPausedOne"
              : "tray.scheduleSummaryPausedMany",
            { count: on },
          )
        : i18n.t(
            on === 1
              ? "tray.scheduleSummaryActiveOne"
              : "tray.scheduleSummaryActiveMany",
            {
              count: on,
              next: next
                ? i18n.t("tray.scheduleNext", { time: formatLocalTime(next.at).slice(11) })
                : "",
            },
          );
      return { label, paused: scheduler.prefs().paused };
    },
    onTogglePauseSchedules: () => scheduler.setPaused(!scheduler.prefs().paused),
    onCheckForUpdates: () => {
      updater.openModal();
      void updater.checkForUpdates({ quiet: false });
    },
  });

  // Global keyboard shortcuts (automatically cleaned up on unmount)
  keymap.bind(
    {
      "mod+enter": () => {
        if (ws.mainView().kind !== "request") return;
        const tab = ws.activeTab();
        if (isWebSocketDraft(tab.draft)) {
          if (tab.wsRuntime.status === "connected") {
            void ws.sendActiveWebSocketMessage();
          } else if (tab.wsRuntime.status === "disconnected") {
            void ws.connectActiveWebSocket();
          }
        } else {
          void ws.sendActiveRequest();
        }
      },
      "mod+t": () => {
        ws.newTab();
      },
      "mod+w": () => {
        ws.closeTab(ws.activeTabId());
      },
      "mod+s": () => {
        ws.saveActiveTab();
      },
      "mod+i": () => {
        ws.openImportModal("curl");
      },
      "mod+alt+c": () => {
        ws.toggleConsole();
      },
      "mod+b": () => {
        ws.toggleSidebarCollapsed();
      },
    },
    { when: "always" },
  );

  const isWsTab = () => isWebSocketDraft(ws.activeTab().draft);
  let dragStartX = 0;
  let dragStartWidth = 260;

  return (
    <I18nContext.Provider value={i18n}>
    <UpdaterContext.Provider value={updater}>
      <NetworkContext.Provider value={network}>
      <OAuthContext.Provider value={oauth}>
      <WorkspaceContext.Provider value={ws}>
      <TestingContext.Provider value={testing}>
      <SchedulerContext.Provider value={scheduler}>
      <LoadTestContext.Provider value={loads}>
      <View
        testID="rustman-root"
        class="flex-col flex-1 bg-background text-foreground"
      >
        <TopBar />

        <View class="flex-1 relative">
          {/*
            macOS 13.7.8 safety (see commit 8cd2f77):
            Never hide or shrink <Sidebar /> to 0px or put it in a collapsible
            ResizablePanel — tearing down its <List> cells or resize handle
            calls macOS-14-only -[NSView displayLinkWithTarget:selector:] and
            aborts the host on macOS 13. Instead, keep <Sidebar /> laid out at
            its width and expand the opaque main pane to left: 0 to cover it.
          */}
          <View
            testID="sidebar-container"
            accessibilityElementsHidden={ws.sidebarCollapsed()}
            style={{ width: ws.sidebarWidth() }}
            class="absolute top-0 bottom-0 left-0 flex-col"
          >
            <Sidebar />
          </View>

          <View
            testID="workspace-main-pane"
            style={{ left: ws.sidebarCollapsed() ? 0 : ws.sidebarWidth() }}
            class="absolute top-0 bottom-0 right-0 flex-col bg-background"
          >
            <TabBar />
            <View class="flex-col flex-1 relative">
              {/*
                The request pane is never hidden or collapsed; the other
                views cover it. Hidden (or too small), its
                ResizablePanelGroup deletes the handle between its panels,
                and NSH frees deleted views on a display link made with
                -displayLinkWithTarget:selector:, which macOS 13 lacks:
                the host aborts.
              */}
              <View
                testID="workspace-request-pane"
                accessibilityElementsHidden={ws.mainView().kind !== "request"}
                class="flex-col flex-1"
              >
                <ResizablePanelGroup
                  axis="vertical"
                  handleClass="bg-border hover:bg-primary/60"
                  class="flex-1"
                >
                  <ResizablePanel size={340} minSize={200}>
                    <Visible when={!isWsTab()} class="flex-col flex-1">
                      <RequestBuilder />
                    </Visible>
                    <Visible when={isWsTab()} class="flex-col flex-1">
                      <WebSocketBuilder />
                    </Visible>
                  </ResizablePanel>
                  <ResizablePanel minSize={180}>
                    <Visible when={!isWsTab()} class="flex-col flex-1">
                      <ResponseViewer />
                    </Visible>
                    <Visible when={isWsTab()} class="flex-col flex-1">
                      <WebSocketMessagesViewer />
                    </Visible>
                  </ResizablePanel>
                </ResizablePanelGroup>
              </View>
              <Visible
                when={ws.mainView().kind === "scope"}
                testID="workspace-scope-inspector-pane"
                class="absolute inset-0 flex-col bg-background"
              >
                <ScopeInspector />
              </Visible>
              <Visible
                when={ws.mainView().kind === "cookies"}
                testID="workspace-cookies-pane"
                class="absolute inset-0 flex-col bg-background"
              >
                <CookieManager />
              </Visible>
              <Visible
                when={ws.mainView().kind === "settings"}
                testID="workspace-settings-pane"
                class="absolute inset-0 flex-col bg-background"
              >
                <SettingsPanel />
              </Visible>
              <Visible
                when={ws.mainView().kind === "tokens"}
                testID="workspace-tokens-pane"
                class="absolute inset-0 flex-col bg-background"
              >
                <TokenManager />
              </Visible>
              <Visible
                when={ws.mainView().kind === "runner"}
                testID="workspace-runner-pane"
                class="absolute inset-0 flex-col bg-background"
              >
                <RunnerView />
              </Visible>
              <Visible
                when={ws.mainView().kind === "scenario"}
                testID="workspace-scenario-pane"
                class="absolute inset-0 flex-col bg-background"
              >
                <ScenarioEditor />
              </Visible>
              <Visible
                when={ws.mainView().kind === "schedule"}
                testID="workspace-schedule-pane"
                class="absolute inset-0 flex-col bg-background"
              >
                <ScheduleEditor />
              </Visible>
              <Visible
                when={ws.mainView().kind === "loadtest"}
                testID="workspace-loadtest-pane"
                class="absolute inset-0 flex-col bg-background"
              >
                <LoadTestEditor />
              </Visible>
              <Visible
                when={ws.mainView().kind === "loadrun"}
                testID="workspace-loadrun-pane"
                class="absolute inset-0 flex-col bg-background"
              >
                <LoadRunView />
              </Visible>
              <Visible
                when={ws.mainView().kind === "report"}
                testID="workspace-report-pane"
                class="absolute inset-0 flex-col bg-background"
              >
                <ReportView />
              </Visible>
            </View>
          </View>

          {/* Drag-resize handle on the sidebar border (always mounted for macOS 13 safety) */}
          <View
            testID="sidebar-resize-handle"
            style={{
              left: ws.sidebarCollapsed() ? -8 : ws.sidebarWidth() - 2,
              width: 5,
              cursor: "col-resize",
              pointerEvents: ws.sidebarCollapsed() ? "none" : "auto",
              opacity: ws.sidebarCollapsed() ? 0 : 1,
            }}
            onStartShouldSetResponder={() => !ws.sidebarCollapsed()}
            onResponderGrant={(e) => {
              dragStartX = e.pageX;
              dragStartWidth = ws.sidebarWidth();
              return true;
            }}
            onResponderMove={(e) => {
              const delta = e.pageX - dragStartX;
              ws.setSidebarWidth(dragStartWidth + delta);
            }}
            class="absolute top-0 bottom-0 hover:bg-primary/50"
          />
        </View>

        {/* Collapsible Postman-style Console Drawer (persistent view for macOS 13 safety) */}
        <View
          class={
            ws.consoleOpen()
              ? "h-[240px] flex-col"
              : "hidden"
          }
        >
          <ConsoleDrawer />
        </View>

        <StatusBar />

        <Modals />
        <ToastBanner />
      </View>
      </LoadTestContext.Provider>
      </SchedulerContext.Provider>
      </TestingContext.Provider>
      </WorkspaceContext.Provider>
      </OAuthContext.Provider>
      </NetworkContext.Provider>
    </UpdaterContext.Provider>
    </I18nContext.Provider>
  );
}

function ErrorFallbackView(props: { error: unknown; reset: () => void }) {
  const { t } = useI18n();
  return (
    <View class="flex-1 items-center justify-center bg-background p-6 gap-3">
      <Text class="text-base font-bold text-rose-400">
        {t("common.unexpectedError")}
      </Text>
      <Text class="text-xs font-mono text-muted-foreground">
        {props.error instanceof Error ? props.error.message : String(props.error)}
      </Text>
      <AppButton label={t("common.reloadWorkspace")} variant="primary" onPress={props.reset} />
    </View>
  );
}

export function App() {
  return (
    <ErrorBoundary
      fallback={(error, reset) => <ErrorFallbackView error={error} reset={reset} />}
    >
      <WorkspaceShell />
    </ErrorBoundary>
  );
}

mount(App);
