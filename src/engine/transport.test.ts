import { describe, expect, test } from "nsh/test";
import type { HttpRequestInit, HttpResponseOut } from "rustman/native";
import { createNetworkStore } from "../net";
import type { NetworkNativeBridge } from "../net";
import { createMemoryStoreAdapter } from "../storage/adapter";
import { createBlankRequestDraft, createFormDataRow, createKeyValueRow } from "../types/models";
import { executeHttpRequest } from "./http";
import { appendJarCookies } from "./websocket";
import { createNativeFetch, serializeRequestBody } from "./transport";

interface Call {
  init: HttpRequestInit;
  body: Uint8Array | null;
}

function nativeResponse(overrides: Partial<HttpResponseOut> = {}): HttpResponseOut {
  return {
    status: 200,
    statusText: "OK",
    url: "https://api.test/items",
    redirected: false,
    redirects: [],
    httpVersion: "HTTP/2",
    headers: [
      { name: "content-type", value: "application/json" },
      { name: "content-encoding", value: "gzip" },
      { name: "set-cookie", value: "a=1; Path=/" },
      { name: "set-cookie", value: "b=2; Path=/" },
    ],
    body: new TextEncoder().encode('{"ok":true}'),
    wireBytes: 31,
    timings: {
      dnsMs: 3,
      connectMs: 12,
      ttfbMs: 40,
      downloadMs: 2,
      totalMs: 57,
      reusedConnection: false,
    },
    ...overrides,
  };
}

function fakeBridge(respond: (call: Call) => Promise<HttpResponseOut> | HttpResponseOut = () => nativeResponse()) {
  const calls: Call[] = [];
  const cancelled: string[] = [];
  const bridge = {
    async execute(init: HttpRequestInit, body?: Uint8Array | null) {
      const call = { init, body: body ?? null };
      calls.push(call);
      return respond(call);
    },
    cancel(requestId: string) {
      cancelled.push(requestId);
      return true;
    },
  };
  return { bridge, calls, cancelled };
}

function decode(bytes: Uint8Array | null): string {
  return bytes ? new TextDecoder().decode(bytes) : "";
}

