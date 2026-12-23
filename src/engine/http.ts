import type {
  HttpResponseData,
  RawBodyLanguage,
  RequestDraft,
  RequestExecutionError,
  ResponseHeader,
} from "../types/models";
import { mergeCookieHeaderValue, parseSetCookieHeaders } from "./format";
import type { AppliedAuth, AuthError, AuthRuntime } from "./auth";
import { applyAuth, detectNativeAuthSigner, signUpFront } from "./auth";
import type { TimedResponse } from "./transport";
import { isNativeFetch } from "./transport";

export { encodeBase64Utf8 } from "./auth";
import { appendQueryParamToUrl, applyPathVariables, normalizeRequestUrl } from "./url";
import {
  findUnresolvedVariables,
  interpolateDraft,
  interpolateString,
} from "./variables";

export interface SentRequestSnapshot {
  method: RequestDraft["method"];
  url: string;
  headers: ResponseHeader[];
  bodyPreview: string;
}

export interface ExecuteHttpOptions {
  variables?: Record<string, string>;
  signal?: AbortSignal;
  /** Optional fetch implementation override (primarily for deterministic testing). */
  fetchImpl?: typeof fetch;
  /** OAuth 2.0 tokens and signing for the request's auth. */
  auth?: AuthRuntime;
}

export type ExecuteHttpResult =
  | {
      ok: true;
      response: HttpResponseData;
      resolvedUrl: string;
      sentRequest: SentRequestSnapshot;
    }
  | {
      ok: false;
      error: RequestExecutionError;
      resolvedUrl: string;
      sentRequest?: SentRequestSnapshot;
    };

const MAX_BODY_PREVIEW_CHARS = 65536;

function truncatePreview(text: string): string {
  if (text.length <= MAX_BODY_PREVIEW_CHARS) return text;
  return `${text.slice(0, MAX_BODY_PREVIEW_CHARS)}\n… [truncated ${text.length - MAX_BODY_PREVIEW_CHARS} chars]`;
}

function snapshotHeaders(headers: Headers): ResponseHeader[] {
  const list: ResponseHeader[] = [];
  headers.forEach((value, name) => {
    list.push({ name, value });
  });
  return list;
}

function buildBodyPreview(draft: RequestDraft, canHaveBody: boolean): string {
  if (!canHaveBody) return "";
  if (draft.body.mode === "raw") {
    return truncatePreview(draft.body.raw);
  }
  if (draft.body.mode === "urlencoded") {
    const params = new URLSearchParams();
    for (const row of draft.body.urlencoded) {
      if (row.enabled && (row.key.length > 0 || row.value.length > 0)) {
        params.append(row.key, row.value);
      }
    }
    return truncatePreview(params.toString());
  }
  if (draft.body.mode === "formdata") {
    const lines: string[] = [];
    for (const row of draft.body.formdata) {
      if (!row.enabled || !row.key.trim()) continue;
      if (row.type === "file") {
        lines.push(`${row.key}: [File: ${row.fileName || row.file?.name || "(missing)"}]`);
      } else {
        lines.push(`${row.key}: ${row.value}`);
      }
    }
    return truncatePreview(lines.join("\n"));
  }
  return "";
}

const RAW_LANGUAGE_CONTENT_TYPES: Record<RawBodyLanguage, string> = {
  json: "application/json",
  xml: "application/xml",
  html: "text/html",
  text: "text/plain",
};

const HTTP_STATUS_TEXT: Record<number, string> = {
  100: "Continue",
  101: "Switching Protocols",
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No Content",
  206: "Partial Content",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  304: "Not Modified",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  408: "Request Timeout",
  409: "Conflict",
  410: "Gone",
  415: "Unsupported Media Type",
  422: "Unprocessable Entity",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

function buildTargetUrl(
  rawDraft: RequestDraft,
  resolvedDraft: RequestDraft,
  variables: Record<string, string>,
  authQuery: { key: string; value: string }[],
): string {
  if (!resolvedDraft.url.trim()) return "";
  const rawUrl = applyPathVariables(rawDraft.url, resolvedDraft.pathVariables);
  const resolvedUrl = applyPathVariables(resolvedDraft.url, resolvedDraft.pathVariables);

  let targetUrl: string;
  if (rawDraft.params.length > 0) {
    const hashIdx = rawUrl.indexOf("#");
    const rawHash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : "";
    const rawWithoutHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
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
    targetUrl = resolvedUrl;
  }

  for (const q of authQuery) {
    targetUrl = appendQueryParamToUrl(targetUrl, q.key, q.value);
  }

  return normalizeRequestUrl(targetUrl);
}

/** The bytes a request-dependent signature covers; `null` when the body cannot be read up front. */
async function bodyBytesForSigning(body: BodyInit | null | undefined): Promise<Uint8Array | null> {
  if (body === undefined || body === null) return new Uint8Array(0);
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return new TextEncoder().encode(body.toString());
  }
  return null;
}

function validateHttpUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return `Unsupported URL protocol "${parsed.protocol}". Only http:// and https:// are supported.`;
    }
    if (!parsed.hostname) {
      return `Invalid request URL: "${url}"`;
    }
    // Check raw authority for unresolved {{variable}} templates (some URL parsers
    // percent-encode `{` / `}` in hostnames instead of throwing).
    const schemeEnd = url.indexOf("://");
    if (schemeEnd >= 0) {
      const rest = url.slice(schemeEnd + 3);
      const authEnd = rest.search(/[/?#]/);
      const authority = authEnd >= 0 ? rest.slice(0, authEnd) : rest;
      const unresolvedInHost = findUnresolvedVariables(authority, {});
      if (unresolvedInHost.length > 0) {
        return `Invalid request URL (unresolved variables: ${unresolvedInHost.map((v) => `{{${v}}}`).join(", ")}): "${url}"`;
      }
      if (/[{}\s]/.test(authority)) {
        return `Invalid request URL: "${url}"`;
      }
    }
    return null;
  } catch {
    const unresolved = findUnresolvedVariables(url, {});
    if (unresolved.length > 0) {
      return `Invalid request URL (unresolved variables: ${unresolved.map((v) => `{{${v}}}`).join(", ")}): "${url}"`;
    }
    return `Invalid request URL: "${url}"`;
  }
}

function decodeResponseBody(bytes: Uint8Array, contentType: string): string {
  if (bytes.byteLength === 0) return "";
  const charsetMatch = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType);
  if (charsetMatch) {
    try {
      return new TextDecoder(charsetMatch[1], { fatal: false }).decode(bytes);
    } catch {
      // Unsupported label — fall back to UTF-8 below
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  if (e.name === "TimeoutError") return true;
  if (typeof e.message === "string" && /timed?\s*out/i.test(e.message)) {
    return true;
  }
  return false;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown };
  return e.name === "AbortError";
}

/**
 * Executes a real CORS-free HTTP request via NSH's native `fetch`.
 * Supports all 7 HTTP methods, `{{variable}}` interpolation, Bearer / UTF-8 Basic /
 * API Key (header or query) auth, Raw / URL-encoded / FormData (text + File) bodies,
 * `AbortSignal.any([userSignal, AbortSignal.timeout(timeoutMs)])`, redirect control,
 * and macOS comma-safe `Set-Cookie` parsing.
 */
