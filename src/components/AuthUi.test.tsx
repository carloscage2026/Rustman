import { expect, open, test } from "nsh/test";

const APP_ENTRY = "../../App.tsx";

function header(headers: Record<string, string>, name: string): string | undefined {
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? headers[key] : undefined;
}

test("Collection auth set in the scope inspector is inherited by new requests", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET https://api.rustman.test/secure": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: { ok: true },
      },
    },
  });

  await app.press("id:col-menu-0");
  await app.press("id:col-action-scripts");
  await app.press("id:scope-tab-auth");
  expect(app.shows("id:scope-pane-auth")).toBe(true);
  await app.press("id:scope-auth-type-select");
  // A collection has no parent to inherit from.
  expect(app.shows("id:scope-auth-type-opt-inherit")).toBe(false);
  await app.press("id:scope-auth-type-opt-bearer");
  await app.type("id:scope-auth-bearer-token", "col-token-1");

  // New requests in a collection inherit its auth.
  await app.press("id:col-menu-0");
  await app.press("id:col-action-new-request");
  await app.press("id:req-tab-auth");
  expect(app.shows("id:auth-pane-inherit")).toBe(true);
  expect(app.texts()).toContain('Bearer Token from collection "Starter APIs"');
  expect(app.texts()).toContain("↑Bearer");

  await app.type("id:request-url-input", "https://api.rustman.test/secure");
  await app.press("id:request-send-btn");
  await app.waitUntil(() => app.requests().some((r) => r.url.includes("/secure")));
  const sent = app.requests().find((r) => r.url.includes("/secure"));
  expect(header(sent?.headers ?? {}, "authorization")).toBe("Bearer col-token-1");
});

test("OAuth 2.0 client credentials: Get New Access Token, then requests send it", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "POST https://idp.rustman.test/token": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: { access_token: "cc-token-9", token_type: "Bearer", expires_in: 3600 },
      },
      "GET https://api.rustman.test/me": {
        status: 200,
        headers: { "content-type": "application/json" },
        body: { me: true },
      },
    },
  });

  await app.press("id:tabbar-new-btn");
  await app.type("id:request-url-input", "https://api.rustman.test/me");
  await app.press("id:req-tab-auth");
  await app.press("id:auth-type-select");
  await app.press("id:auth-type-opt-oauth2");
  await app.press("id:auth-oauth2-grant");
  await app.press("id:auth-oauth2-grant-opt-client_credentials");
  await app.type("id:auth-oauth2-token-url", "https://idp.rustman.test/token");
  await app.type("id:auth-oauth2-client-id", "rustman");
  await app.type("id:auth-oauth2-client-secret", "shh");
  await app.type("id:auth-oauth2-token-name", "CI token");

  await app.press("id:auth-oauth2-get-token");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith('Token "CI token"')));
  const tokenRequest = app.requests().find((r) => r.url.includes("/token"));
  expect(tokenRequest?.body).toContain("grant_type=client_credentials");
  expect(header(tokenRequest?.headers ?? {}, "authorization")).toBe(`Basic ${btoa("rustman:shh")}`);

  await app.press("id:request-send-btn");
  await app.waitUntil(() => app.requests().some((r) => r.url.includes("/me")));
  const sent = app.requests().find((r) => r.url.includes("/me"));
  expect(header(sent?.headers ?? {}, "authorization")).toBe("Bearer cc-token-9");

  // The token is listed in the token manager.
  await app.press("id:auth-oauth2-manage-tokens");
  expect(app.shows("id:workspace-tokens-pane")).toBe(true);
  expect(app.texts()).toContain("CI token");
});
