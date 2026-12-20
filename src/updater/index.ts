import { context } from "nsh";
import type { UpdaterStore } from "./types";

export * from "./types";
export * from "./updaterStore";

export const UpdaterContext = context<UpdaterStore | null>(null);

export function useUpdater(): UpdaterStore {
  const store = UpdaterContext();
  if (!store) {
    throw new Error("useUpdater() must be called inside UpdaterContext.Provider");
  }
  return store;
}
