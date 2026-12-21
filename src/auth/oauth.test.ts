import { describe, expect, test } from "nsh/test";
import { HttpEngine, OAuthCallback } from "rustman/native";
import { createMemoryStoreAdapter } from "../storage/adapter";
import type { OAuth2AuthConfig } from "../types/models";
import { createDefaultOAuth2Auth } from "../types/models";
import { createPkcePair, tokenFingerprint } from "./oauth2";
import { createOAuthStore } from "./oauthStore";
import type { CallbackBridge } from "./oauthStore";

interface TokenCall {
  params: URLSearchParams;
  authorization: string | null;
}

function tokenEndpoint(respond: (params: URLSearchParams, n: number) => Record<string, unknown> | { status: number; body: unknown }) {
  const calls: TokenCall[] = [];
  const impl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const params = new URLSearchParams(String(init?.body ?? ""));
    calls.push({ params, authorization: new Headers(init?.headers).get("authorization") });
    // Concurrent callers must share one request: answer after a tick.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const out = respond(params, calls.length);
    const status = "status" in out && typeof out.status === "number" ? out.status : 200;
    const body = "status" in out && typeof out.status === "number" ? (out as { body: unknown }).body : out;
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls, impl };
}

function cfg(overrides: Partial<OAuth2AuthConfig>): OAuth2AuthConfig {
  return {
    ...createDefaultOAuth2Auth(),
    accessTokenUrl: "https://idp.test/token",
    clientId: "client one",
    clientSecret: "s3cret",
    scope: "read",
    ...overrides,
  };
}

