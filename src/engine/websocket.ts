import { connect as nativeWsConnect } from "websocket";
import type { WebSocketConnectOptions } from "websocket";
import type {
  RequestDraft,
  RequestExecutionError,
  WsFramePayloadType,
  WsMessageEntry,
  WsMessageFormat,
} from "../types/models";
import { createId } from "../types/models";
import { mergeCookieHeaderValue } from "./format";
import { encodeBase64Utf8 } from "./http";
import { appendQueryParamToUrl, normalizeWebSocketUrl } from "./url";
import {
  findUnresolvedVariables,
  interpolateDraft,
  interpolateString,
} from "./variables";

/** NSH 0.8.1 native WebSocket single-frame payload limit (8 MiB). */
export const MAX_WS_PAYLOAD_BYTES = 8 * 1024 * 1024;

/** RFC 6455 close reason limit (123 UTF-8 bytes). */
export const MAX_WS_CLOSE_REASON_BYTES = 123;

/** Graceful close wait cap so UI never stays stuck in "closing" if peer hangs. */
const CLOSE_GRACE_TIMEOUT_MS = 3000;

/**
 * Handshake-control and proxy headers refused by NSH's native `websocket.connect`.
 */
export const FORBIDDEN_WS_HANDSHAKE_HEADERS: ReadonlySet<string> = new Set([
  "upgrade",
  "connection",
  "host",
  "proxy-authorization",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-accept",
  "sec-websocket-extensions",
]);

/**
 * Minimal duck-typed interface matching NSH 0.8.1's `WebSocketConnection`.
 * Enables deterministic unit and UI tests without opening real sockets.
 */
export interface WebSocketConnectionLike {
  write(data: string | Uint8Array): Promise<void>;
  read(): Promise<string | Uint8Array | null>;
  close(code?: number | null, reason?: string | null): Promise<void>;
  readonly closeCode: number | null;
  readonly closeReason: string | null;
  dispose(): void;
}

export type WebSocketConnectFn = (
  url: string,
  options?: WebSocketConnectOptions | null,
) => Promise<WebSocketConnectionLike>;

export type PreparedWebSocketHandshake =
  | {
      ok: true;
      resolvedUrl: string;
      headers: Record<string, string>;
      warnings: string[];
    }
  | {
      ok: false;
      resolvedUrl: string;
      error: RequestExecutionError;
    };

export type EncodedWebSocketPayload =
  | {
      ok: true;
      payloadType: WsFramePayloadType;
      data: string | Uint8Array;
      text: string;
      hex?: string;
      base64?: string;
      sizeBytes: number;
    }
  | {
      ok: false;
      error: string;
    };

export interface WebSocketSessionCallbacks {
  onOpen: (info: { elapsedMs: number; resolvedUrl: string }) => void;
  onMessage: (entry: WsMessageEntry) => void;
  onClose: (info: {
    code: number | null;
    reason: string;
    wasClean: boolean;
    error?: RequestExecutionError;
  }) => void;
}

export interface OpenWebSocketSessionOptions {
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  connectImpl?: WebSocketConnectFn;
  callbacks: WebSocketSessionCallbacks;
}

// ---------------------------------------------------------------------------
// UTF-8, Hex & Base64 Payload Helpers
// ---------------------------------------------------------------------------

export function utf8ByteLength(text: string): number {
  if (!text) return 0;
  return new TextEncoder().encode(text).byteLength;
}

export function bytesToHex(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const parts: string[] = new Array(bytes.byteLength);
  for (let i = 0; i < bytes.byteLength; i++) {
    parts[i] = bytes[i].toString(16).padStart(2, "0");
  }
  return parts.join(" ");
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.byteLength));
    let part = "";
    for (let j = 0; j < slice.length; j++) {
      part += String.fromCharCode(slice[j]);
    }
    binary += part;
  }
  return btoa(binary);
}

