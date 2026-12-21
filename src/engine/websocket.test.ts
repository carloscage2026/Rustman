import { describe, expect, test } from "nsh/test";
import {
  MAX_WS_PAYLOAD_BYTES,
  bytesToBase64,
  bytesToHex,
  decodeBase64Bytes,
  decodeBinaryUtf8Preview,
  encodeWebSocketPayload,
  normalizeWebSocketUrl,
  openWebSocketSession,
  parseHexBytes,
  prepareWebSocketHandshake,
  sanitizeWsCloseCode,
  truncateWsCloseReason,
  validateWebSocketUrl,
} from "./index";
import type { WebSocketConnectFn, WebSocketConnectionLike } from "./index";
import {
  createBlankWebSocketDraft,
  createKeyValueRow,
} from "../types/models";
import type { WsMessageEntry } from "../types/models";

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

class MockWebSocketConnection implements WebSocketConnectionLike {
  readonly sent: Array<string | Uint8Array> = [];
  closeCalls: Array<{ code?: number | null; reason?: string | null }> = [];
  disposeCount = 0;
  closeCode: number | null = null;
  closeReason: string | null = null;

  private incomingQueue: Array<
    | { kind: "frame"; value: string | Uint8Array | null }
    | { kind: "error"; error: Error }
  > = [];
  private pendingRead: {
    resolve: (v: string | Uint8Array | null) => void;
    reject: (err: Error) => void;
  } | null = null;

  pushIncoming(value: string | Uint8Array | null): void {
    if (this.pendingRead) {
      const p = this.pendingRead;
      this.pendingRead = null;
      p.resolve(value);
      return;
    }
    this.incomingQueue.push({ kind: "frame", value });
  }

  pushError(err: Error): void {
    if (this.pendingRead) {
      const p = this.pendingRead;
      this.pendingRead = null;
      p.reject(err);
      return;
    }
    this.incomingQueue.push({ kind: "error", error: err });
  }

  async write(data: string | Uint8Array): Promise<void> {
    if (this.closeCode !== null) {
      const err = new Error("Socket closed") as Error & { code?: string };
      err.code = "ERR_SOCKET_CLOSED";
      throw err;
    }
    this.sent.push(data);
  }

  async read(): Promise<string | Uint8Array | null> {
    const next = this.incomingQueue.shift();
    if (next) {
      if (next.kind === "error") throw next.error;
      return next.value;
    }
    return new Promise<string | Uint8Array | null>((resolve, reject) => {
      this.pendingRead = { resolve, reject };
    });
  }

  async close(code?: number | null, reason?: string | null): Promise<void> {
    this.closeCalls.push({ code, reason });
    this.closeCode = code ?? 1000;
    this.closeReason = reason ?? "";
    this.pushIncoming(null);
  }

  dispose(): void {
    this.disposeCount += 1;
  }
}

