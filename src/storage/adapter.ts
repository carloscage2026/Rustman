import * as fs from "fs/promises";
import { Storage } from "nsh";
import { SqliteStore } from "rustman/native";
import type { StoreAdapter } from "../types/contracts";
import type { DatabaseBackendKind } from "../types/models";

const DEFAULT_KEY_PREFIX = "rustman:";
/** Keep writes safely below NSH's 8 MiB `fs.writeFile` ceiling. */
const PRETTY_JSON_LIMIT_CHARS = 7_000_000;

export interface FsLike {
  readFile(path: string, encoding: "utf8"): Promise<string>;
  writeFile(path: string, data: string): Promise<void>;
  unlink(path: string): Promise<void>;
  mkdir(
    path: string,
    options?: { recursive?: boolean | null } | null,
  ): Promise<void>;
  rename?(from: string, to: string): Promise<void>;
}

export interface StorageLike {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface StoreAdapterOptions {
  /**
   * Override `process.dataDir`:
   * - non-empty string forces the SQLite / `fs/promises` backend rooted at that path
   * - `null` forces the `Storage` fallback backend
   * - `undefined` auto-detects `process.dataDir != null`
   */
  dataDir?: string | null;
  /** Optional `fs/promises` implementation override (useful for unit tests; forces FS backend). */
  fsImpl?: FsLike;
  /** Optional `Storage` implementation override (useful for unit tests). */
  storageImpl?: StorageLike;
  /** Prefer SQLite `app_settings` table when `dataDir` is set and no `fsImpl` is provided (default: true). */
  preferSqlite?: boolean;
  /** Key prefix for the `Storage` backend (defaults to `"rustman:"`). */
  keyPrefix?: string;
}

export function detectProcessDataDir(): string | null {
  try {
    if (
      typeof process !== "undefined" &&
      process !== null &&
      typeof process.dataDir === "string" &&
      process.dataDir.trim().length > 0
    ) {
      return process.dataDir.trim().replace(/[\\/]+$/, "");
    }
  } catch {
    // Headless or restricted runtime without process.dataDir
  }
  return null;
}

export function sanitizeStorageKey(key: string): string {
  const cleaned = key
    .trim()
    .replace(/\.{2,}/g, "_")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^[._-]+/, "");
  const base = cleaned.length > 0 ? cleaned : "data";
  return base.endsWith(".json") ? base : `${base}.json`;
}

export function sanitizeExportFilename(filename: string): string {
  const leaf = filename.trim().replace(/^.*[\\/]/, "");
  const cleaned = leaf
    .replace(/\.{2,}/g, "_")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/^\.+/, "")
    .trim();
  return cleaned.length > 0 ? cleaned : "export.txt";
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "ENOENT") return true;
  const msg = (err as { message?: unknown }).message;
  return typeof msg === "string" && msg.includes("ENOENT");
}

function serializeJsonForDisk(data: unknown): string {
  const pretty = JSON.stringify(data, null, 2);
  if (pretty.length <= PRETTY_JSON_LIMIT_CHARS) {
    return pretty;
  }
  return JSON.stringify(data);
}

/**
 * Dual persistence adapter for Rustman:
 * - Uses native `fs/promises` under `process.dataDir` (with `mkdir(..., { recursive: true })`)
 *   when `process.dataDir != null` (native macOS runtime / packaged app).
 * - Seamlessly falls back to `nsh`'s `Storage` KV API when `process.dataDir == null`
 *   (headless `nsh test` runs).
 */
