import { Storage } from "nsh";
import type { StoreAdapter } from "../types/contracts";

const KEY_PREFIX = "rustman:";

/**
 * Storage adapter factory.
 * Stub baseline uses NSH Storage — `storage-builder` will implement dual
 * `fs/promises` (`${dataDir}`) + `Storage` fallback persistence.
 */
export function createStoreAdapter(): StoreAdapter {
  return {
    async readJson<T>(key: string): Promise<T | null> {
      try {
        const raw = await Storage.getItem(`${KEY_PREFIX}${key}`);
        if (!raw) return null;
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    },
    async writeJson<T>(key: string, data: T): Promise<void> {
      await Storage.setItem(`${KEY_PREFIX}${key}`, JSON.stringify(data));
    },
    async remove(key: string): Promise<void> {
      await Storage.removeItem(`${KEY_PREFIX}${key}`);
    },
    async writeTextFile(_filename: string, _content: string): Promise<string | null> {
      return null;
    },
    backendName(): "fs" | "storage" {
      return "storage";
    },
  };
}
