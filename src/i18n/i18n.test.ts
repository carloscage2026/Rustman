import { expect, test } from "nsh/test";
import { createMemoryStoreAdapter } from "../storage/adapter";
import {
  createI18nStore,
  EN_MESSAGES,
  normalizeLocale,
  SUPPORTED_LOCALES,
} from "./index";

function extractPlaceholders(template: string): string[] {
  const matches = new Set<string>();
  const re = /(?<!\{)\{([a-zA-Z0-9_]+)\}(?!\})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(template)) !== null) {
    matches.add(m[1]);
  }
  return Array.from(matches).sort();
}

test("i18n: all registered locales match English baseline keys, non-empty values, and interpolation placeholders", () => {
  expect(SUPPORTED_LOCALES.length).toBeGreaterThanOrEqual(2);
  const enKeys = Object.keys(EN_MESSAGES).sort();
  expect(enKeys.length).toBeGreaterThan(500);

  for (const def of SUPPORTED_LOCALES) {
    const keys = Object.keys(def.messages).sort();
    expect(keys).toEqual(enKeys);
    expect(def.nativeName.trim().length).toBeGreaterThan(0);
    expect(def.shortLabel.trim().length).toBeGreaterThan(0);

    for (const key of enKeys) {
      const enVal = (EN_MESSAGES as Record<string, string>)[key];
      const val = (def.messages as Record<string, string>)[key];
      expect(val.trim().length).toBeGreaterThan(0);
      expect(extractPlaceholders(val)).toEqual(extractPlaceholders(enVal));
    }
  }
});

test("i18n: normalizeLocale resolves aliases and createI18nStore cycles and persists locale", async () => {
  expect(normalizeLocale("zh")).toBe("zh-CN");
  expect(normalizeLocale("zh-Hans")).toBe("zh-CN");
  expect(normalizeLocale("zh-CN")).toBe("zh-CN");
  expect(normalizeLocale("en-US")).toBe("en");
  expect(normalizeLocale("fr-FR")).toBeNull();

  const adapter = createMemoryStoreAdapter();
  const store1 = createI18nStore({ storeAdapter: adapter, skipHydration: true });
  expect(store1.locale()).toBe("en");
  expect(store1.t("topbar.import")).toBe("Import");

  store1.cycleLocale();
  expect(store1.locale()).toBe("zh-CN");
  expect(store1.currentLocaleMeta().nativeName).toBe("简体中文");
  expect(store1.t("topbar.import")).toBe("导入");
  expect(
    store1.t("request.inheritedAuthSummary", {
      label: "Bearer",
      scope: "集合",
      name: "Core",
    }),
  ).toBe("继承自集合“Core”的 Bearer");
  await store1.flush();

  const store2 = createI18nStore({ storeAdapter: adapter });
  await new Promise((r) => setTimeout(r, 20));
  expect(store2.ready()).toBe(true);
  expect(store2.locale()).toBe("zh-CN");
  expect(store2.t("sidebar.tab.collections")).toBe("集合");

  store2.cycleLocale();
  expect(store2.locale()).toBe("en");
});