export function decodeBinaryUtf8Preview(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export function parseHexBytes(
  input: string,
): { ok: true; bytes: Uint8Array } | { ok: false; error: string } {
  const cleaned = input
    .replace(/0x/gi, "")
    .replace(/[\s,:-]+/g, "");
  if (cleaned.length === 0) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  if (/[^0-9a-fA-F]/.test(cleaned)) {
    return {
      ok: false,
      error: "Invalid hex input: only hexadecimal characters (0-9, a-f) and separators are allowed.",
    };
  }
  if (cleaned.length % 2 !== 0) {
    return {
      ok: false,
      error: "Invalid hex input: expected an even number of hexadecimal digits.",
    };
  }
  const bytes = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return { ok: true, bytes };
}

export function decodeBase64Bytes(
  input: string,
): { ok: true; bytes: Uint8Array } | { ok: false; error: string } {
  const compact = input.replace(/\s+/g, "");
  if (!compact) {
    return { ok: true, bytes: new Uint8Array(0) };
  }
  if (compact.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    return {
      ok: false,
      error: "Invalid Base64 input.",
    };
  }
  try {
    const binary = atob(compact);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { ok: true, bytes };
  } catch {
    return {
      ok: false,
      error: "Invalid Base64 input.",
    };
  }
}

export function encodeWebSocketPayload(
  raw: string,
  format: WsMessageFormat,
  variables: Record<string, string> = {},
): EncodedWebSocketPayload {
  const interpolated = interpolateString(raw, variables);

  if (format === "text" || format === "json") {
    const sizeBytes = utf8ByteLength(interpolated);
    if (sizeBytes > MAX_WS_PAYLOAD_BYTES) {
      return {
        ok: false,
        error: `Message size (${sizeBytes} bytes) exceeds the 8 MiB frame limit.`,
      };
    }
    return {
      ok: true,
      payloadType: "text",
      data: interpolated,
      text: interpolated,
      sizeBytes,
    };
  }

  const parsed =
    format === "hex"
      ? parseHexBytes(interpolated)
      : decodeBase64Bytes(interpolated);

  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }

  if (parsed.bytes.byteLength > MAX_WS_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: `Binary frame size (${parsed.bytes.byteLength} bytes) exceeds the 8 MiB frame limit.`,
    };
  }

  return {
    ok: true,
    payloadType: "binary",
    data: parsed.bytes,
    text: decodeBinaryUtf8Preview(parsed.bytes),
    hex: bytesToHex(parsed.bytes),
    base64: bytesToBase64(parsed.bytes),
    sizeBytes: parsed.bytes.byteLength,
  };
}

export function sanitizeWsCloseCode(code?: number | null): number {
  if (
    typeof code === "number" &&
    Number.isInteger(code) &&
    (code === 1000 || (code >= 3000 && code <= 4999))
  ) {
    return code;
  }
  return 1000;
}

