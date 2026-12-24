import { context, platform, signal } from "nsh";
import { setLocale as setNshLocale } from "nsh/i18n";
import { createStoreAdapter } from "../storage/adapter";
import {
  DEFAULT_LOCALE,
  EN_MESSAGES,
  getLocaleDefinition,
  normalizeLocale,
  SUPPORTED_LOCALES,
  ZH_CN_MESSAGES,
} from "./locales";
import type {
  I18nStore,
  I18nStoreOptions,
  LocaleDefinition,
  TranslationKey,
  TranslationParams,
  UiLocale,
} from "./types";

export type {
  I18nStore,
  I18nStoreOptions,
  LocaleDefinition,
  TranslationKey,
  TranslationParams,
  UiLocale,
} from "./types";
export {
  DEFAULT_LOCALE,
  EN_MESSAGES,
  getLocaleDefinition,
  normalizeLocale,
  SUPPORTED_LOCALES,
  ZH_CN_MESSAGES,
};

export const UI_LOCALE_STORAGE_KEY = "ui-locale";

/**
 * A key binding as `keymap` takes it (`"mod+shift+g"`) the way this platform
 * writes it: `"Shift+Cmd+G"` on macOS, `"Ctrl+Shift+G"` elsewhere (`mod` is
 * Command on macOS and Control elsewhere).
 */
export function shortcutLabel(binding: string): string {
  const mac = platform.os === "macos" || platform.os === "ios";
  const parts = binding.toLowerCase().split("+");
  const key = parts.pop() ?? "";
  const has = (name: string) => parts.includes(name);
  const ctrl = has("ctrl") || (!mac && has("mod"));
  const mods = [ctrl && "Ctrl", has("alt") && "Alt", has("shift") && "Shift", mac && has("mod") && "Cmd"];
  const keyLabel = key.length === 1 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1);
  return [...mods.filter((m): m is string => typeof m === "string"), keyLabel].join("+");
}

function interpolate(template: string, params?: TranslationParams): string {
  if (!params) return template;
  return template.replace(/(?<!\{)\{([a-zA-Z0-9_]+)\}(?!\})/g, (match, name) => {
    if (Object.prototype.hasOwnProperty.call(params, name)) {
      return String(params[name]);
    }
    return match;
  });
}

function syncNshLocale(locale: UiLocale): void {
  try {
    setNshLocale(locale);
  } catch {
    // Headless or runtime environments that do not expose setLocale
  }
}

export function createI18nStore(options?: I18nStoreOptions): I18nStore {
  const adapter = options?.storeAdapter ?? createStoreAdapter();
  const ready = signal(Boolean(options?.skipHydration));
  const locale = signal<UiLocale>(options?.initialLocale ?? DEFAULT_LOCALE);
  let userChanged = false;
  let pendingWrite: Promise<void> = Promise.resolve();

  function applyLocale(next: UiLocale, persist: boolean): void {
    locale.set(next);
    syncNshLocale(next);
    if (persist) {
      userChanged = true;
      pendingWrite = pendingWrite
        .catch(() => undefined)
        .then(() => adapter.writeJson(UI_LOCALE_STORAGE_KEY, { locale: next }))
        .catch(() => undefined);
    }
  }

  if (!options?.skipHydration) {
    void adapter
      .readJson<{ locale?: string } | string>(UI_LOCALE_STORAGE_KEY)
      .then((stored) => {
        if (userChanged || stored == null) return;
        const candidate =
          typeof stored === "string"
            ? normalizeLocale(stored)
            : normalizeLocale(stored.locale);
        if (candidate) {
          applyLocale(candidate, false);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        ready.set(true);
      });
  }

  const store: I18nStore = {
    ready,
    locale,
    currentLocaleMeta: () => getLocaleDefinition(locale()),
    supportedLocales: () => SUPPORTED_LOCALES,
    setLocale(next: UiLocale): void {
      if (locale() === next && userChanged) return;
      applyLocale(next, true);
    },
    cycleLocale(): void {
      const idx = SUPPORTED_LOCALES.findIndex((item) => item.code === locale());
      const next = SUPPORTED_LOCALES[(idx + 1) % SUPPORTED_LOCALES.length];
      applyLocale(next.code, true);
    },
    t(key: TranslationKey, params?: TranslationParams): string {
      const dict = getLocaleDefinition(locale()).messages;
      const raw = dict[key] ?? EN_MESSAGES[key] ?? key;
      return interpolate(raw, params);
    },
    async flush(): Promise<void> {
      await pendingWrite;
    },
  };

  return store;
}

const FALLBACK_I18N = createI18nStore({
  skipHydration: true,
  initialLocale: DEFAULT_LOCALE,
});

export const I18nContext = context<I18nStore | null>(null);

export function useI18n(): I18nStore {
  return I18nContext() ?? FALLBACK_I18N;
}
