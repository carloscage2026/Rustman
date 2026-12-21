import { context } from "nsh";
import type { OAuthStore } from "./oauthStore";

export * from "./oauth2";
export * from "./oauthStore";

export const OAuthContext = context<OAuthStore | null>(null);

export function useOAuth(): OAuthStore {
  const store = OAuthContext();
  if (!store) {
    throw new Error("useOAuth() must be called inside OAuthContext.Provider");
  }
  return store;
}
