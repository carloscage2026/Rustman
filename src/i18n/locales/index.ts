import { EN_MESSAGES } from "./en";
import type { Messages, TranslationKey } from "./en";
import { ZH_CN_MESSAGES } from "./zh-CN";

export type { EnMessages, Messages, TranslationKey } from "./en";
export { EN_MESSAGES } from "./en";
export { ZH_CN_MESSAGES } from "./zh-CN";

/**
 * Add a new locale by:
 * 1. Creating `src/i18n/locales/<code>/` mirroring `src/i18n/locales/en/`.
 * 2. Adding the locale code to `UiLocale` below.
 * 3. Appending one entry to `SUPPORTED_LOCALES` below.
 */
export type UiLocale = "en" | "zh-CN";

export interface LocaleDefinition {
  /** BCP-47 locale identifier stored in persistence and forwarded to `nsh/i18n`. */
  code: UiLocale;
  /** Language name displayed in its own script (used in Settings and menus). */
  nativeName: string;
  /** Short label displayed in compact controls such as the TopBar switcher. */
  shortLabel: string;
  /** Additional locale tags normalized to `code` when hydrating stored preferences. */
  aliases: readonly string[];
  /** Complete translation dictionary matching the English baseline keys. */
  messages: Messages;
}

export const SUPPORTED_LOCALES: readonly LocaleDefinition[] = [
  {
    code: "en",
    nativeName: "English",
    shortLabel: "EN",
    aliases: ["en-US", "en-GB"],
    messages: EN_MESSAGES,
  },
  {
    code: "zh-CN",
    nativeName: "简体中文",
    shortLabel: "中文",
    aliases: ["zh", "zh-Hans", "zh-Hans-CN"],
    messages: ZH_CN_MESSAGES,
  },
];

export const DEFAULT_LOCALE: UiLocale = "en";

export const LOCALE_MAP: Record<UiLocale, LocaleDefinition> = Object.fromEntries(
  SUPPORTED_LOCALES.map((def) => [def.code, def]),
) as Record<UiLocale, LocaleDefinition>;

export function getLocaleDefinition(code: UiLocale): LocaleDefinition {
  return LOCALE_MAP[code] ?? LOCALE_MAP[DEFAULT_LOCALE];
}

export function normalizeLocale(raw: unknown): UiLocale | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  for (const def of SUPPORTED_LOCALES) {
    if (def.code.toLowerCase() === lower) return def.code;
    if (def.aliases.some((alias) => alias.toLowerCase() === lower)) {
      return def.code;
    }
  }
  return null;
}

export type { TranslationKey as _TranslationKeyCheck };
export type { Messages as _MessagesCheck };
export type _EnsureKey = TranslationKey;
