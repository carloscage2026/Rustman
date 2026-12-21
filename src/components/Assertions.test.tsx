import { expect, open, test } from "nsh/test";

const APP_ENTRY = "../../App.tsx";

test("Path variables and declarative assertions/extractors run with the request", async () => {
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET https://api.rustman.test/users/7": {
        status: 200,
        headers: { "content-type": "application/json", "x-trace": "tr-1" },
        body: { id: 7, token: "t-7", roles: ["admin", "dev"] },
      },
    },
  });

  await app.press("id:tabbar-new-btn");
  await app.type("id:request-url-input", "https://api.rustman.test/users/:id");

  // Path variables appear in the Params tab, derived from the URL.
  await app.press("id:req-tab-params");
  expect(app.shows("id:path-vars-section")).toBe(true);
  expect(app.texts()).toContain(":id");
  await app.type("id:path-var-value-0", "7");

  // A status assertion (the default row), a JSONPath assertion and an extractor.
  await app.press("id:req-tab-assertions");
  expect(app.shows("id:req-pane-assertions")).toBe(true);
  await app.press("id:req-checks-assert-add");
  await app.press("id:req-checks-assert-add");
  await app.press("id:req-checks-assert-source-1");
  await app.press("id:req-checks-assert-source-1-opt-jsonpath");
  await app.type("id:req-checks-assert-target-1", "$.roles");
  await app.press("id:req-checks-assert-op-1");
  await app.press("id:req-checks-assert-op-1-opt-contains");
  await app.clear("id:req-checks-assert-expected-1");
  await app.type("id:req-checks-assert-expected-1", "admin");

  await app.press("id:req-checks-extract-add");
  await app.type("id:req-checks-extract-expr-0", "$.token");
  await app.type("id:req-checks-extract-var-0", "userToken");
  expect(app.texts()).toContain("2");

  await app.press("id:request-send-btn");
  await app.waitUntil(() => app.texts().some((t) => t.includes("t-7")));

  await app.press("id:res-tab-tests");
  expect(app.texts()).toContain("2/2 passed");
  expect(app.texts()).toContain("Status code equals 200");
  expect(app.texts()).toContain("$.roles contains admin");
  expect(app.texts()).toContain("Assertion");

  // The extractor wrote the variable and logged it.
  await app.press("id:statusbar-console-toggle");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Extracted userToken = t-7")));
});