describe("WebSocket URL & Handshake", () => {
  test("normalizeWebSocketUrl defaults loopback to ws:// and remote hosts to wss://", () => {
    expect(normalizeWebSocketUrl("")).toBe("");
    expect(normalizeWebSocketUrl("localhost:8080/ws")).toBe(
      "ws://localhost:8080/ws",
    );
    expect(normalizeWebSocketUrl("127.0.0.1:9000/stream")).toBe(
      "ws://127.0.0.1:9000/stream",
    );
    expect(normalizeWebSocketUrl("echo.websocket.events")).toBe(
      "wss://echo.websocket.events",
    );
    expect(normalizeWebSocketUrl("//stream.example.com/v1")).toBe(
      "wss://stream.example.com/v1",
    );
    expect(normalizeWebSocketUrl("ws://example.com/raw")).toBe(
      "ws://example.com/raw",
    );
  });

  test("validateWebSocketUrl rejects non-ws schemes and unresolved host variables", () => {
    expect(validateWebSocketUrl("ws://localhost:8080/chat")).toBeNull();
    expect(validateWebSocketUrl("wss://api.example.com/v1/ws?a=1")).toBeNull();
    expect(validateWebSocketUrl("https://api.example.com/v1")).toContain(
      'Unsupported WebSocket protocol "https:"',
    );
    expect(validateWebSocketUrl("wss://{{missingHost}}/ws")).toContain(
      "unresolved variables: {{missingHost}}",
    );
  });

  test("prepareWebSocketHandshake interpolates variables, merges auth/cookies, and strips forbidden headers", () => {
    const draft = createBlankWebSocketDraft({
      url: "wss://{{host}}/socket",
      params: [
        createKeyValueRow("room", "{{roomId}}", true),
        createKeyValueRow("disabled", "no", false),
      ],
      headers: [
        createKeyValueRow("Origin", "https://rustman.dev", true),
        createKeyValueRow("Upgrade", "websocket", true),
        createKeyValueRow("Connection", "Upgrade", true),
        createKeyValueRow("Sec-WebSocket-Key", "bad", true),
        createKeyValueRow("Cookie", "explicit=1", true),
      ],
      cookies: [createKeyValueRow("session", "{{sess}}", true)],
      auth: {
        type: "bearer",
        bearerToken: "{{tok}}",
        basicUsername: "",
        basicPassword: "",
        apiKeyName: "X-API-Key",
        apiKeyValue: "",
        apiKeyIn: "header",
      },
    });

    const prepared = prepareWebSocketHandshake(draft, {
      host: "rt.example.com",
      roomId: "lobby",
      sess: "abc",
      tok: "jwt-123",
    });

    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.resolvedUrl).toBe("wss://rt.example.com/socket?room=lobby");
    expect(prepared.headers.Origin).toBe("https://rustman.dev");
    expect(prepared.headers.Authorization).toBe("Bearer jwt-123");
    expect(prepared.headers.Cookie).toContain("explicit=1");
    expect(prepared.headers.Cookie).toContain("session=abc");
    expect(prepared.headers.Upgrade).toBeUndefined();
    expect(prepared.headers.Connection).toBeUndefined();
    expect(prepared.headers["Sec-WebSocket-Key"]).toBeUndefined();
    expect(prepared.warnings.length).toBe(3);
  });

  test("prepareWebSocketHandshake supports API Key in query params and UTF-8 Basic Auth", () => {
    const queryDraft = createBlankWebSocketDraft({
      url: "wss://rt.example.com/feed",
      auth: {
        type: "apikey",
        bearerToken: "",
        basicUsername: "",
        basicPassword: "",
        apiKeyName: "token",
        apiKeyValue: "secret-key",
        apiKeyIn: "query",
      },
    });
    const qRes = prepareWebSocketHandshake(queryDraft);
    expect(qRes.ok).toBe(true);
    if (qRes.ok) {
      expect(qRes.resolvedUrl).toBe("wss://rt.example.com/feed?token=secret-key");
    }

    const basicDraft = createBlankWebSocketDraft({
      url: "wss://rt.example.com/basic",
      auth: {
        type: "basic",
        bearerToken: "",
        basicUsername: "alice",
        basicPassword: "p@ss",
        apiKeyName: "",
        apiKeyValue: "",
        apiKeyIn: "header",
      },
    });
    const bRes = prepareWebSocketHandshake(basicDraft);
    expect(bRes.ok).toBe(true);
    if (bRes.ok) {
      expect(bRes.headers.Authorization).toBe(`Basic ${btoa("alice:p@ss")}`);
    }
  });
});

describe("WebSocket Payload Encoding & Close Helpers", () => {
  test("encodes text, json, hex, and base64 frames with variable interpolation", () => {
    const txt = encodeWebSocketPayload("Hello {{user}}", "text", {
      user: "Rustman",
    });
    expect(txt.ok).toBe(true);
    if (txt.ok) {
      expect(txt.payloadType).toBe("text");
      expect(txt.data).toBe("Hello Rustman");
      expect(txt.sizeBytes).toBe(13);
    }

    const hex = encodeWebSocketPayload("0x48 65 6c 6c 6f", "hex");
    expect(hex.ok).toBe(true);
    if (hex.ok) {
      expect(hex.payloadType).toBe("binary");
      expect(hex.data instanceof Uint8Array).toBe(true);
      expect(hex.text).toBe("Hello");
      expect(hex.hex).toBe("48 65 6c 6c 6f");
      expect(hex.base64).toBe("SGVsbG8=");
      expect(hex.sizeBytes).toBe(5);
    }

    const b64 = encodeWebSocketPayload("SGVsbG8=", "base64");
    expect(b64.ok).toBe(true);
    if (b64.ok) {
      expect(b64.payloadType).toBe("binary");
      expect(b64.text).toBe("Hello");
      expect(b64.hex).toBe("48 65 6c 6c 6f");
    }
  });

  test("rejects malformed hex, malformed base64, and payloads over 8 MiB", () => {
    expect(parseHexBytes("abc").ok).toBe(false);
    expect(parseHexBytes("zz").ok).toBe(false);
    expect(decodeBase64Bytes("not*valid*base64").ok).toBe(false);

    const huge = "a".repeat(MAX_WS_PAYLOAD_BYTES + 1);
    const tooBig = encodeWebSocketPayload(huge, "text");
    expect(tooBig.ok).toBe(false);
  });

  test("bytes helpers and close code/reason sanitizers", () => {
    const bytes = new Uint8Array([0x00, 0x41, 0xff]);
    expect(bytesToHex(bytes)).toBe("00 41 ff");
    expect(bytesToBase64(bytes)).toBe("AEH/");
    expect(decodeBinaryUtf8Preview(new Uint8Array([72, 105]))).toBe("Hi");

    expect(sanitizeWsCloseCode(1000)).toBe(1000);
    expect(sanitizeWsCloseCode(3001)).toBe(3001);
    expect(sanitizeWsCloseCode(1001)).toBe(1000);
    expect(sanitizeWsCloseCode(5000)).toBe(1000);

    const longReason = "x".repeat(200);
    expect(new TextEncoder().encode(truncateWsCloseReason(longReason)).byteLength).toBe(123);
  });
});