export async function executeHttpRequest(
  draft: RequestDraft,
  options?: ExecuteHttpOptions,
): Promise<ExecuteHttpResult> {
  // A saved request's large body is read from storage before it is sent
  // (`WorkspaceStore.completeDraft`); never send it empty.
  if (draft.body.rawOmitted) {
    return {
      ok: false,
      resolvedUrl: "",
      error: {
        kind: "unknown",
        message: "The request body is not loaded.",
        elapsedMs: 0,
        timestamp: Date.now(),
      },
    };
  }
  const variables = options?.variables ?? {};
  const resolved = interpolateDraft(draft, variables);

  let applied: AppliedAuth;
  try {
    applied = await applyAuth(resolved.auth, options?.auth);
  } catch (err) {
    return {
      ok: false,
      resolvedUrl: buildTargetUrl(draft, resolved, variables, []),
      error: {
        kind: "unknown",
        message: err instanceof Error ? err.message : String(err),
        ...((err as AuthError | null)?.code ? { code: (err as AuthError).code } : {}),
        elapsedMs: 0,
        timestamp: Date.now(),
      },
    };
  }
  const targetUrl = buildTargetUrl(draft, resolved, variables, applied.query);

  if (!targetUrl) {
    return {
      ok: false,
      resolvedUrl: "",
      error: {
        kind: "invalid_url",
        message: "Request URL is empty.",
        elapsedMs: 0,
        timestamp: Date.now(),
      },
    };
  }

  const urlError = validateHttpUrl(targetUrl);
  if (urlError) {
    return {
      ok: false,
      resolvedUrl: targetUrl,
      error: {
        kind: "invalid_url",
        message: urlError,
        elapsedMs: 0,
        timestamp: Date.now(),
      },
    };
  }

  const userSignal = options?.signal;
  if (userSignal?.aborted) {
    return {
      ok: false,
      resolvedUrl: targetUrl,
      error: {
        kind: "aborted",
        message: "Request cancelled.",
        elapsedMs: 0,
        timestamp: Date.now(),
      },
    };
  }

  // Construct headers & track explicit user headers (case-insensitive)
  const headers = new Headers();
  const explicitHeaderNames = new Set<string>();
  try {
    for (const h of resolved.headers) {
      const name = h.key.trim();
      if (h.enabled && name.length > 0) {
        headers.append(name, h.value);
        explicitHeaderNames.add(name.toLowerCase());
      }
    }

    // Auth headers unless the request sets them itself
    for (const h of applied.headers) {
      if (!explicitHeaderNames.has(h.name.toLowerCase())) {
        headers.set(h.name, h.value);
      }
    }

    // Serialize enabled request cookies and merge with any explicit Cookie header
    const mergedCookie = mergeCookieHeaderValue(
      headers.get("cookie"),
      resolved.cookies,
    );
    if (mergedCookie.length > 0) {
      headers.set("Cookie", mergedCookie);
    }
  } catch (err) {
    return {
      ok: false,
      resolvedUrl: targetUrl,
      error: {
        kind: "unknown",
        message:
          err instanceof Error
            ? `Invalid header configuration: ${err.message}`
            : "Invalid header configuration.",
        elapsedMs: 0,
        timestamp: Date.now(),
      },
    };
  }

  // Construct request body (strictly omitted for GET and HEAD)
  const method = resolved.method;
  const canHaveBody = method !== "GET" && method !== "HEAD";
  let body: BodyInit | undefined;

  if (canHaveBody) {
    if (resolved.body.mode === "raw") {
      body = resolved.body.raw;
      if (!explicitHeaderNames.has("content-type")) {
        const defaultCt = RAW_LANGUAGE_CONTENT_TYPES[resolved.body.rawLanguage];
        if (defaultCt) {
          headers.set("Content-Type", defaultCt);
        }
      }
    } else if (resolved.body.mode === "urlencoded") {
      const formParams = new URLSearchParams();
      for (const row of resolved.body.urlencoded) {
        if (row.enabled && (row.key.length > 0 || row.value.length > 0)) {
          formParams.append(row.key, row.value);
        }
      }
      body = formParams;
      if (!explicitHeaderNames.has("content-type")) {
        headers.set(
          "Content-Type",
          "application/x-www-form-urlencoded;charset=UTF-8",
        );
      }
    } else if (resolved.body.mode === "formdata") {
      const fd = new FormData();
      for (const row of resolved.body.formdata) {
        if (!row.enabled || !row.key.trim()) continue;
        if (row.type === "file") {
          if (row.file) {
            fd.append(row.key, row.file, row.fileName || row.file.name);
          }
        } else {
          fd.append(row.key, row.value);
        }
      }
      body = fd;
      // Leave Content-Type unset so fetch generates the multipart boundary automatically
    }
  }

  // Combine user cancellation signal with timeout signal
  const timeoutMs = resolved.settings.timeoutMs;
  const hasTimeout =
    typeof timeoutMs === "number" &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0;
  const timeoutSignal = hasTimeout ? AbortSignal.timeout(timeoutMs) : undefined;

  let combinedSignal: AbortSignal | undefined;
  if (userSignal && timeoutSignal) {
    combinedSignal = AbortSignal.any([userSignal, timeoutSignal]);
  } else {
    combinedSignal = userSignal ?? timeoutSignal;
  }

  const init: RequestInit = {
    method,
    headers,
    redirect: resolved.settings.followRedirects ? "follow" : "manual",
  };
  if (combinedSignal) {
    init.signal = combinedSignal;
  }
  if (canHaveBody && body !== undefined) {
    init.body = body;
  }

  const fetchFn = options?.fetchImpl ?? fetch;
  let fetchUrl = targetUrl;
  if (applied.dynamic) {
    if (isNativeFetch(fetchFn)) {
      // The engine signs every hop with the body as sent.
      (init as RequestInit & { rustmanAuth?: string }).rustmanAuth = JSON.stringify(applied.dynamic);
    } else {
      try {
        const signer = options?.auth?.signer !== undefined ? options.auth.signer : detectNativeAuthSigner();
        const signed = await signUpFront(
          applied.dynamic,
          { method, url: targetUrl, headers: snapshotHeaders(headers) },
          await bodyBytesForSigning(init.body),
          signer,
        );
        for (const h of signed.headers) headers.set(h.name, h.value);
        if (signed.url) fetchUrl = signed.url;
        if (signed.bodyText !== undefined) init.body = signed.bodyText;
      } catch (err) {
        return {
          ok: false,
          resolvedUrl: targetUrl,
          error: {
            kind: "unknown",
            message: err instanceof Error ? err.message : String(err),
            elapsedMs: 0,
            timestamp: Date.now(),
          },
        };
      }
    }
  }

  const sentRequest: SentRequestSnapshot = {
    method,
    url: fetchUrl,
    headers: snapshotHeaders(headers),
    bodyPreview: buildBodyPreview(resolved, canHaveBody),
  };

  const t0 = performance.now();

  try {
    const resp = await fetchFn(fetchUrl, init);
    const bytes =
      typeof resp.bytes === "function"
        ? await resp.bytes()
        : new Uint8Array(await resp.arrayBuffer());
    const elapsedMs = Math.max(0, Math.round(performance.now() - t0));
    const contentType = resp.headers.get("content-type") ?? "";
    const bodyText = decodeResponseBody(bytes, contentType);

    const respHeaders: ResponseHeader[] = [];
    resp.headers.forEach((value, name) => {
      respHeaders.push({ name, value });
    });

    let rawSetCookies: string[] = [];
    if (typeof resp.headers.getSetCookie === "function") {
      rawSetCookies = resp.headers.getSetCookie();
    }
    if (rawSetCookies.length === 0) {
      const fallbackSetCookie = resp.headers.get("set-cookie");
      if (fallbackSetCookie) {
        rawSetCookies = [fallbackSetCookie];
      }
    }
    const cookies = parseSetCookieHeaders(rawSetCookies);
    const timings = (resp as Response & TimedResponse).timings;

    return {
      ok: true,
      resolvedUrl: targetUrl,
      sentRequest,
      response: {
        status: resp.status,
        statusText: resp.statusText || HTTP_STATUS_TEXT[resp.status] || "",
        ok: resp.ok,
        finalUrl: resp.url || targetUrl,
        redirected: Boolean(resp.redirected),
        elapsedMs,
        sizeBytes: bytes.byteLength,
        contentType,
        headers: respHeaders,
        cookies,
        bodyText,
        timestamp: Date.now(),
        ...(timings ? { timings } : {}),
      },
    };
  } catch (err) {
    const elapsedMs = Math.max(0, Math.round(performance.now() - t0));
    if (userSignal?.aborted) {
      return {
        ok: false,
        resolvedUrl: targetUrl,
        sentRequest,
        error: {
          kind: "aborted",
          message: "Request cancelled.",
          elapsedMs,
          timestamp: Date.now(),
        },
      };
    }
    if (
      timeoutSignal?.aborted ||
      isTimeoutError(err) ||
      isTimeoutError(combinedSignal?.reason)
    ) {
      return {
        ok: false,
        resolvedUrl: targetUrl,
        sentRequest,
        error: {
          kind: "timeout",
          message: `Request timed out after ${timeoutMs} ms.`,
          elapsedMs,
          timestamp: Date.now(),
        },
      };
    }
    if (isAbortError(err)) {
      return {
        ok: false,
        resolvedUrl: targetUrl,
        sentRequest,
        error: {
          kind: "aborted",
          message: "Request cancelled.",
          elapsedMs,
          timestamp: Date.now(),
        },
      };
    }

    const msg =
      err instanceof Error && err.message
        ? err.message
        : String(err) || "Network request failed.";
    return {
      ok: false,
      resolvedUrl: targetUrl,
      sentRequest,
      error: {
        kind: "network",
        message: msg,
        elapsedMs,
        timestamp: Date.now(),
      },
    };
  }
}
