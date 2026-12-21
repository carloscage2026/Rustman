import { context } from "nsh";
import type { NetworkStore } from "./types";

export * from "./types";
export * from "./networkStore";

export const NetworkContext = context<NetworkStore | null>(null);

export function useNetwork(): NetworkStore {
  const store = NetworkContext();
  if (!store) {
    throw new Error("useNetwork() must be called inside NetworkContext.Provider");
  }
  return store;
}
