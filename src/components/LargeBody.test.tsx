import { expect, open, test } from "nsh/test";

const APP_ENTRY = "../../App.tsx";

function makeItems(count: number): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, i) => ({
    id: i,
    name: `item-${i}`,
    email: `u${i}@example.com`,
    nested: { ok: i % 2 === 0, score: i * 1.5 },
  }));
}

test("large JSON response is formatted natively, folds, searches and copies", async () => {
  // ~4 MB minified: used to run the JS heap out of memory.
  const body = JSON.stringify(makeItems(40_000));
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET https://big.rustman.test/items": {
        status: 200,
        headers: { "content-type": "application/json" },
        body,
      },
    },
  });

  await app.press("id:tabbar-new-btn");
  await app.type("id:request-url-input", "https://big.rustman.test/items");
  await app.press("id:request-send-btn");
  await app.waitUntil(() => app.texts().some((t) => t.includes('"item-0"')), {
    timeout: 60_000,
  });

  await app.press("id:res-fold-all-btn");
  expect(app.texts().some((t) => t.includes("40000 items"))).toBe(true);
  expect(app.texts().some((t) => t.includes('"item-0"'))).toBe(false);

  // Search reveals a match deep inside the folded document
  await app.press("id:res-search-toggle-btn");
  await app.type("id:res-search-input", "item-39999");
  // Searching 40,000 items takes a moment; the count appears when it is done.
  await app.waitUntil(() => app.texts().includes("1 / 1"), { timeout: 30_000 });
  await app.waitUntil(() => app.texts().some((t) => t.includes('"item-39999"')));

  await app.press("id:res-search-close-btn");
  await app.press("id:res-unfold-all-btn");
  await app.press("id:res-copy-body-btn");
  const copied = app.clipboard() ?? "";
  expect(copied.startsWith('[\n  {\n    "id": 0,')).toBe(true);
  expect(copied.length).toBeGreaterThan(body.length);

  // Raw view lists the body as sent
  await app.press("id:res-tab-raw");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith('[{"id":0')));
}, 120_000);

test("responses over the Pretty limit offer Raw and save instead of formatting", async () => {
  const body = JSON.stringify(makeItems(110_000)); // > 10 MB
  const app = await open(APP_ENTRY, {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET https://big.rustman.test/huge": {
        status: 200,
        headers: { "content-type": "application/json" },
        body,
      },
    },
  });

  await app.press("id:tabbar-new-btn");
  await app.type("id:request-url-input", "https://big.rustman.test/huge");
  await app.press("id:request-send-btn");
  await app.waitFor("id:res-pretty-too-large", { timeout: 60_000 });
  expect(app.shows("id:res-fold-all-btn")).toBe(false);

  await app.press("id:res-too-large-raw-btn");
  expect(app.shows("id:res-pane-raw")).toBe(true);
  await app.waitUntil(() => app.texts().some((t) => t.startsWith('[{"id":0')), {
    timeout: 60_000,
  });
}, 120_000);

test("large request body is previewed read-only, editable on demand, and formatted natively", async () => {
  const app = await open(APP_ENTRY, { platform: "macos", width: 1280, height: 820 });
  const big = JSON.stringify(makeItems(5_000)); // ~400 KB

  await app.press("id:tabbar-new-btn");
  await app.press("id:req-tab-body");
  await app.press("id:body-mode-raw");
  await app.paste("id:body-raw-input", { text: big });

  // Over the edit limit: read-only preview instead of the native input
  await app.waitFor("id:body-large-preview");
  expect(app.shows("id:body-raw-input")).toBe(false);
  await app.waitUntil(() => app.texts().some((t) => t.startsWith('[{"id":0')));

  // Beautify runs natively and keeps the preview
  await app.press("id:body-beautify-btn");
  await app.waitUntil(() => app.texts().some((t) => t.trim() === '"name": "item-0",'), {
    timeout: 30_000,
  });

  // Edit Anyway hands the text to the input
  await app.press("id:body-large-edit-btn");
  expect(app.shows("id:body-raw-input")).toBe(true);
  expect((app.value("id:body-raw-input") ?? "").startsWith('[\n  {\n    "id": 0,')).toBe(true);

  await app.press("id:body-minify-btn");
  await app.waitUntil(() => (app.value("id:body-raw-input") ?? "") === big, {
    timeout: 30_000,
  });
}, 120_000);