describe("native fetch adapter", () => {
  test("sends the request through the bridge and maps the response for executeHttpRequest", async () => {
    const { bridge, calls } = fakeBridge();
    const fetchImpl = createNativeFetch(bridge, { jarId: "workspace" });
    const result = await executeHttpRequest(
      createBlankRequestDraft({
        method: "POST",
        url: "https://api.test/items",
        headers: [createKeyValueRow("X-Trace", "t1")],
        body: {
          mode: "raw",
          rawLanguage: "json",
          raw: '{"name":"x"}',
          urlencoded: [],
          formdata: [],
        },
        settings: { timeoutMs: 0, followRedirects: false },
      }),
      { fetchImpl },
    );

    expect(calls).toHaveLength(1);
    const { init, body } = calls[0];
    expect(init.method).toBe("POST");
    expect(init.url).toBe("https://api.test/items");
    expect(init.followRedirects).toBe(false);
    expect(init.jarId).toBe("workspace");
    expect(init.headers.find((h) => h.name.toLowerCase() === "x-trace")?.value).toBe("t1");
    expect(init.headers.find((h) => h.name.toLowerCase() === "content-type")?.value).toBe(
      "application/json",
    );
    expect(decode(body)).toBe('{"name":"x"}');

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.response.status).toBe(200);
    expect(result.response.bodyText).toBe('{"ok":true}');
    expect(result.response.sizeBytes).toBe(11);
    expect(result.response.cookies.map((c) => c.name)).toEqual(["a", "b"]);
    expect(result.response.headers.filter((h) => h.name === "set-cookie")).toHaveLength(2);
    expect(result.response.timings).toEqual({
      dnsMs: 3,
      connectMs: 12,
      ttfbMs: 40,
      downloadMs: 2,
      totalMs: 57,
      reusedConnection: false,
      httpVersion: "HTTP/2",
      wireBytes: 31,
      redirects: [],
    });
  });

  test("serializes form-data with files, url-encoded and text bodies like fetch", async () => {
    const form = new FormData();
    form.append("note", 'say "hi"');
    form.append("upload", new File([new TextEncoder().encode("PNGDATA")], "a.png", { type: "image/png" }));
    const multipart = await serializeRequestBody(form);
    const text = decode(multipart.bytes);
    const boundary = multipart.contentType?.split("boundary=")[1] ?? "";
    expect(boundary.length > 10).toBe(true);
    expect(text).toContain(`--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nsay "hi"\r\n`);
    expect(text).toContain(
      `Content-Disposition: form-data; name="upload"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nPNGDATA\r\n`,
    );
    expect(text.endsWith(`--${boundary}--\r\n`)).toBe(true);

    const params = await serializeRequestBody(new URLSearchParams({ q: "a b" }));
    expect(decode(params.bytes)).toBe("q=a+b");
    expect(params.contentType).toBe("application/x-www-form-urlencoded;charset=UTF-8");

    const plain = await serializeRequestBody("héllo");
    expect(plain.contentType).toBe("text/plain;charset=UTF-8");
    expect(plain.bytes?.byteLength).toBe(6);
  });

  test("form-data requests get a multipart content type with their boundary", async () => {
    const { bridge, calls } = fakeBridge();
    const row = createFormDataRow("file", "", "file");
    row.file = new File([new TextEncoder().encode("abc")], "x.txt", { type: "text/plain" });
    row.fileName = "x.txt";
    await executeHttpRequest(
      createBlankRequestDraft({
        method: "POST",
        url: "https://api.test/upload",
        body: { mode: "formdata", rawLanguage: "json", raw: "", urlencoded: [], formdata: [row] },
      }),
      { fetchImpl: createNativeFetch(bridge) },
    );
    const contentType = calls[0].init.headers.find((h) => h.name === "Content-Type")?.value ?? "";
    expect(contentType.startsWith("multipart/form-data; boundary=")).toBe(true);
    expect(decode(calls[0].body)).toContain('filename="x.txt"');
  });

  test("cancellation reaches the engine and engine errors map to request error kinds", async () => {
    let release: (() => void) | null = null;
    const { bridge, calls, cancelled } = fakeBridge(
      () =>
        new Promise<HttpResponseOut>((_resolve, reject) => {
          release = () => reject(Object.assign(new Error("Request cancelled."), { code: "ERR_ABORTED" }));
        }),
    );
    const ctrl = new AbortController();
    const pending = executeHttpRequest(createBlankRequestDraft({ url: "https://api.test/slow" }), {
      fetchImpl: createNativeFetch(bridge),
      signal: ctrl.signal,
    });
    // Abort once the request reached the engine (auth is resolved first).
    while (calls.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
    ctrl.abort();
    expect(cancelled).toHaveLength(1);
    (release as (() => void) | null)?.();
    const aborted = await pending;
    expect(aborted.ok ? "" : aborted.error.kind).toBe("aborted");

    const failing = (code: string, message: string) =>
      createNativeFetch(
        fakeBridge(() => {
          throw Object.assign(new Error(message), { code });
        }).bridge,
      );
    const timeout = await executeHttpRequest(createBlankRequestDraft({ url: "https://api.test/a" }), {
      fetchImpl: failing("ETIMEDOUT", "Request timed out after 10 ms."),
    });
    expect(timeout.ok ? "" : timeout.error.kind).toBe("timeout");
    const network = await executeHttpRequest(createBlankRequestDraft({ url: "https://api.test/a" }), {
      fetchImpl: failing("ENETWORK", "error sending request: Connection refused (os error 61)"),
    });
    expect(network.ok ? "" : network.error.kind).toBe("network");
    expect(network.ok ? "" : network.error.message).toContain("Connection refused");
  });
});

// ---------------------------------------------------------------------------
// Network store
// ---------------------------------------------------------------------------

