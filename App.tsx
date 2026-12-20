/**
 * Rustman — Native macOS API Client built on NSH 0.8.1.
 *
 * CRITICAL macOS 13.7.8 rule:
 * - Mount with plain `mount(App)` returning `<View class="flex-1 ...">`.
 * - Do NOT wrap in `<Window>` from `nsh/desktop`.
 */

import { ErrorBoundary, keymap, mount, Text, View } from "nsh";
import { ResizablePanel, ResizablePanelGroup } from "nsh/base";
import { Modals } from "./src/components/Modals";
import { RequestBuilder } from "./src/components/RequestBuilder";
import { ResponseViewer } from "./src/components/ResponseViewer";
import { Sidebar } from "./src/components/Sidebar";
import { TabBar } from "./src/components/TabBar";
import { TopBar } from "./src/components/TopBar";
import { AppButton, ToastBanner } from "./src/components/ui";
import { setupSystemTray } from "./src/desktop/tray";
import { createWorkspaceStore } from "./src/state/workspace";
import { WorkspaceContext } from "./src/types/contracts";

function WorkspaceShell() {
  const ws = createWorkspaceStore();

  // Register system tray icon (shares assets/icon.png with app icon & TopBar)
  setupSystemTray({
    onNewTab: () => ws.newTab(),
  });

  // Global keyboard shortcuts (automatically cleaned up on unmount)
  keymap.bind(
    {
      "mod+enter": () => {
        void ws.sendActiveRequest();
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
    },
    { when: "always" },
  );

  return (
    <WorkspaceContext.Provider value={ws}>
      <View
        testID="rustman-root"
        class="flex-col flex-1 bg-background text-foreground"
      >
        <TopBar />

        <View class="flex-1">
          <ResizablePanelGroup
            axis="horizontal"
            handleClass="bg-border hover:bg-primary/60"
            class="flex-1"
          >
            <ResizablePanel size={260} minSize={200} maxSize={440} fixed>
              <Sidebar />
            </ResizablePanel>

            <ResizablePanel minSize={480}>
              <View class="flex-col flex-1 bg-background">
                <TabBar />
                <View class="flex-1">
                  <ResizablePanelGroup
                    axis="vertical"
                    handleClass="bg-border hover:bg-primary/60"
                    class="flex-1"
                  >
                    <ResizablePanel size={340} minSize={200}>
                      <RequestBuilder />
                    </ResizablePanel>
                    <ResizablePanel minSize={180}>
                      <ResponseViewer />
                    </ResizablePanel>
                  </ResizablePanelGroup>
                </View>
              </View>
            </ResizablePanel>
          </ResizablePanelGroup>
        </View>

        <Modals />
        <ToastBanner />
      </View>
    </WorkspaceContext.Provider>
  );
}

export function App() {
  return (
    <ErrorBoundary
      fallback={(error, reset) => (
        <View class="flex-1 items-center justify-center bg-background p-6 gap-3">
          <Text class="text-base font-bold text-rose-400">
            Rustman encountered an unexpected error
          </Text>
          <Text class="text-xs font-mono text-muted-foreground">
            {error instanceof Error ? error.message : String(error)}
          </Text>
          <AppButton label="Reload Workspace" variant="primary" onPress={reset} />
        </View>
      )}
    >
      <WorkspaceShell />
    </ErrorBoundary>
  );
}

mount(App);