describe("WebSocketSession Lifecycle", () => {
  test("connects, streams text & binary frames, sends messages, closes cleanly, and disposes once", async () => {
    const mockConn = new MockWebSocketConnection();
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> | undefined;

    const connectImpl: WebSocketConnectFn = async (url, opts) => {
      capturedUrl = url;
      capturedHeaders = opts?.headers;
      return mockConn;
    };

    let opened = false;
    const received: WsMessageEntry[] = [];
    let closedInfo: { code: number | null; reason: string; wasClean: boolean } | null = null;

    const session = openWebSocketSession({
      url: "wss://echo.test/ws",
      headers: { "X-Client": "rustman" },
      timeoutMs: 5000,
      connectImpl,
      callbacks: {
        onOpen: () => {
          opened = true;
        },
        onMessage: (entry) => {
          received.push(entry);
        },
        onClose: (info) => {
          closedInfo = info;
        },
      },
    });

    await waitFor(() => opened);
    expect(capturedUrl).toBe("wss://echo.test/ws");
    expect(capturedHeaders).toEqual({ "X-Client": "rustman" });

    // Send text and binary frames
    await session.send('{"ping":1}');
    await session.send(new Uint8Array([1, 2, 3]));
    expect(mockConn.sent.length).toBe(2);
    expect(mockConn.sent[0]).toBe('{"ping":1}');

    // Receive text and binary frames
    mockConn.pushIncoming('{"pong":1}');
    mockConn.pushIncoming(new Uint8Array([0xde, 0xad]));
    await waitFor(() => received.length === 2);

    expect(received[0].payloadType).toBe("text");
    expect(received[0].text).toBe('{"pong":1}');
    expect(received[1].payloadType).toBe("binary");
    expect(received[1].hex).toBe("de ad");
    expect(received[1].sizeBytes).toBe(2);

    // Graceful close
    await session.close(1000, "bye");
    await waitFor(() => closedInfo !== null);
    expect(closedInfo!.code).toBe(1000);
    expect(closedInfo!.reason).toBe("bye");
    expect(closedInfo!.wasClean).toBe(true);
    expect(mockConn.disposeCount).toBe(1);
  });

  test("handles connect timeout and disposes late-resolving socket without leaking", async () => {
    const lateConn = new MockWebSocketConnection();
    let resolveLate!: (c: WebSocketConnectionLike) => void;

    const connectImpl: WebSocketConnectFn = () =>
      new Promise<WebSocketConnectionLike>((resolve) => {
        resolveLate = resolve;
      });

    let closeErrKind: string | undefined;
    openWebSocketSession({
      url: "wss://slow.test/ws",
      headers: {},
      timeoutMs: 30,
      connectImpl,
      callbacks: {
        onOpen: () => {},
        onMessage: () => {},
        onClose: (info) => {
          closeErrKind = info.error?.kind;
        },
      },
    });

    await waitFor(() => closeErrKind === "timeout");

    // Late resolution after timeout must immediately close & dispose
    resolveLate(lateConn);
    await waitFor(() => lateConn.disposeCount === 1);
    expect(lateConn.closeCalls.length).toBe(1);
  });

  test("reports abnormal read errors and disposes connection", async () => {
    const mockConn = new MockWebSocketConnection();
    let opened = false;
    let errMsg = "";

    openWebSocketSession({
      url: "wss://drop.test/ws",
      headers: {},
      timeoutMs: 5000,
      connectImpl: async () => mockConn,
      callbacks: {
        onOpen: () => {
          opened = true;
        },
        onMessage: () => {},
        onClose: (info) => {
          errMsg = info.error?.message ?? "";
        },
      },
    });

    await waitFor(() => opened);
    mockConn.pushError(new Error("ECONNRESET"));
    await waitFor(() => errMsg.includes("ECONNRESET"));
    expect(mockConn.disposeCount).toBe(1);
  });
});
