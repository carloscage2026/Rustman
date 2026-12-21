import { describe, expect, open, test } from "nsh/test";
import type { WebSocketConnectFn, WebSocketConnectionLike } from "../engine";
import { createWorkspaceStore } from "../state/workspace";
import { createSqliteWorkspaceRepository } from "../storage/sqliteRepo";
import { createEnvVariable, createId } from "../types/models";

const APP_ENTRY = "../../App.tsx";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error("Timed out waiting for condition");
}

class FakeWsConnection implements WebSocketConnectionLike {
  readonly written: Array<string | Uint8Array> = [];
  disposeCount = 0;
  closeCode: number | null = null;
  closeReason: string | null = null;
  private queue: Array<string | Uint8Array | null> = [];
  private waiter: ((v: string | Uint8Array | null) => void) | null = null;

  emit(frame: string | Uint8Array | null) {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(frame);
      return;
    }
    this.queue.push(frame);
  }

  async write(data: string | Uint8Array): Promise<void> {
    this.written.push(data);
  }

  async read(): Promise<string | Uint8Array | null> {
    if (this.queue.length > 0) {
      return this.queue.shift()!;
    }
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  async close(code?: number | null, reason?: string | null): Promise<void> {
    this.closeCode = code ?? 1000;
    this.closeReason = reason ?? "";
    this.emit(null);
  }

  dispose(): void {
    this.disposeCount += 1;
  }
}

describe("WebSocket UI Integration", () => {
  test("TabBar + WS button switches to WebSocket panes, syncs URL/Params, formats JSON, and switches back to HTTP", async () => {
    const app = await open(APP_ENTRY, {
      platform: "macos",
      width: 1280,
      height: 820,
    });

    // Starts in HTTP mode
    expect(app.shows("id:request-builder")).toBe(true);
    expect(app.shows("id:response-viewer")).toBe(true);
    expect(app.shows("id:ws-builder")).toBe(false);
    expect(app.shows("id:ws-messages-viewer")).toBe(false);

    // Click + WS in TabBar
    await app.press("id:tabbar-new-ws-btn");
    expect(app.shows("id:ws-builder")).toBe(true);
    expect(app.shows("id:ws-messages-viewer")).toBe(true);
    expect(app.shows("id:request-builder")).toBe(false);
    expect(app.shows("id:response-viewer")).toBe(false);
    expect(app.texts()).toContain("WS");
    expect(app.texts()).toContain("Disconnected");

    // URL <-> Params bidirectional sync + variable preview
    await app.type("id:ws-url-input", "wss://echo.example.com/ws?room=alpha");
    await app.press("id:ws-tab-params");
    expect(app.value("id:ws-params-key-0")).toBe("room");
    expect(app.value("id:ws-params-value-0")).toBe("alpha");

    await app.press("id:ws-params-add");
    await app.type("id:ws-params-key-1", "v");
    await app.type("id:ws-params-value-1", "2");
    expect(app.value("id:ws-url-input")).toContain("v=2");

    // Message composer JSON Beautify & Minify
    await app.press("id:ws-tab-message");
    await app.press("id:ws-msg-format-json");
    await app.type("id:ws-message-input", '{"hello":"ws","n":1}');
    await app.press("id:ws-json-beautify-btn");
    expect(app.value("id:ws-message-input")).toContain('\n  "hello": "ws"');
    await app.press("id:ws-json-minify-btn");
    expect(app.value("id:ws-message-input")).toBe('{"hello":"ws","n":1}');

    // Export cURL on WS tab shows informative toast instead of opening modal
    await app.press("id:topbar-export-curl-btn");
    expect(
      app
        .texts()
        .some((t) => t.includes("only supported for HTTP requests")),
    ).toBe(true);

    // Switch back to HTTP tab 0 -> restores HTTP builder & response viewer
    await app.press("id:tab-select-0");
    expect(app.shows("id:request-builder")).toBe(true);
    expect(app.shows("id:ws-builder")).toBe(false);
  });

  test("Sidebar Collection action menu creates a WebSocket request with WS badge", async () => {
    const app = await open(APP_ENTRY, {
      platform: "macos",
      width: 1280,
      height: 820,
    });

    // Open collection 0 menu -> New WebSocket
    await app.press("id:col-menu-0");
    expect(app.shows("id:col-action-new-ws")).toBe(true);
    await app.press("id:col-action-new-ws");

    expect(app.shows("id:ws-builder")).toBe(true);
    expect(app.value("id:ws-name-input")).toBe("Untitled WebSocket");
  });
});

