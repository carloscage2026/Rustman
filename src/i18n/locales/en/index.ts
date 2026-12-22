import { EN_COMMON_MESSAGES } from "./common";
import { EN_SIDEBAR_MESSAGES } from "./sidebar";
import { EN_SETTINGS_MESSAGES } from "./settings";
import { EN_REQUEST_MESSAGES } from "./request";
import { EN_RESPONSE_MESSAGES } from "./response";
import { EN_MODALS_MESSAGES } from "./modals";
import { EN_TESTING_MESSAGES } from "./testing";

export const EN_MESSAGES = {
  ...EN_COMMON_MESSAGES,
  ...EN_SIDEBAR_MESSAGES,
  ...EN_SETTINGS_MESSAGES,
  ...EN_REQUEST_MESSAGES,
  ...EN_RESPONSE_MESSAGES,
  ...EN_MODALS_MESSAGES,
  ...EN_TESTING_MESSAGES,
} as const;

export type EnMessages = typeof EN_MESSAGES;
export type TranslationKey = keyof EnMessages;
export type Messages = Record<TranslationKey, string>;
