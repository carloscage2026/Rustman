import type { Messages } from "../en";
import { ZH_CN_COMMON_MESSAGES } from "./common";
import { ZH_CN_SIDEBAR_MESSAGES } from "./sidebar";
import { ZH_CN_SETTINGS_MESSAGES } from "./settings";
import { ZH_CN_REQUEST_MESSAGES } from "./request";
import { ZH_CN_RESPONSE_MESSAGES } from "./response";
import { ZH_CN_MODALS_MESSAGES } from "./modals";
import { ZH_CN_TESTING_MESSAGES } from "./testing";

export const ZH_CN_MESSAGES = {
  ...ZH_CN_COMMON_MESSAGES,
  ...ZH_CN_SIDEBAR_MESSAGES,
  ...ZH_CN_SETTINGS_MESSAGES,
  ...ZH_CN_REQUEST_MESSAGES,
  ...ZH_CN_RESPONSE_MESSAGES,
  ...ZH_CN_MODALS_MESSAGES,
  ...ZH_CN_TESTING_MESSAGES,
} satisfies Messages;