describe("WebSocket Store & SQLite Persistence", () => {
  test("connects, exchanges text & binary frames, logs history/console, persists to SQLite, and disposes on tab close", async () => {
    const dbKey = `:memory:ws-store-${createId("db")}`;
    const fakeConn = new FakeWsConnection();
    let lastUrl = "";
    let lastHeaders: Record<string, string> | undefined;

    const wsConnectImpl: WebSocketConnectFn = async (url, opts) => {
      lastUrl = url;
      lastHeaders = opts?.headers;
      return fakeConn;
    };

    const repo1 = createSqliteWorkspaceRepository({ dbPath: dbKey });
    const ws1 = createWorkspaceStore(repo1, {
      saveDebounceMs: 10,
      wsConnectImpl,
    });
    await waitFor(() => ws1.ready());

    // Configure environment variable
    const env = ws1.createEnvironment("WS Env");
    ws1.setEnvironmentVariables(env.id, [
      createEnvVariable("wsHost", "realtime.rustman.test", true, false),
      createEnvVariable("wsToken", "secret-tok", true, true),
    ]);
    ws1.setActiveEnvId(env.id);

    // Create WebSocket tab & configure handshake
    const tabId = ws1.newWebSocketTab({
      name: "Live Feed",
      url: "wss://{{wsHost}}/feed?channel=news",
      auth: {
        type: "bearer",
        bearerToken: "{{wsToken}}",
        basicUsername: "",
        basicPassword: "",
        apiKeyName: "X-API-Key",
        apiKeyValue: "",
        apiKeyIn: "header",
      },
    });
    expect(ws1.activeTabId()).toBe(tabId);
    expect(ws1.activeTab().activeRequestTab).toBe("message");

    // Connect
    await ws1.connectActiveWebSocket();
    await waitFor(() => ws1.activeTab().wsRuntime.status === "connected");
    expect(lastUrl).toBe("wss://realtime.rustman.test/feed?channel=news");
    expect(lastHeaders?.Authorization).toBe("Bearer secret-tok");

    // History records WS 101 connection
    expect(ws1.history()[0].method).toBe("WS");
    expect(ws1.history()[0].status).toBe(101);

    // Send JSON message with variable interpolation
    ws1.updateActiveWebSocketConfig({
      messageFormat: "json",
      messageDraft: '{"auth":"{{wsToken}}"}',
    });
    await ws1.sendActiveWebSocketMessage();
    expect(fakeConn.written[0]).toBe('{"auth":"secret-tok"}');
    expect(ws1.activeTab().wsRuntime.sentCount).toBe(1);

    // Send binary hex frame
    ws1.updateActiveWebSocketConfig({
      messageFormat: "hex",
      messageDraft: "48 69",
    });
    await ws1.sendActiveWebSocketMessage();
    expect(fakeConn.written[1] instanceof Uint8Array).toBe(true);
    expect(ws1.activeTab().wsRuntime.sentCount).toBe(2);

    // Receive text & binary frames
    fakeConn.emit('{"ack":true}');
    fakeConn.emit(new Uint8Array([0xca, 0xfe]));
    await waitFor(() => ws1.activeTab().wsRuntime.receivedCount === 2);
    expect(ws1.activeTab().wsRuntime.receivedBytes).toBe(14);

    // Console contains websocket entries
    expect(
      ws1.consoleEntries().some((e) => e.kind === "websocket" && e.event === "connected"),
    ).toBe(true);
    expect(
      ws1.consoleEntries().some((e) => e.kind === "websocket" && e.event === "received"),
    ).toBe(true);

    // Save to collection & flush SQLite persistence
    const col = ws1.createCollection("Sockets");
    ws1.saveActiveTabToCollection(col.id, null, "Live Feed");
    await ws1.flushPersistence();

    // Closing the active WS tab must dispose the active socket cleanly
    ws1.closeTab(tabId);
    await waitFor(() => fakeConn.disposeCount === 1);

    // Re-hydrate from SQLite and verify collection + history preserved
    const repo2 = createSqliteWorkspaceRepository({ dbPath: dbKey });
    const ws2 = createWorkspaceStore(repo2, { saveDebounceMs: 10 });
    await waitFor(() => ws2.ready());

    const reloadedCol = ws2.collections().find((c) => c.name === "Sockets")!;
    expect(reloadedCol.requests.length).toBe(1);
    expect(reloadedCol.requests[0].draft.protocol).toBe("websocket");
    expect(reloadedCol.requests[0].draft.ws?.messageFormat).toBe("hex");
    expect(ws2.history()[0].method).toBe("WS");
    expect(ws2.history()[0].protocol).toBe("websocket");
  });
});
