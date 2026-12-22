import { context } from "nsh";
import type { TestingStore } from "./testingStore";

export * from "./types";
export * from "./testingStore";
export * from "./collectionRun";
export * from "./dataFile";
export * from "./repository";
export * from "./runner";
export * from "./scenarioOps";
export * from "./redact";
export * from "./editHistory";

export const TestingContext = context<TestingStore | null>(null);

export function useTesting(): TestingStore {
  const store = TestingContext();
  if (!store) {
    throw new Error("useTesting() must be called inside TestingContext.Provider");
  }
  return store;
}
