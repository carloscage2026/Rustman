/**
 * Fetch implementations for request execution.
 *
 * - `createNativeFetch`: Rustman's HTTP engine (`HttpEngine` of the Rust
 *   extension). It behaves the same on every OS, keeps cookies in a jar the
 *   caller picks (one per run, so runs do not share sessions), keeps
 *   `Content-Encoding` headers as sent and reports DNS / connect /
 *   first-byte / download timings.
 * - `systemFetch`: NSH's `fetch` (NSURLSession on macOS, ureq elsewhere),
 *   kept as a fallback, with the URL cache bypassed so repeated GETs reach
 *   the server.
 *
 * Both return objects with the members `executeHttpRequest` reads.
 */

import type { HttpRequestInit, HttpResponseOut } from "rustman/native";
import type { HttpTimingBreakdown } from "../types/models";

/** The part of the native `HttpEngine` module a fetch needs. */
export interface NativeHttpBridge {
  execute(init: HttpRequestInit, body?: Uint8Array | null): Promise<HttpResponseOut>;
  cancel(requestId: string): unknown;
}

export interface NativeFetchOptions {
  /** Cookie jar the requests read and write; none: only their own `Cookie` headers. */
  jarId?: string | null;
  /** Largest response body to accept (the engine's default is 100 MiB). */
  maxBodyBytes?: number;
  /** Called after each exchange that may have changed the jar. */
  onJarChanged?: () => void;
}

/** A fetch response with the timings of the native engine. */
export interface TimedResponse {
  timings?: HttpTimingBreakdown;
}

const NATIVE_FETCH = Symbol.for("rustman.nativeFetch");

/** Whether `fn` came from `createNativeFetch` (it signs request-dependent auth itself). */
export function isNativeFetch(fn: unknown): boolean {
  return typeof fn === "function" && (fn as unknown as Record<symbol, unknown>)[NATIVE_FETCH] === true;
}

let requestCounter = 0;

function nextRequestId(): string {
  requestCounter += 1;
  return `http-${Date.now().toString(36)}-${requestCounter.toString(36)}`;
}

function headerLines(init: HeadersInit | undefined): { name: string; value: string }[] {
  const lines: { name: string; value: string }[] = [];
  if (!init) return lines;
  if (typeof Headers !== "undefined" && init instanceof Headers) {
    init.forEach((value, name) => lines.push({ name, value }));
  } else if (Array.isArray(init)) {
    for (const pair of init) {
      if (pair.length >= 2) lines.push({ name: String(pair[0]), value: String(pair[1]) });
    }
  } else {
    for (const [name, value] of Object.entries(init as Record<string, string>)) {
      lines.push({ name, value: String(value) });
    }
  }
  return lines;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const p of parts) length += p.byteLength;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/** Escapes a multipart field or file name as browsers do. */
function escapeMultipartName(name: string): string {
  return name.replace(/"/g, "%22").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function multipartBoundary(): string {
  try {
    return `----RustmanFormBoundary${crypto.randomUUID().replace(/-/g, "")}`;
  } catch {
    return `----RustmanFormBoundary${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  }
}

async function encodeMultipart(form: FormData): Promise<{ bytes: Uint8Array; contentType: string }> {
  const boundary = multipartBoundary();
  const encoder = new TextEncoder();
  const entries: [string, FormDataEntryValue][] = [];
  form.forEach((value, key) => entries.push([key, value]));
  const parts: Uint8Array[] = [];
  for (const [key, value] of entries) {
    const name = escapeMultipartName(key);
    if (typeof value === "string") {
      parts.push(
        encoder.encode(
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
        ),
      );
      continue;
    }
    const file = value as File;
    const filename = escapeMultipartName(file.name || "blob");
    const type = file.type || "application/octet-stream";
    parts.push(
      encoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${type}\r\n\r\n`,
      ),
    );
    parts.push(new Uint8Array(await file.arrayBuffer()));
    parts.push(encoder.encode("\r\n"));
  }
  parts.push(encoder.encode(`--${boundary}--\r\n`));
  return { bytes: concatBytes(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

/**
 * The bytes a fetch body sends and the `Content-Type` fetch would give it
 * when the request sets none.
 */
export async function serializeRequestBody(
  body: BodyInit | null | undefined,
): Promise<{ bytes: Uint8Array | null; contentType: string | null }> {
  if (body === null || body === undefined) return { bytes: null, contentType: null };
  if (typeof body === "string") {
    return { bytes: new TextEncoder().encode(body), contentType: "text/plain;charset=UTF-8" };
  }
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return {
      bytes: new TextEncoder().encode(body.toString()),
      contentType: "application/x-www-form-urlencoded;charset=UTF-8",
    };
  }
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    return encodeMultipart(body);
  }
  if (body instanceof Uint8Array) return { bytes: body, contentType: null };
  if (body instanceof ArrayBuffer) return { bytes: new Uint8Array(body), contentType: null };
  if (ArrayBuffer.isView(body)) {
    return {
      bytes: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
      contentType: null,
    };
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return { bytes: new Uint8Array(await body.arrayBuffer()), contentType: body.type || null };
  }
  throw new TypeError("Unsupported request body type for Rustman's HTTP engine.");
}