describe("OAuth 2.0 token store", () => {
  test("client credentials: fetched once for concurrent requests, stored, then reused", async () => {
    let now = 1_000_000;
    const { calls, impl } = tokenEndpoint(() => ({ access_token: "at-1", token_type: "Bearer", expires_in: 3600 }));
    const adapter = createMemoryStoreAdapter();
    const store = createOAuthStore({ storeAdapter: adapter, fetchImpl: () => impl, callback: null, now: () => now, skipHydration: true });
    const config = cfg({ grantType: "client_credentials" });

    const [a, b] = await Promise.all([
      store.getToken(config, { interactive: false }),
      store.getToken(config, { interactive: false }),
    ]);
    expect(a.accessToken).toBe("at-1");
    expect(b.accessToken).toBe("at-1");
    expect(calls).toHaveLength(1);
    expect(calls[0].params.get("grant_type")).toBe("client_credentials");
    expect(calls[0].params.get("scope")).toBe("read");
    // RFC 6749 §2.3.1: id and secret are form-encoded before base64.
    expect(calls[0].authorization).toBe(`Basic ${btoa("client+one:s3cret")}`);

    now += 60_000;
    await store.getToken(config, { interactive: false });
    expect(calls).toHaveLength(1);
    await store.flush();
    expect((await adapter.readJson<unknown[]>("oauth-tokens"))?.length).toBe(1);
    expect(store.tokenFor(config)?.expiresAt).toBe(1_000_000 + 3_600_000);
  });

  test("refreshes tokens about to expire, keeping the refresh token when the server sends none", async () => {
    let now = 0;
    const { calls, impl } = tokenEndpoint((params) =>
      params.get("grant_type") === "password"
        ? { access_token: "first", refresh_token: "rt-1", expires_in: 120 }
        : { access_token: "second", expires_in: 120 },
    );
    const store = createOAuthStore({ fetchImpl: () => impl, callback: null, now: () => now, skipHydration: true, storeAdapter: createMemoryStoreAdapter() });
    const config = cfg({ grantType: "password", username: "u", password: "p", clientAuth: "body" });

    expect((await store.getToken(config, { interactive: true })).accessToken).toBe("first");
    expect(calls[0].params.get("client_id")).toBe("client one");
    expect(calls[0].params.get("password")).toBe("p");

    now += 90_000; // within the 60 s refresh margin
    expect((await store.getToken(config, { interactive: true })).accessToken).toBe("second");
    expect(calls[1].params.get("grant_type")).toBe("refresh_token");
    expect(calls[1].params.get("refresh_token")).toBe("rt-1");
    expect(store.tokenFor(config)?.refreshToken).toBe("rt-1");
    expect(store.tokens()).toHaveLength(1);
  });

  test("authorization code with PKCE through a loopback redirect", async () => {
    const opened: string[] = [];
    let redirect: ((url: string) => void) | null = null;
    const callback: CallbackBridge = {
      async start(port, path) {
        expect(port).toBe(8765);
        expect(path).toBe("/callback");
        return { id: "cb-1", port: 49_152 };
      },
      wait: () => new Promise<string>((resolve) => (redirect = resolve)),
      cancel: () => true,
    };
    const { calls, impl } = tokenEndpoint(() => ({ access_token: "code-token", refresh_token: "r", expires_in: 600 }));
    const store = createOAuthStore({ fetchImpl: () => impl, callback, openUrl: (u) => opened.push(u), skipHydration: true, storeAdapter: createMemoryStoreAdapter() });
    const config = cfg({ grantType: "authorization_code", authUrl: "https://idp.test/authorize?tenant=t1", extraAuthParams: "prompt=consent" });

    await expect(store.getToken(config, { interactive: false })).rejects.toThrow(/needs a user/);

    const pending = store.obtainToken(config);
    while (!redirect) await new Promise((resolve) => setTimeout(resolve, 1));
    const auth = new URL(opened[0]);
    expect(auth.searchParams.get("tenant")).toBe("t1");
    expect(auth.searchParams.get("prompt")).toBe("consent");
    expect(auth.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:49152/callback");
    expect(auth.searchParams.get("code_challenge_method")).toBe("S256");
    expect(store.pendingAuthorization()?.mode).toBe("loopback");

    (redirect as (url: string) => void)(`http://127.0.0.1:49152/callback?code=abc&state=${auth.searchParams.get("state")}`);
    const token = await pending;
    expect(token.accessToken).toBe("code-token");
    expect(store.pendingAuthorization()).toBeNull();
    expect(calls[0].params.get("code")).toBe("abc");
    expect(calls[0].params.get("redirect_uri")).toBe("http://127.0.0.1:49152/callback");
    const verifier = calls[0].params.get("code_verifier") ?? "";
    expect(verifier.length).toBe(43);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(auth.searchParams.get("code_challenge")).toBe(challenge);
  });

  test("manual redirects check the state; refusals and mismatches are errors", async () => {
    const opened: string[] = [];
    const { impl } = tokenEndpoint(() => ({ access_token: "t" }));
    const store = createOAuthStore({ fetchImpl: () => impl, callback: null, openUrl: (u) => opened.push(u), skipHydration: true, storeAdapter: createMemoryStoreAdapter() });
    const config = cfg({ grantType: "authorization_code", authUrl: "https://idp.test/authorize", callbackUrl: "https://oauth.example.com/cb", usePkce: false });

    const forged = store.obtainToken(config);
    while (!store.pendingAuthorization()) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(store.pendingAuthorization()?.mode).toBe("manual");
    store.submitRedirectUrl("https://oauth.example.com/cb?code=x&state=forged");
    await expect(forged).rejects.toThrow(/state does not match/);

    const refused = store.obtainToken(config);
    while (!store.pendingAuthorization()) await new Promise((resolve) => setTimeout(resolve, 1));
    store.submitRedirectUrl("https://oauth.example.com/cb?error=access_denied&error_description=No");
    await expect(refused).rejects.toThrow(/access_denied \(No\)/);

    const cancelled = store.obtainToken(config);
    while (!store.pendingAuthorization()) await new Promise((resolve) => setTimeout(resolve, 1));
    store.cancelAuthorization();
    await expect(cancelled).rejects.toThrow(/cancelled/);
  });

  test("token errors carry the server's reason", async () => {
    const { impl } = tokenEndpoint(() => ({ status: 400, body: { error: "invalid_client", error_description: "Bad secret" } }));
    const store = createOAuthStore({ fetchImpl: () => impl, callback: null, skipHydration: true, storeAdapter: createMemoryStoreAdapter() });
    await expect(store.getToken(cfg({ grantType: "client_credentials" }), { interactive: true })).rejects.toThrow(
      "OAuth 2.0 token request failed: invalid_client (Bad secret)",
    );
  });

  test("fingerprints share tokens between configs asking for the same grant", () => {
    const a = cfg({ grantType: "client_credentials", tokenName: "A" });
    const b = cfg({ grantType: "client_credentials", tokenName: "B", headerPrefix: "Token" });
    expect(tokenFingerprint(a)).toBe(tokenFingerprint(b));
    expect(tokenFingerprint(a)).not.toBe(tokenFingerprint({ ...a, scope: "write" }));
  });

  test("plain PKCE uses the verifier as the challenge", async () => {
    const pair = await createPkcePair("plain");
    expect(pair.challenge).toBe(pair.verifier);
  });
});

describe("loopback redirect listener (native)", () => {
  test("receives the browser's request to the callback path and answers it", async () => {
    const listener = await OAuthCallback.start(0, "/cb", 5000);
    expect(listener.port > 0).toBe(true);
    const waiting = OAuthCallback.wait(listener.id);

    const other = await HttpEngine.execute(
      { requestId: "lb-1", method: "GET", url: `http://127.0.0.1:${listener.port}/other`, headers: [], followRedirects: false },
      null,
    );
    expect(other.status).toBe(404);
    const hit = await HttpEngine.execute(
      { requestId: "lb-2", method: "GET", url: `http://127.0.0.1:${listener.port}/cb?code=z&state=s`, headers: [], followRedirects: false },
      null,
    );
    expect(hit.status).toBe(200);
    expect(new TextDecoder().decode(hit.body)).toContain("Authorization received");
    expect(await waiting).toBe(`http://127.0.0.1:${listener.port}/cb?code=z&state=s`);
  });
});