export function truncateWsCloseReason(reason?: string | null): string {
  if (!reason) return "";
  const encoder = new TextEncoder();
  if (encoder.encode(reason).byteLength <= MAX_WS_CLOSE_REASON_BYTES) {
    return reason;
  }
  let out = "";
  let total = 0;
  for (const ch of reason) {
    const len = encoder.encode(ch).byteLength;
    if (total + len > MAX_WS_CLOSE_REASON_BYTES) break;
    out += ch;
    total += len;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Handshake URL & Header Preparation
// ---------------------------------------------------------------------------

function buildWebSocketTargetUrl(
  rawDraft: RequestDraft,
  resolvedDraft: RequestDraft,
  variables: Record<string, string>,
): string {
  if (!resolvedDraft.url.trim()) return "";

  let targetUrl: string;
  if (rawDraft.params.length > 0) {
    const hashIdx = rawDraft.url.indexOf("#");
    const rawHash = hashIdx >= 0 ? rawDraft.url.slice(hashIdx) : "";
    const rawWithoutHash =
      hashIdx >= 0 ? rawDraft.url.slice(0, hashIdx) : rawDraft.url;
    const qIdx = rawWithoutHash.indexOf("?");
    const rawBase = qIdx >= 0 ? rawWithoutHash.slice(0, qIdx) : rawWithoutHash;

    const base = interpolateString(rawBase, variables);
    const hash = interpolateString(rawHash, variables);
    targetUrl = `${base}${hash}`;

    for (const p of resolvedDraft.params) {
      if (p.enabled && (p.key.length > 0 || p.value.length > 0)) {
        targetUrl = appendQueryParamToUrl(targetUrl, p.key, p.value);
      }
    }
  } else {
    targetUrl = resolvedDraft.url;
  }

  if (
    resolvedDraft.auth.type === "apikey" &&
    resolvedDraft.auth.apiKeyIn === "query" &&
    resolvedDraft.auth.apiKeyName.trim().length > 0
  ) {
    targetUrl = appendQueryParamToUrl(
      targetUrl,
      resolvedDraft.auth.apiKeyName.trim(),
      resolvedDraft.auth.apiKeyValue,
    );
  }

  return normalizeWebSocketUrl(targetUrl);
}

export function validateWebSocketUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return `Unsupported WebSocket protocol "${parsed.protocol}". Use ws:// or wss://.`;
    }
    if (!parsed.hostname) {
      return `Invalid WebSocket URL: "${url}"`;
    }
    const schemeEnd = url.indexOf("://");
    if (schemeEnd >= 0) {
      const rest = url.slice(schemeEnd + 3);
      const authEnd = rest.search(/[/?#]/);
      const authority = authEnd >= 0 ? rest.slice(0, authEnd) : rest;
      const unresolvedInHost = findUnresolvedVariables(authority, {});
      if (unresolvedInHost.length > 0) {
        return `Invalid WebSocket URL (unresolved variables: ${unresolvedInHost.map((v) => `{{${v}}}`).join(", ")}): "${url}"`;
      }
      if (/[{}\s]/.test(authority)) {
        return `Invalid WebSocket URL: "${url}"`;
      }
    }
    return null;
  } catch {
    const unresolved = findUnresolvedVariables(url, {});
    if (unresolved.length > 0) {
      return `Invalid WebSocket URL (unresolved variables: ${unresolved.map((v) => `{{${v}}}`).join(", ")}): "${url}"`;
    }
    return `Invalid WebSocket URL: "${url}"`;
  }
}

/**
 * Adds a cookie jar's `Cookie` header value to handshake headers: the
 * request's own cookies first, then the jar's cookies it does not name.
 */
export function appendJarCookies(headers: Record<string, string>, jarCookies: string): void {
  const jarPairs = jarCookies
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (jarPairs.length === 0) return;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === "cookie");
  const explicit = key ? headers[key] : "";
  const parts = explicit
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const named = new Set(parts.map((p) => p.split("=")[0].trim()));
  for (const pair of jarPairs) {
    if (!named.has(pair.split("=")[0].trim())) parts.push(pair);
  }
  headers[key ?? "Cookie"] = parts.join("; ");
}

