import { context } from "nsh";
import type { LoadTestStore } from "./loadTestStore";

export * from "./types";
export * from "./compile";
export * from "./repository";
export * from "./loadTestStore";

export const LoadTestContext = context<LoadTestStore | null>(null);

export function useLoadTests(): LoadTestStore {
  const store = LoadTestContext();
  if (!store) {
    throw new Error("useLoadTests() must be called inside LoadTestContext.Provider");
  }
  return store;
}