export function createStoreAdapter(
  options?: StoreAdapterOptions,
): StoreAdapter {
  const resolvedDataDir =
    options?.dataDir !== undefined
      ? options.dataDir
        ? options.dataDir.trim().replace(/[\\/]+$/, "")
        : null
      : detectProcessDataDir();

  const keyPrefix = options?.keyPrefix ?? DEFAULT_KEY_PREFIX;
  const pendingByKey = new Map<string, Promise<void>>();

  function enqueueKeyOp<T>(queueKey: string, task: () => Promise<T>): Promise<T> {
    const prev = pendingByKey.get(queueKey) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    pendingByKey.set(queueKey, tail);
    void tail.finally(() => {
      if (pendingByKey.get(queueKey) === tail) {
        pendingByKey.delete(queueKey);
      }
    });
    return run;
  }

  if (resolvedDataDir !== null && resolvedDataDir.length > 0) {
    const baseDir = resolvedDataDir;
    const useSqlite =
      options?.fsImpl === undefined &&
      options?.preferSqlite !== false &&
      typeof SqliteStore !== "undefined" &&
      SqliteStore !== null &&
      typeof (SqliteStore as { getSetting?: unknown }).getSetting === "function";

    if (useSqlite) {
      const dbPath = `${baseDir}/rustman.db`;
      const sqlite = SqliteStore as unknown as {
        getSetting(dbPath: string, key: string): Promise<string | null>;
        setSetting(dbPath: string, key: string, valueJson: string): Promise<void>;
        deleteSetting(dbPath: string, key: string): Promise<void>;
      };

      return {
        async readJson<T>(key: string): Promise<T | null> {
          const inflight = pendingByKey.get(key);
          if (inflight) {
            await inflight;
          }
          try {
            const raw = await sqlite.getSetting(dbPath, key);
            if (!raw || !raw.trim()) return null;
            return JSON.parse(raw) as T;
          } catch {
            return null;
          }
        },

        async writeJson<T>(key: string, data: T): Promise<void> {
          const payload = JSON.stringify(data);
          await enqueueKeyOp(key, async () => {
            await sqlite.setSetting(dbPath, key, payload);
          });
        },

        async remove(key: string): Promise<void> {
          await enqueueKeyOp(key, async () => {
            await sqlite.deleteSetting(dbPath, key);
          });
        },

        async writeTextFile(
          filename: string,
          content: string,
        ): Promise<string | null> {
          const safeName = sanitizeExportFilename(filename);
          const exportsDir = `${baseDir}/exports`;
          const outPath = `${exportsDir}/${safeName}`;
          await fs.mkdir(exportsDir, { recursive: true });
          await fs.writeFile(outPath, content);
          return outPath;
        },

        backendName(): DatabaseBackendKind {
          return "sqlite";
        },
      };
    }

    const fsImpl: FsLike = options?.fsImpl ?? fs;

    return {
      async readJson<T>(key: string): Promise<T | null> {
        const fileName = sanitizeStorageKey(key);
        const filePath = `${baseDir}/${fileName}`;
        // Ensure any queued writes for this key finish before reading
        const inflight = pendingByKey.get(fileName);
        if (inflight) {
          await inflight;
        }
        try {
          const raw = await fsImpl.readFile(filePath, "utf8");
          if (!raw || !raw.trim()) return null;
          return JSON.parse(raw) as T;
        } catch {
          return null;
        }
      },

      async writeJson<T>(key: string, data: T): Promise<void> {
        const fileName = sanitizeStorageKey(key);
        const filePath = `${baseDir}/${fileName}`;
        const payload = serializeJsonForDisk(data);

        await enqueueKeyOp(fileName, async () => {
          await fsImpl.mkdir(baseDir, { recursive: true });
          if (typeof fsImpl.rename === "function") {
            const tmpPath = `${filePath}.tmp`;
            try {
              await fsImpl.writeFile(tmpPath, payload);
              await fsImpl.rename(tmpPath, filePath);
              return;
            } catch {
              // Best-effort cleanup of temp file before falling back to direct write
              try {
                await fsImpl.unlink(tmpPath);
              } catch {
                // ignore
              }
            }
          }
          await fsImpl.writeFile(filePath, payload);
        });
      },

      async remove(key: string): Promise<void> {
        const fileName = sanitizeStorageKey(key);
        const filePath = `${baseDir}/${fileName}`;
        await enqueueKeyOp(fileName, async () => {
          try {
            await fsImpl.unlink(filePath);
          } catch (err) {
            if (!isNotFoundError(err)) {
              throw err;
            }
          }
        });
      },

      async writeTextFile(
        filename: string,
        content: string,
      ): Promise<string | null> {
        const safeName = sanitizeExportFilename(filename);
        const exportsDir = `${baseDir}/exports`;
        const outPath = `${exportsDir}/${safeName}`;
        await fsImpl.mkdir(exportsDir, { recursive: true });
        await fsImpl.writeFile(outPath, content);
        return outPath;
      },

      backendName(): DatabaseBackendKind {
        return "fs";
      },
    };
  }

  // Fallback: NSH Storage KV backend (headless tests or platforms without dataDir)
  const storageImpl: StorageLike = options?.storageImpl ?? Storage;

  return {
    async readJson<T>(key: string): Promise<T | null> {
      const storageKey = `${keyPrefix}${key}`;
      const inflight = pendingByKey.get(storageKey);
      if (inflight) {
        await inflight;
      }
      try {
        const raw = await storageImpl.getItem(storageKey);
        if (!raw || !raw.trim()) return null;
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    },

    async writeJson<T>(key: string, data: T): Promise<void> {
      const storageKey = `${keyPrefix}${key}`;
      const payload = JSON.stringify(data);
      await enqueueKeyOp(storageKey, async () => {
        await storageImpl.setItem(storageKey, payload);
      });
    },

    async remove(key: string): Promise<void> {
      const storageKey = `${keyPrefix}${key}`;
      await enqueueKeyOp(storageKey, async () => {
        await storageImpl.removeItem(storageKey);
      });
    },

    async writeTextFile(
      filename: string,
      content: string,
    ): Promise<string | null> {
      // No filesystem directory available on Storage fallback; persist export in
      // Storage under an export key and return null to indicate no disk path.
      const safeName = sanitizeExportFilename(filename);
      const storageKey = `${keyPrefix}export:${safeName}`;
      await enqueueKeyOp(storageKey, async () => {
        await storageImpl.setItem(storageKey, content);
      });
      return null;
    },

    backendName(): DatabaseBackendKind {
      return "storage";
    },
  };
}

/**
 * Lightweight in-memory StoreAdapter for isolated unit testing.
 */
export function createMemoryStoreAdapter(
  initialData?: Record<string, unknown>,
  options?: { supportTextFiles?: boolean; virtualRoot?: string },
): StoreAdapter & {
  readonly data: Map<string, string>;
  readonly files: Map<string, string>;
} {
  const data = new Map<string, string>();
  const files = new Map<string, string>();
  if (initialData) {
    for (const [k, v] of Object.entries(initialData)) {
      data.set(k, JSON.stringify(v));
    }
  }
  const supportFiles = options?.supportTextFiles ?? false;
  const virtualRoot = (options?.virtualRoot ?? "/virtual/.rustman").replace(
    /[\\/]+$/,
    "",
  );

  return {
    data,
    files,
    async readJson<T>(key: string): Promise<T | null> {
      const raw = data.get(key);
      if (!raw) return null;
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    },
    async writeJson<T>(key: string, value: T): Promise<void> {
      data.set(key, JSON.stringify(value));
    },
    async remove(key: string): Promise<void> {
      data.delete(key);
    },
    async writeTextFile(
      filename: string,
      content: string,
    ): Promise<string | null> {
      if (!supportFiles) return null;
      const outPath = `${virtualRoot}/exports/${sanitizeExportFilename(filename)}`;
      files.set(outPath, content);
      return outPath;
    },
    backendName(): DatabaseBackendKind {
      return supportFiles ? "fs" : "storage";
    },
  };
}
