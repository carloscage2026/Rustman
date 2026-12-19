import type {
  HttpResponseData,
  RequestDraft,
  RequestExecutionError,
  ResponseHeader,
} from "../types/models";
import { parseSetCookieHeaders } from "./format";
import { normalizeRequestUrl } from "./url";
import { interpolateDraft } from "./variables";

export interface ExecuteHttpOptions {
  variables?: Record<string, string>;
  signal?: AbortSignal;
}

export type ExecuteHttpResult =
  | { ok: true; response: HttpResponseData; resolvedUrl: string }
  | { ok: false; error: RequestExecutionError; resolvedUrl: string };

/**
 * Executes a real CORS-free HTTP request via NSH's native `fetch`.
 * Stub baseline — full auth/body/timeout/cookie handling owned by `engine-builder`.
 */
export async function executeHttpRequest(
  draft: RequestDraft,
  options?: ExecuteHttpOptions,
): Promise<ExecuteHttpResult> {
  const resolved = interpolateDraft(draft, options?.variables ?? {});
  const targetUrl = normalizeRequestUrl(resolved.url);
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

  const headers = new Headers();
  for (const h of resolved.headers) {
    if (h.enabled && h.key.trim()) {
      headers.append(h.key.trim(), h.value);
    }
  }

  const method = resolved.method;
  const canHaveBody = method !== "GET" && method !== "HEAD";
  const body =
    canHaveBody && resolved.body.mode === "raw" ? resolved.body.raw : undefined;

  const t0 = performance.now();
  try {
    const resp = await fetch(targetUrl, {
      method,
      headers,
      body,
      redirect: resolved.settings.followRedirects ? "follow" : "manual",
      signal: options?.signal,
    });
    const bytes = await resp.bytes();
    const elapsedMs = Math.max(0, Math.round(performance.now() - t0));
    const bodyText = new TextDecoder().decode(bytes);
    const respHeaders: ResponseHeader[] = [];
    resp.headers.forEach((value, name) => {
      respHeaders.push({ name, value });
    });
    const cookies = parseSetCookieHeaders(
      typeof resp.headers.getSetCookie === "function"
        ? resp.headers.getSetCookie()
        : [],
    );

    return {
      ok: true,
      resolvedUrl: targetUrl,
      response: {
        status: resp.status,
        statusText: resp.statusText,
        ok: resp.ok,
        finalUrl: resp.url || targetUrl,
        redirected: resp.redirected,
        elapsedMs,
        sizeBytes: bytes.byteLength,
        contentType: resp.headers.get("content-type") ?? "",
        headers: respHeaders,
        cookies,
        bodyText,
        timestamp: Date.now(),
      },
    };
  } catch (err) {
    const elapsedMs = Math.max(0, Math.round(performance.now() - t0));
    const msg = err instanceof Error ? err.message : String(err);
    const isAbort =
      (err instanceof Error && err.name === "AbortError") ||
      Boolean(options?.signal?.aborted);
    return {
      ok: false,
      resolvedUrl: targetUrl,
      error: {
        kind: isAbort ? "aborted" : "network",
        message: isAbort ? "Request cancelled." : msg,
        elapsedMs,
        timestamp: Date.now(),
      },
    };
  }
}