/** Response headers as received: names in lowercase, each line kept. */
class NativeHeaders {
  private readonly lines: { name: string; value: string }[];

  constructor(lines: { name: string; value: string }[]) {
    this.lines = lines.map((l) => ({ name: l.name.toLowerCase(), value: l.value }));
  }

  get(name: string): string | null {
    const lower = name.toLowerCase();
    const values = this.lines.filter((l) => l.name === lower).map((l) => l.value);
    return values.length > 0 ? values.join(", ") : null;
  }

  has(name: string): boolean {
    const lower = name.toLowerCase();
    return this.lines.some((l) => l.name === lower);
  }

  forEach(callback: (value: string, name: string) => void): void {
    for (const line of this.lines) callback(line.value, line.name);
  }

  getSetCookie(): string[] {
    return this.lines.filter((l) => l.name === "set-cookie").map((l) => l.value);
  }
}

/**
 * The body as a `Uint8Array`. The native module returns one; values that
 * cross as JSON (stand-ins of `nsh test`) arrive as arrays or index-keyed
 * objects.
 */
function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  if (value && typeof value === "object") {
    return Uint8Array.from(Object.values(value as Record<string, number>));
  }
  return new Uint8Array(0);
}

function toResponse(out: HttpResponseOut): Response {
  const body = toBytes(out.body as unknown);
  const timings: HttpTimingBreakdown = {
    dnsMs: out.timings.dnsMs ?? null,
    connectMs: out.timings.connectMs ?? null,
    ttfbMs: out.timings.ttfbMs,
    downloadMs: out.timings.downloadMs,
    totalMs: out.timings.totalMs,
    reusedConnection: out.timings.reusedConnection,
    httpVersion: out.httpVersion,
    wireBytes: out.wireBytes,
    redirects: out.redirects.map((r) => ({ status: r.status, url: r.url })),
  };
  const response = {
    status: out.status,
    statusText: out.statusText,
    ok: out.status >= 200 && out.status < 300,
    url: out.url,
    redirected: out.redirected,
    headers: new NativeHeaders(out.headers),
    timings,
    bytes: async () => body,
    arrayBuffer: async () =>
      body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
    text: async () => new TextDecoder("utf-8", { fatal: false }).decode(body),
    json: async () => JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(body)) as unknown,
  };
  return response as unknown as Response;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

/** Maps the engine's coded errors onto the errors fetch throws. */
function toFetchError(err: unknown): Error {
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (code === "ETIMEDOUT") {
    const e = new Error(message);
    e.name = "TimeoutError";
    return e;
  }
  if (code === "ERR_ABORTED") {
    const e = new Error(message);
    e.name = "AbortError";
    return e;
  }
  const e = new TypeError(message);
  (e as TypeError & { code?: unknown }).code = code;
  return e;
}

/** A fetch that sends through Rustman's HTTP engine. */
export function createNativeFetch(
  bridge: NativeHttpBridge,
  options: NativeFetchOptions = {},
): typeof fetch {
  const nativeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) throw abortError(signal);

    const headers = headerLines(init?.headers);
    const serialized = await serializeRequestBody(init?.body);
    if (
      serialized.contentType &&
      !headers.some((h) => h.name.toLowerCase() === "content-type")
    ) {
      headers.push({ name: "Content-Type", value: serialized.contentType });
    }

    const requestId = nextRequestId();
    const onAbort = () => {
      void bridge.cancel(requestId);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const out = await bridge.execute(
        {
          requestId,
          method: (init?.method ?? "GET").toUpperCase(),
          url,
          headers,
          followRedirects: init?.redirect !== "manual",
          jarId: options.jarId ?? null,
          maxBodyBytes: options.maxBodyBytes ?? null,
          authJson: (init as (RequestInit & { rustmanAuth?: string }) | undefined)?.rustmanAuth ?? null,
        },
        serialized.bytes,
      );
      return toResponse(out);
    } catch (err) {
      if (signal?.aborted) throw abortError(signal);
      throw toFetchError(err);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (options.jarId) options.onJarChanged?.();
    }
  }) as typeof fetch;
  Object.defineProperty(nativeFetch, NATIVE_FETCH, { value: true });
  return nativeFetch;
}

/** NSH's fetch with the URL cache bypassed (NSURLSession would otherwise answer repeated GETs from it). */
export const systemFetch: typeof fetch = ((input: string | URL | Request, init?: RequestInit) =>
  fetch(input, { ...init, cache: init?.cache ?? "no-store" })) as typeof fetch;
