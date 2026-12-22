import type { StoreAdapter } from "../types/contracts";
import type { LocaleDefinition, TranslationKey, UiLocale } from "./locales";

export type { LocaleDefinition, TranslationKey, UiLocale };

export type TranslationParams = Record<string, string | number>;

export interface I18nStoreOptions {
  storeAdapter?: StoreAdapter;
  initialLocale?: UiLocale;
  skipHydration?: boolean;
}

export interface I18nStore {
  /** Whether initial persisted locale hydration has completed. */
  ready(): boolean;
  /** Current active UI locale code. */
  locale(): UiLocale;
  /** Metadata for the active locale (nativeName, shortLabel, etc.). */
  currentLocaleMeta(): LocaleDefinition;
  /** All registered UI locales in display order. */
  supportedLocales(): readonly LocaleDefinition[];
  /** Switches active UI locale and persists it. */
  setLocale(locale: UiLocale): void;
  /** Cycles to the next registered UI locale and persists it. */
  cycleLocale(): void;
  /** Looks up a strongly-typed translation key with optional `{param}` interpolation. */
  t(key: TranslationKey, params?: TranslationParams): string;
  /** Flushes any pending persistence write. */
  flush(): Promise<void>;
}
