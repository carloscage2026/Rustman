import { context } from "nsh";
import type { SchedulerStore } from "./schedulerStore";

export * from "./types";
export * from "./cron";
export * from "./notify";
export * from "./repository";
export * from "./schedulerStore";

export const SchedulerContext = context<SchedulerStore | null>(null);

export function useScheduler(): SchedulerStore {
  const store = SchedulerContext();
  if (!store) {
    throw new Error("useScheduler() must be called inside SchedulerContext.Provider");
  }
  return store;
}