function fakeNetworkBridge() {
  const log: string[] = [];
  let jar = "";
  const bridge: NetworkNativeBridge = {
    async execute(init) {
      log.push(`execute:${init.jarId ?? ""}`);
      return nativeResponse({ url: init.url });
    },
    cancel: () => true,
    async createJar() {
      return "jar-1";
    },
    async dropJar() {
      return true;
    },
    async listCookies() {
      return jar
        ? [{ name: "sid", value: jar, domain: "api.test", hostOnly: true, path: "/", secure: false, httpOnly: false }]
        : [];
    },
    async setCookie(_jarId, _url, setCookie) {
      log.push(`set:${setCookie}`);
      jar = setCookie.split(";")[0].split("=")[1] ?? "";
    },
    async deleteCookie(_jarId, domain, path, name) {
      log.push(`delete:${domain}${path}${name}`);
      jar = "";
      return true;
    },
    async clearCookies(_jarId, domain) {
      log.push(`clear:${domain ?? "*"}`);
      jar = "";
      return 1;
    },
    async exportJar() {
      log.push("export");
      return `{"jar":"${jar}"}`;
    },
    async importJar(_jarId, json) {
      log.push(`import:${json}`);
      return 1;
    },
    async cookieHeader(_jarId, url) {
      return jar ? `sid=${jar}` : `none-for-${url}`;
    },
  };
  return { bridge, log };
}

async function waitUntil(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("network store", () => {
  test("auto picks the engine only with a data directory, and preferences persist", async () => {
    const { bridge } = fakeNetworkBridge();
    const headless = createNetworkStore({ bridge, hasDataDir: false, storeAdapter: createMemoryStoreAdapter() });
    await waitUntil(() => headless.ready());
    expect(headless.engine()).toBe("system");

    const none = createNetworkStore({ bridge: null, hasDataDir: true, storeAdapter: createMemoryStoreAdapter() });
    await waitUntil(() => none.ready());
    expect(none.engine()).toBe("system");
    expect(none.nativeAvailable()).toBe(false);

    const adapter = createMemoryStoreAdapter();
    const notices: string[] = [];
    const app = createNetworkStore({
      bridge,
      hasDataDir: true,
      storeAdapter: adapter,
      onNotify: (text) => notices.push(text),
    });
    await waitUntil(() => app.ready());
    expect(app.engine()).toBe("native");
    expect(notices).toHaveLength(1);

    app.setEnginePreference("system");
    expect(app.engine()).toBe("system");
    await waitUntil(() => adapter.data.has("network-prefs"));
    const reopened = createNetworkStore({
      bridge,
      hasDataDir: true,
      storeAdapter: adapter,
      onNotify: (text) => notices.push(text),
    });
    await waitUntil(() => reopened.ready());
    expect(reopened.enginePreference()).toBe("system");
    expect(notices).toHaveLength(1);
  });

  test("restores the workspace jar, saves it after native requests and manages cookies", async () => {
    const { bridge, log } = fakeNetworkBridge();
    const adapter = createMemoryStoreAdapter();
    await adapter.writeJson("http-cookies", '{"jar":"saved"}');
    const net = createNetworkStore({
      bridge,
      hasDataDir: true,
      storeAdapter: adapter,
      jarSaveDebounceMs: 5,
    });
    await waitUntil(() => net.ready());
    expect(log).toContain('import:{"jar":"saved"}');

    await net.fetchImpl()("https://api.test/items");
    expect(log).toContain("execute:workspace");
    await waitUntil(() => log.includes("export"));

    expect(await net.addCookie("https://api.test/", "sid=abc; Path=/")).toBe(true);
    expect(net.cookies().map((c) => c.value)).toEqual(["abc"]);
    expect(await net.cookieHeaderFor("wss://api.test/socket")).toBe("sid=abc");

    await net.deleteCookie(net.cookies()[0]);
    expect(log).toContain("delete:api.test/sid");
    expect(net.cookies()).toEqual([]);

    await net.clearCookies("api.test");
    expect(log).toContain("clear:api.test");
    await net.flush();

    net.setEnginePreference("system");
    expect(await net.cookieHeaderFor("wss://api.test/socket")).toBe("");
  });
});

describe("WebSocket handshake cookies", () => {
  test("jar cookies follow the request's own and never shadow them", () => {
    const headers: Record<string, string> = { "X-Client": "1", cookie: "theme=dark; sid=mine" };
    appendJarCookies(headers, "sid=jar; lang=en");
    expect(headers.cookie).toBe("theme=dark; sid=mine; lang=en");

    const fresh: Record<string, string> = {};
    appendJarCookies(fresh, "a=1");
    expect(fresh).toEqual({ Cookie: "a=1" });
    appendJarCookies(fresh, "");
    expect(fresh).toEqual({ Cookie: "a=1" });
  });
});
