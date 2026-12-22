/**
 * Where schedules live: the SQLite `schedules` table (schema v4), or the
 * StoreAdapter (`workspace-schedules`) without a data directory.
 */

import { SqliteStore } from "rustman/native";
import type { StoreAdapter, WorkspaceRepository } from "../types/contracts";
import type { Schedule, ScheduleRepository } from "./types";

export const LEGACY_SCHEDULES_KEY = "workspace-schedules";

export interface ScheduleSqliteBridge {
  listSchedules(dbPath: string): Promise<string>;
  upsertSchedule(dbPath: string, scheduleJson: string, sortOrder: number): Promise<void>;
  deleteSchedule(dbPath: string, scheduleId: string): Promise<void>;
}

export function createSqliteScheduleRepository(options: {
  dbPath: string;
  bridge?: ScheduleSqliteBridge;
}): ScheduleRepository {
  const bridge = options.bridge ?? (SqliteStore as unknown as ScheduleSqliteBridge);
  let tail: Promise<void> = Promise.resolve();
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.catch(() => undefined).then(task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  return {
    listSchedules: () =>
      enqueue(async () => {
        try {
          const list = JSON.parse(await bridge.listSchedules(options.dbPath)) as Schedule[] | null;
          return Array.isArray(list) ? list : [];
        } catch {
          return [];
        }
      }),
    upsertSchedule: (schedule, sortOrder) =>
      enqueue(() => bridge.upsertSchedule(options.dbPath, JSON.stringify(schedule), sortOrder)),
    deleteSchedule: (id) => enqueue(() => bridge.deleteSchedule(options.dbPath, id)),
  };
}

export function createLegacyScheduleRepository(adapter: StoreAdapter): ScheduleRepository {
  let cache: Schedule[] | null = null;
  let tail: Promise<void> = Promise.resolve();
  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.catch(() => undefined).then(task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
  const load = async () => {
    if (!cache) cache = (await adapter.readJson<Schedule[]>(LEGACY_SCHEDULES_KEY)) ?? [];
    return cache;
  };
  return {
    listSchedules: () => enqueue(async () => [...(await load())]),
    upsertSchedule: (schedule, sortOrder) =>
      enqueue(async () => {
        const list = (await load()).filter((s) => s.id !== schedule.id);
        list.splice(Math.max(0, Math.min(sortOrder, list.length)), 0, schedule);
        cache = list;
        await adapter.writeJson(LEGACY_SCHEDULES_KEY, list);
      }),
    deleteSchedule: (id) =>
      enqueue(async () => {
        cache = (await load()).filter((s) => s.id !== id);
        await adapter.writeJson(LEGACY_SCHEDULES_KEY, cache);
      }),
  };
}

export function createScheduleRepositoryFor(
  workspace: Pick<WorkspaceRepository, "backendName" | "dbPath">,
  adapter: StoreAdapter,
): ScheduleRepository {
  const dbPath = workspace.dbPath();
  if (workspace.backendName() === "sqlite" && dbPath) return createSqliteScheduleRepository({ dbPath });
  return createLegacyScheduleRepository(adapter);
}