export function prepareWebSocketHandshake(
  draft: RequestDraft,
  variables: Record<string, string> = {},
): PreparedWebSocketHandshake {
  const resolved = interpolateDraft(draft, variables);
  const targetUrl = buildWebSocketTargetUrl(draft, resolved, variables);

  if (!targetUrl) {
    return {
      ok: false,
      resolvedUrl: "",
      error: {
        kind: "invalid_url",
        message: "WebSocket URL is empty.",
        elapsedMs: 0,
        timestamp: Date.now(),
      },
    };
  }

  const urlErr = validateWebSocketUrl(targetUrl);
  if (urlErr) {
    return {
      ok: false,
      resolvedUrl: targetUrl,
      error: {
        kind: "invalid_url",
        message: urlErr,
        elapsedMs: 0,
        timestamp: Date.now(),
      },
    };
  }

  const headers: Record<string, string> = {};
  const canonicalKeyByLower = new Map<string, string>();
  const warnings: string[] = [];

  const setOrAppendHeader = (rawName: string, value: string) => {
    const name = rawName.trim();
    if (!name) return;
    const lower = name.toLowerCase();
    if (FORBIDDEN_WS_HANDSHAKE_HEADERS.has(lower)) {
      warnings.push(
        `Skipped reserved WebSocket handshake header "${name}".`,
      );
      return;
    }
    const existingKey = canonicalKeyByLower.get(lower);
    if (existingKey !== undefined) {
      if (lower === "cookie") {
        headers[existingKey] = `${headers[existingKey]}; ${value}`;
      } else {
        headers[existingKey] = `${headers[existingKey]}, ${value}`;
      }
    } else {
      canonicalKeyByLower.set(lower, name);
      headers[name] = value;
    }
  };

  for (const h of resolved.headers) {
    if (h.enabled && h.key.trim().length > 0) {
      setOrAppendHeader(h.key, h.value);
    }
  }

  // Apply authentication headers when not explicitly overridden
  if (
    resolved.auth.type === "bearer" &&
    resolved.auth.bearerToken.length > 0 &&
    !canonicalKeyByLower.has("authorization")
  ) {
    setOrAppendHeader("Authorization", `Bearer ${resolved.auth.bearerToken}`);
  } else if (
    resolved.auth.type === "basic" &&
    (resolved.auth.basicUsername.length > 0 ||
      resolved.auth.basicPassword.length > 0) &&
    !canonicalKeyByLower.has("authorization")
  ) {
    const encoded = encodeBase64Utf8(
      `${resolved.auth.basicUsername}:${resolved.auth.basicPassword}`,
    );
    setOrAppendHeader("Authorization", `Basic ${encoded}`);
  } else if (
    resolved.auth.type === "apikey" &&
    resolved.auth.apiKeyIn === "header" &&
    resolved.auth.apiKeyName.trim().length > 0
  ) {
    const keyName = resolved.auth.apiKeyName.trim();
    if (!canonicalKeyByLower.has(keyName.toLowerCase())) {
      setOrAppendHeader(keyName, resolved.auth.apiKeyValue);
    }
  }

  // Merge request cookies with any explicit Cookie header
  const existingCookieKey = canonicalKeyByLower.get("cookie");
  const existingCookieVal =
    existingCookieKey !== undefined ? headers[existingCookieKey] : null;
  const mergedCookie = mergeCookieHeaderValue(
    existingCookieVal,
    resolved.cookies,
  );
  if (mergedCookie.length > 0) {
    if (existingCookieKey !== undefined) {
      headers[existingCookieKey] = mergedCookie;
    } else {
      canonicalKeyByLower.set("cookie", "Cookie");
      headers.Cookie = mergedCookie;
    }
  }

  return {
    ok: true,
    resolvedUrl: targetUrl,
    headers,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Managed WebSocket Session
// ---------------------------------------------------------------------------

function classifyWsError(
  err: unknown,
  fallbackKind: RequestExecutionError["kind"] = "network",
): { kind: RequestExecutionError["kind"]; message: string } {
  if (err && typeof err === "object") {
    const e = err as { code?: unknown; name?: unknown; message?: unknown };
    const code = typeof e.code === "string" ? e.code : "";
    const msg =
      typeof e.message === "string" && e.message.trim().length > 0
        ? e.message
        : String(err);
    if (
      code === "ETIMEDOUT" ||
      e.name === "TimeoutError" ||
      /timed?\s*out/i.test(msg)
    ) {
      return { kind: "timeout", message: msg };
    }
    if (code === "ERR_ACCESS_DENIED") {
      return { kind: "network", message: `Access denied: ${msg}` };
    }
    if (code === "ERR_NSH_QUOTA_EXCEEDED") {
      return {
        kind: "network",
        message:
          "Maximum concurrent WebSocket connections (32) or send queue quota exceeded.",
      };
    }
    return { kind: fallbackKind, message: msg };
  }
  return {
    kind: fallbackKind,
    message: String(err) || "WebSocket connection failed.",
  };
}

export class WebSocketSession {
  private conn: WebSocketConnectionLike | null = null;
  private state: "connecting" | "open" | "closing" | "closed" = "connecting";
  private disposed = false;
  private closedNotified = false;
  private connectTimer: number | undefined;
  private readonly startedAt = performance.now();
  private readonly callbacks: WebSocketSessionCallbacks;

  constructor(private readonly options: OpenWebSocketSessionOptions) {
    this.callbacks = options.callbacks;
    void this.start();
  }

  private safeDispose(conn: WebSocketConnectionLike | null): void {
    if (!conn || this.disposed) return;
    this.disposed = true;
    try {
      conn.dispose();
    } catch {
      // Ignore double-dispose or already-freed native handle errors
    }
  }

  private notifyCloseOnce(info: {
    code: number | null;
    reason: string;
    wasClean: boolean;
    error?: RequestExecutionError;
  }): void {
    if (this.closedNotified) return;
    this.closedNotified = true;
    this.state = "closed";
    this.callbacks.onClose(info);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== undefined) {
      clearTimeout(this.connectTimer);
      this.connectTimer = undefined;
    }
  }

  private async start(): Promise<void> {
    const connectFn: WebSocketConnectFn =
      this.options.connectImpl ??
      ((url, opts) => nativeWsConnect(url, opts));
    const hasHeaders = Object.keys(this.options.headers).length > 0;
    const timeoutMs = this.options.timeoutMs;
    const hasTimeout =
      typeof timeoutMs === "number" &&
      Number.isFinite(timeoutMs) &&
      timeoutMs > 0;

    if (hasTimeout) {
      this.connectTimer = setTimeout(() => {
        this.connectTimer = undefined;
        if (this.state !== "connecting") return;
        const elapsedMs = Math.max(0, Math.round(performance.now() - this.startedAt));
        this.notifyCloseOnce({
          code: 1006,
          reason: "",
          wasClean: false,
          error: {
            kind: "timeout",
            message: `WebSocket handshake timed out after ${timeoutMs} ms.`,
            elapsedMs,
            timestamp: Date.now(),
          },
        });
      }, timeoutMs);
    }

    try {
      const conn = await connectFn(
        this.options.url,
        hasHeaders ? { headers: this.options.headers } : undefined,
      );
      this.clearConnectTimer();

      // Guard against late resolution after timeout or user cancel
      if (this.state !== "connecting") {
        try {
          await conn.close(1000, "");
        } catch {
          // Ignore close error on late cancelled socket
        }
        try {
          conn.dispose();
        } catch {
          // Ignore dispose error
        }
        return;
      }

      this.conn = conn;
      this.state = "open";
      const elapsedMs = Math.max(0, Math.round(performance.now() - this.startedAt));
      this.callbacks.onOpen({
        elapsedMs,
        resolvedUrl: this.options.url,
      });

      void this.runReadLoop(conn);
    } catch (err) {
      this.clearConnectTimer();
      if (this.state !== "connecting") return;
      const elapsedMs = Math.max(0, Math.round(performance.now() - this.startedAt));
      const { kind, message } = classifyWsError(err);
      this.notifyCloseOnce({
        code: 1006,
        reason: "",
        wasClean: false,
        error: {
          kind,
          message,
          elapsedMs,
          timestamp: Date.now(),
        },
      });
    }
  }

  private async runReadLoop(conn: WebSocketConnectionLike): Promise<void> {
    try {
      while (this.state === "open" || this.state === "closing") {
        const frame = await conn.read();
        if (frame === null) {
          const code = conn.closeCode ?? 1000;
          const reason = conn.closeReason ?? "";
          this.safeDispose(conn);
          this.conn = null;
          this.notifyCloseOnce({
            code,
            reason,
            wasClean: code !== 1006,
          });
          return;
        }

        const now = Date.now();
        if (typeof frame === "string") {
          this.callbacks.onMessage({
            id: createId("wsmsg"),
            timestamp: now,
            direction: "received",
            payloadType: "text",
            text: frame,
            sizeBytes: utf8ByteLength(frame),
          });
        } else {
          const bytes =
            frame instanceof Uint8Array ? frame : new Uint8Array(frame);
          this.callbacks.onMessage({
            id: createId("wsmsg"),
            timestamp: now,
            direction: "received",
            payloadType: "binary",
            text: decodeBinaryUtf8Preview(bytes),
            hex: bytesToHex(bytes),
            base64: bytesToBase64(bytes),
            sizeBytes: bytes.byteLength,
          });
        }
      }
    } catch (err) {
      const wasIntentional = this.state === "closing" || this.state === "closed";
      const code = conn.closeCode ?? (wasIntentional ? 1000 : 1006);
      const reason = conn.closeReason ?? "";
      this.safeDispose(conn);
      this.conn = null;

      if (wasIntentional) {
        this.notifyCloseOnce({ code, reason, wasClean: true });
      } else {
        const { kind, message } = classifyWsError(err);
        this.notifyCloseOnce({
          code,
          reason,
          wasClean: false,
          error: {
            kind,
            message,
            elapsedMs: Math.max(0, Math.round(performance.now() - this.startedAt)),
            timestamp: Date.now(),
          },
        });
      }
    }
  }

  async send(data: string | Uint8Array): Promise<void> {
    if (this.state !== "open" || !this.conn) {
      throw new Error("WebSocket is not connected.");
    }
    await this.conn.write(data);
  }

  async close(code?: number | null, reason?: string | null): Promise<void> {
    this.clearConnectTimer();

    if (this.state === "closed") return;

    if (this.state === "connecting") {
      const elapsedMs = Math.max(0, Math.round(performance.now() - this.startedAt));
      this.notifyCloseOnce({
        code: null,
        reason: "",
        wasClean: true,
        error: {
          kind: "aborted",
          message: "WebSocket connection cancelled.",
          elapsedMs,
          timestamp: Date.now(),
        },
      });
      return;
    }

    if (this.state === "closing") return;
    this.state = "closing";

    const conn = this.conn;
    if (!conn) {
      this.notifyCloseOnce({ code: 1000, reason: "", wasClean: true });
      return;
    }

    const safeCode = sanitizeWsCloseCode(code);
    const safeReason = truncateWsCloseReason(reason);

    let graceTimer: number | undefined;
    try {
      await Promise.race([
        conn.close(safeCode, safeReason),
        new Promise<void>((resolve) => {
          graceTimer = setTimeout(resolve, CLOSE_GRACE_TIMEOUT_MS);
        }),
      ]);
    } catch {
      // Fall through to guaranteed disposal & close notification
    } finally {
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
      }
    }

    const finalCode = conn.closeCode ?? safeCode;
    const finalReason = conn.closeReason ?? safeReason;
    this.safeDispose(conn);
    this.conn = null;
    this.notifyCloseOnce({
      code: finalCode,
      reason: finalReason,
      wasClean: true,
    });
  }

  /** Immediately tears down the session (used on tab close). */
  forceDispose(): void {
    this.clearConnectTimer();
    const conn = this.conn;
    this.conn = null;
    this.closedNotified = true;
    this.state = "closed";
    if (conn) {
      void conn.close(1000, "").catch(() => undefined).finally(() => {
        this.safeDispose(conn);
      });
    }
  }
}

export function openWebSocketSession(
  options: OpenWebSocketSessionOptions,
): WebSocketSession {
  return new WebSocketSession(options);
}
