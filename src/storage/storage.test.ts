import { describe, expect, test } from "nsh/test";
import {
  WORKSPACE_STORAGE_KEY,
  createWorkspaceStore, boundConsoleBodies } from "../state/workspace";
import type {
  Collection,
  HistoryEntry,
  PersistedWorkspaceSnapshot, ConsoleEntry } from "../types/models";
import {
  createBlankRequestDraft,
  createDefaultAuth,
  createDefaultBody,
  createEnvVariable,
  createFormDataRow,
  createId,
  createKeyValueRow,
} from "../types/models";
import type { FsLike, StorageLike } from "./adapter";
import {
  createMemoryStoreAdapter,
  createStoreAdapter,
  sanitizeExportFilename,
  sanitizeStorageKey,
} from "./adapter";
import {
  exportPostmanCollectionV21,
  importPostmanCollectionV21,
} from "./postman";
import { createSeedCollections, createSeedEnvironments } from "./seed";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 1500,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error("Timed out waiting for condition");
}

function createFakeFs(options?: { failRename?: boolean }): {
  fsImpl: FsLike;
  files: Map<string, string>;
  mkdirCalls: Array<{ path: string; recursive?: boolean | null }>;
  renameCalls: Array<{ from: string; to: string }>;
} {
  const files = new Map<string, string>();
  const mkdirCalls: Array<{ path: string; recursive?: boolean | null }> = [];
  const renameCalls: Array<{ from: string; to: string }> = [];

  const fsImpl: FsLike = {
    async mkdir(path, opts) {
      mkdirCalls.push({ path, recursive: opts?.recursive });
    },
    async readFile(path) {
      if (!files.has(path)) {
        const err = new Error(`ENOENT: no such file: ${path}`) as Error & {
          code: string;
        };
        err.code = "ENOENT";
        throw err;
      }
      return files.get(path)!;
    },
    async writeFile(path, data) {
      files.set(path, data);
    },
    async unlink(path) {
      if (!files.has(path)) {
        const err = new Error(`ENOENT: no such file: ${path}`) as Error & {
          code: string;
        };
        err.code = "ENOENT";
        throw err;
      }
      files.delete(path);
    },
    async rename(from, to) {
      renameCalls.push({ from, to });
      if (options?.failRename) {
        throw new Error("EXDEV: simulated rename failure");
      }
      if (!files.has(from)) {
        const err = new Error(`ENOENT: ${from}`) as Error & { code: string };
        err.code = "ENOENT";
        throw err;
      }
      files.set(to, files.get(from)!);
      files.delete(from);
    },
  };

  return { fsImpl, files, mkdirCalls, renameCalls };
}

function createFakeStorage(): {
  storageImpl: StorageLike;
  map: Map<string, string>;
} {
  const map = new Map<string, string>();
  const storageImpl: StorageLike = {
    async getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    async setItem(key, value) {
      map.set(key, value);
    },
    async removeItem(key) {
      map.delete(key);
    },
  };
  return { storageImpl, map };
}

// ---------------------------------------------------------------------------
// 1. Dual StoreAdapter Tests
// ---------------------------------------------------------------------------

describe("StoreAdapter (fs/promises + Storage fallback)", () => {
  test("sanitizes storage keys and export filenames safely against traversal", () => {
    expect(sanitizeStorageKey("workspace")).toBe("workspace.json");
    expect(sanitizeStorageKey("collections.json")).toBe("collections.json");
    expect(sanitizeStorageKey("../../etc/passwd")).toBe("etc_passwd.json");
    expect(sanitizeStorageKey("   ")).toBe("data.json");

    expect(sanitizeExportFilename("Starter APIs.postman_collection.json")).toBe(
      "Starter APIs.postman_collection.json",
    );
    expect(sanitizeExportFilename("../../secret/file.json")).toBe("file.json");
    expect(sanitizeExportFilename("bad:name?*.txt")).toBe("bad_name__.txt");
    expect(sanitizeExportFilename("   ")).toBe("export.txt");
  });

  test("defaults to Storage backend in headless tests when process.dataDir is null", async () => {
    const adapter = createStoreAdapter();
    expect(adapter.backendName()).toBe("storage");

    const key = `test_storage_${createId("k")}`;
    expect(await adapter.readJson(key)).toBeNull();
    await adapter.writeJson(key, { hello: "rustman", count: 42 });
    expect(await adapter.readJson(key)).toEqual({
      hello: "rustman",
      count: 42,
    });
    await adapter.remove(key);
    expect(await adapter.readJson(key)).toBeNull();

    // Storage backend has no filesystem directory for export files
    expect(await adapter.writeTextFile("export.json", "{}")).toBeNull();
  });

  test("Storage backend gracefully returns null on corrupted JSON and persists exports under export key", async () => {
    const { storageImpl, map } = createFakeStorage();
    map.set("rustman:broken", "{not-valid-json");
    const adapter = createStoreAdapter({ dataDir: null, storageImpl });

    expect(adapter.backendName()).toBe("storage");
    expect(await adapter.readJson("broken")).toBeNull();

    const result = await adapter.writeTextFile(
      "../../demo.postman_collection.json",
      '{"info":{"name":"Demo"}}',
    );
    expect(result).toBeNull();
    expect(map.get("rustman:export:demo.postman_collection.json")).toBe(
      '{"info":{"name":"Demo"}}',
    );
  });

  test("FS backend uses mkdir recursive, atomic rename, remove, and writeTextFile", async () => {
    const { fsImpl, files, mkdirCalls, renameCalls } = createFakeFs();
    const adapter = createStoreAdapter({
      dataDir: "/Users/test/.rustman/",
      fsImpl,
    });

    expect(adapter.backendName()).toBe("fs");
    expect(await adapter.readJson("workspace")).toBeNull();

    await adapter.writeJson("workspace", { version: 1, items: [1, 2, 3] });
    expect(mkdirCalls).toContainEqual({
      path: "/Users/test/.rustman",
      recursive: true,
    });
    expect(renameCalls).toContainEqual({
      from: "/Users/test/.rustman/workspace.json.tmp",
      to: "/Users/test/.rustman/workspace.json",
    });
    expect(files.has("/Users/test/.rustman/workspace.json")).toBe(true);
    expect(files.has("/Users/test/.rustman/workspace.json.tmp")).toBe(false);

    expect(await adapter.readJson("workspace")).toEqual({
      version: 1,
      items: [1, 2, 3],
    });

    // Corrupted file returns null instead of throwing
    files.set("/Users/test/.rustman/corrupt.json", "{bad");
    expect(await adapter.readJson("corrupt")).toBeNull();

    // Remove deletes existing file and ignores ENOENT for missing file
    await adapter.remove("workspace");
    expect(files.has("/Users/test/.rustman/workspace.json")).toBe(false);
    await adapter.remove("does-not-exist");

    // writeTextFile creates exports dir and sanitizes filename
    const exportedPath = await adapter.writeTextFile(
      "../../my-collection.postman_collection.json",
      '{"info":{"name":"Demo"}}',
    );
    expect(exportedPath).toBe(
      "/Users/test/.rustman/exports/my-collection.postman_collection.json",
    );
    expect(mkdirCalls).toContainEqual({
      path: "/Users/test/.rustman/exports",
      recursive: true,
    });
    expect(files.get(exportedPath!)).toBe('{"info":{"name":"Demo"}}');
  });

  test("FS backend falls back to direct writeFile if rename fails and serializes concurrent writes", async () => {
    const { fsImpl, files } = createFakeFs({ failRename: true });
    const adapter = createStoreAdapter({
      dataDir: "/tmp/rustman-fallback",
      fsImpl,
    });

    // Fire concurrent writes to the same key; last write must win cleanly
    await Promise.all([
      adapter.writeJson("state", { seq: 1 }),
      adapter.writeJson("state", { seq: 2 }),
      adapter.writeJson("state", { seq: 3 }),
    ]);

    expect(await adapter.readJson("state")).toEqual({ seq: 3 });
    expect(files.has("/tmp/rustman-fallback/state.json.tmp")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Postman Collection v2.1 Import / Export Tests
// ---------------------------------------------------------------------------

describe("Postman Collection v2.1 Import & Export", () => {
  test("round-trips nested folders, all auth modes, all body modes, headers, and query params", () => {
    const now = Date.now();
    const original: Collection = {
      id: "col_roundtrip",
      name: "Full Feature API",
      description: "Covers every Rustman request feature",
      createdAt: now,
      updatedAt: now,
      requests: [
        {
          id: "req_root_get",
          name: "Search Users",
          updatedAt: now,
          draft: createBlankRequestDraft({
            name: "Search Users",
            method: "GET",
            url: "https://api.example.com:8443/v1/users?role=admin#section",
            params: [
              createKeyValueRow("role", "admin", true, "Active role filter"),
              createKeyValueRow("inactive", "true", false, "Disabled filter"),
            ],
            headers: [
              createKeyValueRow("Accept", "application/json", true, "JSON"),
              createKeyValueRow("X-Debug", "1", false),
            ],
            auth: {
              ...createDefaultAuth(),
              type: "bearer",
              bearerToken: "{{token}}",
            },
          }),
        },
      ],
      folders: [
        {
          id: "fld_auth",
          name: "Auth & Bodies",
          requests: [
            {
              id: "req_basic_json",
              name: "Create Widget (Raw JSON)",
              updatedAt: now,
              draft: createBlankRequestDraft({
                name: "Create Widget (Raw JSON)",
                method: "POST",
                url: "{{baseUrl}}/widgets",
                headers: [
                  createKeyValueRow("Content-Type", "application/json"),
                ],
                auth: {
                  ...createDefaultAuth(),
                  type: "basic",
                  basicUsername: "alice",
                  basicPassword: "s3cr3t",
                },
                body: {
                  ...createDefaultBody(),
                  mode: "raw",
                  rawLanguage: "json",
                  raw: '{"name":"Sprocket","count":3}',
                },
              }),
            },
            {
              id: "req_apikey_urlencoded",
              name: "Update Profile (URLEncoded)",
              updatedAt: now,
              draft: createBlankRequestDraft({
                name: "Update Profile (URLEncoded)",
                method: "PUT",
                url: "https://api.example.com/profile",
                auth: {
                  ...createDefaultAuth(),
                  type: "apikey",
                  apiKeyName: "api_key",
                  apiKeyValue: "key-999",
                  apiKeyIn: "query",
                },
                body: {
                  ...createDefaultBody(),
                  mode: "urlencoded",
                  urlencoded: [
                    createKeyValueRow("display_name", "Jane Doe", true),
                    createKeyValueRow("legacy", "0", false),
                  ],
                },
              }),
            },
          ],
          folders: [
            {
              id: "fld_deep",
              name: "Nested Uploads",
              folders: [],
              requests: [
                {
                  id: "req_formdata",
                  name: "Upload Avatar",
                  updatedAt: now,
                  draft: createBlankRequestDraft({
                    name: "Upload Avatar",
                    method: "PATCH",
                    url: "{{baseUrl}}/upload",
                    auth: {
                      ...createDefaultAuth(),
                      type: "apikey",
                      apiKeyName: "X-Custom-Key",
                      apiKeyValue: "hdr-123",
                      apiKeyIn: "header",
                    },
                    body: {
                      ...createDefaultBody(),
                      mode: "formdata",
                      formdata: [
                        createFormDataRow("caption", "Profile pic", "text", true),
                        {
                          ...createFormDataRow(
                            "avatar",
                            "/tmp/avatar.png",
                            "file",
                            true,
                          ),
                          fileName: "avatar.png",
                        },
                        createFormDataRow("unused", "skip", "text", false),
                      ],
                    },
                  }),
                },
                {
                  id: "req_xml",
                  name: "Send XML",
                  updatedAt: now,
                  draft: createBlankRequestDraft({
                    name: "Send XML",
                    method: "POST",
                    url: "https://api.example.com/xml",
                    body: {
                      ...createDefaultBody(),
                      mode: "raw",
                      rawLanguage: "xml",
                      raw: "<ping><ok>true</ok></ping>",
                    },
                  }),
                },
              ],
            },
          ],
        },
      ],
    };

    const exportedJson = exportPostmanCollectionV21(original);
    const parsedDoc = JSON.parse(exportedJson) as {
      info: { schema: string; name: string; _postman_id: string };
      item: unknown[];
    };
    expect(parsedDoc.info.schema).toBe(
      "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
    );
    expect(parsedDoc.info._postman_id).toBe("col_roundtrip");

    const { collection: imported, requestCount } =
      importPostmanCollectionV21(exportedJson);
    expect(requestCount).toBe(5);
    expect(imported.name).toBe("Full Feature API");
    expect(imported.description).toBe("Covers every Rustman request feature");

    // Root request check
    expect(imported.requests).toHaveLength(1);
    const rootReq = imported.requests[0];
    expect(rootReq.name).toBe("Search Users");
    expect(rootReq.draft.method).toBe("GET");
    expect(rootReq.draft.url).toBe(
      "https://api.example.com:8443/v1/users?role=admin#section",
    );
    expect(rootReq.draft.params).toHaveLength(2);
    expect(rootReq.draft.params[0]).toMatchObject({
      key: "role",
      value: "admin",
      enabled: true,
      description: "Active role filter",
    });
    expect(rootReq.draft.params[1]).toMatchObject({
      key: "inactive",
      value: "true",
      enabled: false,
    });
    expect(rootReq.draft.headers[1].enabled).toBe(false);
    expect(rootReq.draft.auth).toMatchObject({
      type: "bearer",
      bearerToken: "{{token}}",
    });

    // Nested folder level 1
    expect(imported.folders).toHaveLength(1);
    const f1 = imported.folders[0];
    expect(f1.name).toBe("Auth & Bodies");
    expect(f1.requests).toHaveLength(2);
    expect(f1.requests[0].draft.auth).toMatchObject({
      type: "basic",
      basicUsername: "alice",
      basicPassword: "s3cr3t",
    });
    expect(f1.requests[0].draft.body).toMatchObject({
      mode: "raw",
      rawLanguage: "json",
      raw: '{"name":"Sprocket","count":3}',
    });
    expect(f1.requests[1].draft.auth).toMatchObject({
      type: "apikey",
      apiKeyName: "api_key",
      apiKeyValue: "key-999",
      apiKeyIn: "query",
    });
    expect(f1.requests[1].draft.body.mode).toBe("urlencoded");
    expect(f1.requests[1].draft.body.urlencoded).toHaveLength(2);
    expect(f1.requests[1].draft.body.urlencoded[1].enabled).toBe(false);

    // Nested folder level 2
    expect(f1.folders).toHaveLength(1);
    const f2 = f1.folders[0];
    expect(f2.name).toBe("Nested Uploads");
    expect(f2.requests).toHaveLength(2);
    const fdReq = f2.requests[0];
    expect(fdReq.draft.method).toBe("PATCH");
    expect(fdReq.draft.auth).toMatchObject({
      type: "apikey",
      apiKeyName: "X-Custom-Key",
      apiKeyValue: "hdr-123",
      apiKeyIn: "header",
    });
    expect(fdReq.draft.body.mode).toBe("formdata");
    expect(fdReq.draft.body.formdata[0]).toMatchObject({
      key: "caption",
      value: "Profile pic",
      type: "text",
      enabled: true,
    });
    expect(fdReq.draft.body.formdata[1]).toMatchObject({
      key: "avatar",
      value: "/tmp/avatar.png",
      fileName: "avatar.png",
      type: "file",
      enabled: true,
    });
    expect(fdReq.draft.body.formdata[2].enabled).toBe(false);

    const xmlReq = f2.requests[1];
    expect(xmlReq.draft.body).toMatchObject({
      mode: "raw",
      rawLanguage: "xml",
      raw: "<ping><ok>true</ok></ping>",
    });
  });

  test("handles string URLs, structured URLs without raw, inherited auth, GraphQL, and disabled body", () => {
    const doc = {
      info: {
        name: "Edge Case Collection",
        description: { content: "Object description format" },
        schema:
          "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
      },
      auth: {
        type: "bearer",
        bearer: [{ key: "token", value: "col-inherited-token" }],
      },
      item: [
        {
          name: "String Request Shorthand",
          request: "https://example.com/items?page=2&sort=asc",
        },
        {
          name: "Object URL Without Raw + NoAuth Override",
          request: {
            method: "delete",
            header: "X-One: 1\nX-Two: 2",
            auth: { type: "noauth" },
            url: {
              protocol: "https",
              host: ["api", "demo", "dev"],
              port: "9000",
              path: ["v2", "items", "42"],
              query: [
                { key: "force", value: "true" },
                { key: "dryRun", value: "1", disabled: true },
              ],
              hash: "done",
            },
            body: {
              mode: "raw",
              raw: "ignored",
              disabled: true,
            },
          },
        },
        {
          name: "GraphQL Query",
          request: {
            method: "POST",
            url: "https://api.demo.dev/graphql",
            body: {
              mode: "graphql",
              graphql: {
                query: "query { viewer { id } }",
                variables: '{"limit": 5}',
              },
            },
          },
        },
        {
          name: "Empty Folder",
          item: [],
        },
      ],
    };

    const { collection, requestCount } = importPostmanCollectionV21(
      JSON.stringify(doc),
    );
    expect(requestCount).toBe(3);
    expect(collection.description).toBe("Object description format");
    expect(collection.folders).toHaveLength(1);
    expect(collection.folders[0].name).toBe("Empty Folder");

    // 1. String shorthand inherits collection bearer auth + parses query params
    const r1 = collection.requests[0];
    expect(r1.draft.method).toBe("GET");
    expect(r1.draft.url).toBe("https://example.com/items?page=2&sort=asc");
    expect(r1.draft.params).toHaveLength(2);
    expect(r1.draft.auth.type).toBe("inherit");
    expect(collection.auth).toMatchObject({
      type: "bearer",
      bearerToken: "col-inherited-token",
    });

    // 2. Structured URL without raw + noauth override + header string + disabled body
    const r2 = collection.requests[1];
    expect(r2.draft.method).toBe("DELETE");
    expect(r2.draft.url).toBe(
      "https://api.demo.dev:9000/v2/items/42?force=true#done",
    );
    expect(r2.draft.params).toHaveLength(2);
    expect(r2.draft.headers).toHaveLength(2);
    expect(r2.draft.auth.type).toBe("none");
    expect(r2.draft.body.mode).toBe("none");

    // 3. GraphQL converted cleanly to raw JSON + inherits collection auth
    const r3 = collection.requests[2];
    expect(r3.draft.body.mode).toBe("raw");
    expect(r3.draft.body.rawLanguage).toBe("json");
    expect(JSON.parse(r3.draft.body.raw)).toEqual({
      query: "query { viewer { id } }",
      variables: { limit: 5 },
    });
    expect(r3.draft.auth.type).toBe("inherit");

    // Export keeps inheritance: no auth on inheriting requests, noauth where it stops.
    const exported = JSON.parse(exportPostmanCollectionV21(collection)) as {
      auth?: { type: string };
      item: { name: string; request?: { auth?: { type: string } } }[];
    };
    const exportedItem = (name: string) => exported.item.find((i) => i.name === name)?.request;
    expect(exported.auth?.type).toBe("bearer");
    expect(exportedItem(r1.name)?.auth).toBeUndefined();
    expect(exportedItem(r2.name)?.auth?.type).toBe("noauth");
  });

  test("throws clear validation errors on malformed Postman JSON", () => {
    expect(() => importPostmanCollectionV21("")).toThrow("input is empty");
    expect(() => importPostmanCollectionV21("{broken")).toThrow("Invalid Postman");
    expect(() => importPostmanCollectionV21("[]")).toThrow("JSON object");
    expect(() => importPostmanCollectionV21("{}")).toThrow("missing info.name");
    expect(() =>
      importPostmanCollectionV21(JSON.stringify({ info: { name: "   " } })),
    ).toThrow("missing info.name");
    expect(() =>
      importPostmanCollectionV21(
        JSON.stringify({
          info: {
            name: "Old",
            schema: "https://schema.getpostman.com/json/collection/v1.0.0/",
          },
        }),
      ),
    ).toThrow("v1");
    expect(() =>
      importPostmanCollectionV21(
        JSON.stringify({ info: { name: "Bad Items" }, item: "not-array" }),
      ),
    ).toThrow("'item' must be an array");

    // Empty collection is valid
    const empty = importPostmanCollectionV21(
      JSON.stringify({ info: { name: "Empty Col" }, item: [] }),
    );
    expect(empty.collection.name).toBe("Empty Col");
    expect(empty.requestCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 3. Seed Data Tests
// ---------------------------------------------------------------------------

describe("Starter Seed Data", () => {
  test("provides ready-to-send first request and environments matching {{baseUrl}}", () => {
    const cols = createSeedCollections();
    const envs = createSeedEnvironments();

    expect(cols.length).toBeGreaterThanOrEqual(1);
    expect(cols[0].requests.length).toBeGreaterThanOrEqual(3);
    expect(cols[0].requests[0].draft.method).toBe("GET");
    expect(cols[0].requests[0].draft.url).toBe("{{baseUrl}}/posts/1");
    expect(cols[0].folders.length).toBeGreaterThanOrEqual(1);
    expect(cols[0].folders[0].folders.length).toBeGreaterThanOrEqual(1);

    expect(envs.length).toBeGreaterThanOrEqual(2);
    const starterVars = envs[0].variables;
    expect(starterVars.find((v) => v.key === "baseUrl")?.value).toBe(
      "https://jsonplaceholder.typicode.com",
    );
    expect(starterVars.find((v) => v.key === "echoUrl")?.value).toBe(
      "https://httpbin.org",
    );
    expect(starterVars.find((v) => v.key === "apiToken")?.secret).toBe(true);

    // Seed collection round-trips cleanly through Postman v2.1 exporter/importer
    const exported = exportPostmanCollectionV21(cols[0]);
    const reimported = importPostmanCollectionV21(exported);
    expect(reimported.collection.name).toBe(cols[0].name);
    expect(reimported.requestCount).toBeGreaterThanOrEqual(8);
  });
});

// ---------------------------------------------------------------------------
// 4. WorkspaceStore Tests
// ---------------------------------------------------------------------------

describe("WorkspaceStore", () => {
  test("hydrates first launch with seed data and returning launch from persisted snapshot", async () => {
    // 1. Empty adapter -> keeps seed data
    const emptyAdapter = createMemoryStoreAdapter();
    const freshStore = createWorkspaceStore(emptyAdapter, {
      saveDebounceMs: 10,
    });
    await waitFor(() => freshStore.ready());
    expect(freshStore.collections()[0].name).toBe("Starter APIs");
    expect(freshStore.activeVariables().baseUrl).toBe(
      "https://jsonplaceholder.typicode.com",
    );

    // 2. Persisted snapshot -> hydrates saved collections, history, envs, and opens first saved request
    const savedCol: Collection = {
      id: "col_saved",
      name: "Persisted API",
      folders: [],
      requests: [
        {
          id: "req_saved_1",
          name: "Health Check",
          updatedAt: 1000,
          draft: createBlankRequestDraft({
            name: "Health Check",
            method: "GET",
            url: "{{host}}/health",
          }),
        },
      ],
      createdAt: 1000,
      updatedAt: 1000,
    };
    const savedSnapshot: PersistedWorkspaceSnapshot = {
      version: 1,
      collections: [savedCol],
      history: [
        {
          id: "hist_1",
          timestamp: 1000,
          method: "GET",
          url: "https://example.com/ping",
          resolvedUrl: "https://example.com/ping",
          status: 200,
          statusText: "OK",
          elapsedMs: 12,
          sizeBytes: 4,
          errorMessage: null,
          draft: createBlankRequestDraft({ url: "https://example.com/ping" }),
        },
      ],
      environments: [
        {
          id: "env_prod",
          name: "Production",
          updatedAt: 1000,
          variables: [createEnvVariable("host", "https://prod.example.com")],
        },
      ],
      activeEnvId: "env_prod",
    };

    const hydratedAdapter = createMemoryStoreAdapter({
      [WORKSPACE_STORAGE_KEY]: savedSnapshot,
    });
    const hydratedStore = createWorkspaceStore(hydratedAdapter, {
      saveDebounceMs: 10,
    });
    await waitFor(() => hydratedStore.ready());

    expect(hydratedStore.collections()).toHaveLength(1);
    expect(hydratedStore.collections()[0].name).toBe("Persisted API");
    expect(hydratedStore.history()).toHaveLength(1);
    expect(hydratedStore.activeEnvId()).toBe("env_prod");
    expect(hydratedStore.activeVariables().host).toBe(
      "https://prod.example.com",
    );
    expect(hydratedStore.activeTab().savedRequestId).toBe("req_saved_1");
    expect(hydratedStore.activeTab().draft.url).toBe("{{host}}/health");

    // 3. Intentionally emptied persisted workspace is honored (not re-seeded!)
    const emptyPersisted = createMemoryStoreAdapter({
      [WORKSPACE_STORAGE_KEY]: {
        version: 1,
        collections: [],
        history: [],
        environments: [],
        activeEnvId: "deleted_env",
      },
    });
    const emptyWs = createWorkspaceStore(emptyPersisted, {
      saveDebounceMs: 10,
    });
    await waitFor(() => emptyWs.ready());
    expect(emptyWs.collections()).toHaveLength(0);
    expect(emptyWs.environments()).toHaveLength(0);
    expect(emptyWs.activeEnvId()).toBeNull();

    // 4. Split-key fallback hydration when unified workspace key is absent
    const splitAdapter = createMemoryStoreAdapter({
      collections: [savedCol],
      history: [],
      environments: [
        {
          id: "env_split",
          name: "Split Env",
          updatedAt: 1000,
          variables: [createEnvVariable("host", "https://split.example.com")],
        },
      ],
    });
    const splitWs = createWorkspaceStore(splitAdapter, { saveDebounceMs: 10 });
    await waitFor(() => splitWs.ready());
    expect(splitWs.collections()).toHaveLength(1);
    expect(splitWs.collections()[0].name).toBe("Persisted API");
    expect(splitWs.activeEnvId()).toBe("env_split");
  });

  test("debounced auto-save persists mutations and strips non-serializable File handles", async () => {
    const adapter = createMemoryStoreAdapter();
    const ws = createWorkspaceStore(adapter, {
      saveDebounceMs: 15,
      skipHydration: true,
    });

    const col = ws.createCollection("AutoSave Col");
    const fakeFile = new File(["hello"], "note.txt", { type: "text/plain" });
    const draftWithFile = createBlankRequestDraft({
      name: "Upload",
      method: "POST",
      url: "https://example.com/upload",
      body: {
        ...createDefaultBody(),
        mode: "formdata",
        formdata: [
          {
            ...createFormDataRow("file", "note.txt", "file", true),
            fileName: "note.txt",
            file: fakeFile,
          },
        ],
      },
    });
    ws.addRequestToCollection(col.id, null, draftWithFile);
    const env = ws.createEnvironment("Staging");
    ws.setActiveEnvId(env.id);

    // Wait for debounce window to flush
    await waitFor(() => adapter.data.has(WORKSPACE_STORAGE_KEY));

    const persisted = await adapter.readJson<PersistedWorkspaceSnapshot>(
      WORKSPACE_STORAGE_KEY,
    );
    expect(persisted).not.toBeNull();
    expect(persisted!.activeEnvId).toBe(env.id);
    const savedCol = persisted!.collections.find((c) => c.id === col.id)!;
    expect(savedCol.requests[0].draft.body.formdata[0].file).toBeNull();
    expect(savedCol.requests[0].draft.body.formdata[0].fileName).toBe(
      "note.txt",
    );
  });

  test("supports multi-tab management, URL <-> Params sync, and dirty tracking", () => {
    const ws = createWorkspaceStore(createMemoryStoreAdapter(), {
      skipHydration: true,
    });

    const firstId = ws.activeTabId();
    expect(ws.activeTab().dirty).toBe(false);

    // URL -> Params sync
    ws.setActiveUrl("https://api.example.com/items?q={{search}}&limit=10");
    expect(ws.activeTab().dirty).toBe(true);
    expect(ws.activeTab().draft.params.map((p) => [p.key, p.value])).toEqual([
      ["q", "{{search}}"],
      ["limit", "10"],
    ]);

    // Params -> URL sync (preserving disabled row and template)
    ws.setActiveParams([
      createKeyValueRow("q", "{{search}}", true),
      createKeyValueRow("draft", "1", false),
      createKeyValueRow("page", "2", true),
    ]);
    expect(ws.activeTab().draft.url).toBe(
      "https://api.example.com/items?q={{search}}&page=2",
    );

    // Sub-tabs and word wrap
    ws.setActiveRequestSubTab("headers");
    ws.setActiveResponseSubTab("cookies");
    expect(ws.activeTab().activeRequestTab).toBe("headers");
    expect(ws.activeTab().activeResponseTab).toBe("cookies");
    const beforeWrap = ws.responseWordWrap();
    ws.toggleResponseWordWrap();
    expect(ws.responseWordWrap()).toBe(!beforeWrap);

    // New, duplicate, select, and close tabs
    const secondId = ws.newTab({ name: "Tab 2", method: "POST" });
    expect(ws.tabs()).toHaveLength(2);
    expect(ws.activeTabId()).toBe(secondId);

    const dupId = ws.duplicateTab(secondId);
    expect(ws.tabs()).toHaveLength(3);
    expect(ws.activeTab().draft.name).toBe("Tab 2 Copy");

    ws.selectTab(firstId);
    expect(ws.activeTabId()).toBe(firstId);

    ws.closeTab(dupId);
    ws.closeTab(secondId);
    expect(ws.tabs()).toHaveLength(1);

    // Closing the final tab replaces it with a fresh blank tab
    ws.closeTab(firstId);
    expect(ws.tabs()).toHaveLength(1);
    expect(ws.activeTabId()).not.toBe(firstId);
  });

  test("handles recursive folder & request CRUD and keeps linked open tabs synchronized", () => {
    const ws = createWorkspaceStore(createMemoryStoreAdapter(), {
      skipHydration: true,
    });

    const col = ws.createCollection("Orders API");
    ws.renameCollection(col.id, "Commerce API");
    expect(ws.collections().find((c) => c.id === col.id)?.name).toBe(
      "Commerce API",
    );

    // Invalid targets return null cleanly
    expect(ws.createFolder("missing_col", null, "Nope")).toBeNull();
    expect(ws.createFolder(col.id, "missing_parent", "Nope")).toBeNull();

    // Nested folder creation
    const f1 = ws.createFolder(col.id, null, "V1");
    expect(f1).not.toBeNull();
    const f2 = ws.createFolder(col.id, f1!.id, "Checkout");
    expect(f2).not.toBeNull();

    // Rename nested folder
    ws.renameFolder(col.id, f2!.id, "Payments");
    const foundCol = () => ws.collections().find((c) => c.id === col.id)!;
    expect(foundCol().folders[0].folders[0].name).toBe("Payments");

    // Unlinked tab saveActiveTab() opens Save modal
    ws.newTab({ name: "Charge Card", method: "POST", url: "https://pay.test/charge" });
    expect(ws.saveModalOpen()).toBe(false);
    ws.saveActiveTab();
    expect(ws.saveModalOpen()).toBe(true);

    // Save active tab into deeply nested folder
    ws.saveActiveTabToCollection(col.id, f2!.id, "Charge Customer");
    expect(ws.saveModalOpen()).toBe(false);
    expect(ws.activeTab().dirty).toBe(false);
    expect(ws.activeTab().folderId).toBe(f2!.id);
    const savedId = ws.activeTab().savedRequestId!;
    expect(savedId).toBeTruthy();

    // Modify active tab and save in place -> updates nested collection item!
    ws.setActiveUrl("https://pay.test/v2/charge");
    expect(ws.activeTab().dirty).toBe(true);
    ws.saveActiveTab();
    expect(ws.activeTab().dirty).toBe(false);
    const savedItem = foundCol().folders[0].folders[0].requests[0];
    expect(savedItem.id).toBe(savedId);
    expect(savedItem.draft.url).toBe("https://pay.test/v2/charge");

    // Opening already-open saved request activates existing tab rather than duplicating
    const tabCountBefore = ws.tabs().length;
    ws.openCollectionRequest(col.id, f2!.id, savedItem);
    expect(ws.tabs()).toHaveLength(tabCountBefore);

    // Rename nested request updates both collection and open tab title without dirtying tab
    ws.renameCollectionRequest(col.id, savedId, "Create Payment Intent");
    expect(foundCol().folders[0].folders[0].requests[0].name).toBe(
      "Create Payment Intent",
    );
    expect(ws.activeTab().draft.name).toBe("Create Payment Intent");
    expect(ws.activeTab().dirty).toBe(false);

    // Duplicate nested request inserts right after original inside the same folder
    ws.duplicateCollectionRequest(col.id, savedId);
    expect(foundCol().folders[0].folders[0].requests).toHaveLength(2);
    expect(foundCol().folders[0].folders[0].requests[1].name).toBe(
      "Create Payment Intent Copy",
    );

    // Delete single nested request unlinks active tab
    ws.deleteCollectionRequest(col.id, savedId);
    expect(foundCol().folders[0].folders[0].requests).toHaveLength(1);
    expect(ws.activeTab().savedRequestId).toBeNull();

    // Open remaining request in nested folder, then delete parent folder -> unlinks tab!
    const remaining = foundCol().folders[0].folders[0].requests[0];
    ws.openCollectionRequest(col.id, f2!.id, remaining);
    expect(ws.activeTab().savedRequestId).toBe(remaining.id);
    ws.deleteFolder(col.id, f1!.id);
    expect(foundCol().folders).toHaveLength(0);
    expect(ws.activeTab().savedRequestId).toBeNull();
    expect(ws.activeTab().collectionId).toBeNull();

    // Delete collection removes it cleanly
    ws.deleteCollection(col.id);
    expect(ws.collections().some((c) => c.id === col.id)).toBe(false);
  });

  test("executes HTTP requests, records success/error/cancel history, caps history at 200, and replays", async () => {
    // Seed 199 existing history entries to verify strict 200 cap
    const preloadedHistory: HistoryEntry[] = Array.from(
      { length: 199 },
      (_, i) => ({
        id: `hist_pre_${i}`,
        timestamp: 1000 + i,
        method: "GET",
        url: `https://example.com/${i}`,
        resolvedUrl: `https://example.com/${i}`,
        status: 200,
        statusText: "OK",
        elapsedMs: 5,
        sizeBytes: 2,
        errorMessage: null,
        draft: createBlankRequestDraft({ url: `https://example.com/${i}` }),
      }),
    );

    const adapter = createMemoryStoreAdapter({
      [WORKSPACE_STORAGE_KEY]: {
        version: 1,
        collections: createSeedCollections(),
        history: preloadedHistory,
        environments: createSeedEnvironments(),
        activeEnvId: null,
      },
    });

    const ws = createWorkspaceStore(adapter, {
      saveDebounceMs: 10,
      defaultHistoryLimit: 200,
    });
    await waitFor(() => ws.ready());
    expect(ws.history()).toHaveLength(199);

    // Activate starter env so {{baseUrl}} resolves
    ws.setActiveEnvId(ws.environments()[0].id);

    const originalFetch = globalThis.fetch;
    try {
      // 1. Successful request -> pushes history to 200
      let capturedUrl = "";
      globalThis.fetch = (async (input: string | URL | Request) => {
        capturedUrl = typeof input === "string" ? input : input.toString();
        return new Response(JSON.stringify({ ok: true, id: 1 }), {
          status: 200,
          statusText: "OK",
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      await ws.sendActiveRequest();
      expect(capturedUrl).toBe("https://jsonplaceholder.typicode.com/posts/1");
      expect(ws.activeTab().loading).toBe(false);
      expect(ws.activeTab().error).toBeNull();
      expect(ws.activeTab().response?.status).toBe(200);
      expect(ws.history()).toHaveLength(200);
      expect(ws.history()[0].status).toBe(200);

      // 2. Network error -> records error entry AND stays capped at 200!
      globalThis.fetch = (async () => {
        throw new Error("Connection refused");
      }) as typeof fetch;

      await ws.sendActiveRequest();
      expect(ws.activeTab().response).toBeNull();
      expect(ws.activeTab().error?.message).toContain("Connection refused");
      expect(ws.history()).toHaveLength(200);
      expect(ws.history()[0].status).toBeNull();
      expect(ws.history()[0].errorMessage).toContain("Connection refused");

      // 3. Cancel active in-flight request
      globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        })) as typeof fetch;

      const pendingSend = ws.sendActiveRequest();
      expect(ws.activeTab().loading).toBe(true);
      ws.cancelActiveRequest();
      await pendingSend;
      expect(ws.activeTab().loading).toBe(false);
      expect(ws.activeTab().error?.kind).toBe("aborted");
      expect(ws.history()).toHaveLength(200);
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 4. Replay history entry into a new tab, delete one entry, and clear all
    // The list holds summaries; opening an entry reads its request from storage.
    const entryToReplay = ws.history()[0];
    expect("draft" in entryToReplay).toBe(false);
    const tabsBefore = ws.tabs().length;
    expect(await ws.openHistoryEntry(entryToReplay)).toBe(true);
    expect(ws.tabs()).toHaveLength(tabsBefore + 1);
    expect(ws.activeTab().draft.url).toBe(entryToReplay.url);
    expect(ws.activeTab().draft.name).toBe(entryToReplay.name);

    ws.deleteHistoryEntry(entryToReplay.id);
    expect(ws.history()).toHaveLength(199);

    ws.clearHistory();
    expect(ws.history()).toHaveLength(0);
  });

  test("supports environment CRUD, Postman & cURL import/export, modals, toast, and saveToDataFile", async () => {
    const adapter = createMemoryStoreAdapter(undefined, {
      supportTextFiles: true,
      virtualRoot: "/Users/test/.rustman",
    });
    const ws = createWorkspaceStore(adapter, {
      skipHydration: true,
      toastDurationMs: 5000,
    });

    // Environments CRUD
    const env = ws.createEnvironment("QA");
    ws.renameEnvironment(env.id, "QA Cluster");
    ws.setEnvironmentVariables(env.id, [
      createEnvVariable("api", "https://qa.internal", true, false),
      createEnvVariable("disabledKey", "ignored", false, false),
    ]);
    ws.setActiveEnvId(env.id);
    expect(ws.activeEnvironment()?.name).toBe("QA Cluster");
    expect(ws.activeVariables()).toEqual({ api: "https://qa.internal" });

    // Deleting active environment clears activeEnvId
    ws.deleteEnvironment(env.id);
    expect(ws.activeEnvId()).toBeNull();
    expect(ws.activeVariables()).toEqual({});

    // Postman import & export via store
    const exported = await ws.exportCollectionAsPostman(ws.collections()[0].id);
    expect(exported).not.toBeNull();
    expect(await ws.exportCollectionAsPostman("missing")).toBeNull();

    const imported = ws.importPostmanJson(exported!);
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.requestCount).toBeGreaterThanOrEqual(8);
    }

    const badImport = ws.importPostmanJson("{invalid");
    expect(badImport.ok).toBe(false);

    // cURL import & export via store
    const curlOk = ws.importCurlToNewTab(
      "curl -X GET https://api.example.com/status",
    );
    expect(curlOk.ok).toBe(true);
    expect(ws.exportActiveRequestAsCurl()).toContain("https://api.example.com/status");
    expect(ws.importCurlToNewTab("   ").ok).toBe(false);

    // Modals, sidebar, toast, and saveToDataFile
    ws.setSidebarSection("history");
    ws.setSidebarSearch("posts");
    expect(ws.sidebarSection()).toBe("history");
    expect(ws.sidebarSearch()).toBe("posts");

    ws.openImportModal("postman");
    expect(ws.importModalOpen()).toBe(true);
    expect(ws.importModalMode()).toBe("postman");
    ws.closeImportModal();
    expect(ws.importModalOpen()).toBe(false);

    ws.openExportModal({
      title: "Export Collection",
      format: "postman",
      content: "{}",
      suggestedFilename: "col.json",
    });
    expect(ws.exportModalData()?.suggestedFilename).toBe("col.json");
    ws.closeExportModal();
    expect(ws.exportModalData()).toBeNull();

    ws.openPromptModal({
      title: "Rename",
      label: "Name",
      initialValue: "Old",
      submitLabel: "Save",
      onSubmit: () => {},
    });
    expect(ws.promptModalData()?.title).toBe("Rename");
    ws.closePromptModal();
    expect(ws.promptModalData()).toBeNull();

    ws.showToast("Saved!", "success");
    expect(ws.toast()?.text).toBe("Saved!");
    ws.dismissToast();
    expect(ws.toast()).toBeNull();

    const savedFile = await ws.saveToDataFile("starter.json", '{"ok":true}');
    expect(savedFile).toBe("/Users/test/.rustman/exports/starter.json");
    expect(adapter.files.get(savedFile!)).toBe('{"ok":true}');
  });

  test("Postman v2.1 round-trips collection/folder/request scripts and collection variables", () => {
    const col: Collection = {
      id: "col_scripts",
      name: "Scripted API",
      scripts: {
        preRequest: 'console.log("col pre");',
        postResponse: 'pm.test("col ok", () => pm.response.to.be.success);',
      },
      variables: [
        createEnvVariable("apiBase", "https://api.scripted.test", true, false),
        createEnvVariable("clientSecret", "s3cr3t", true, true),
        createEnvVariable("disabledVar", "skip", false, false),
      ],
      folders: [
        {
          id: "fld_auth",
          name: "Auth",
          scripts: {
            preRequest: 'console.log("fld pre");',
            postResponse: 'console.log("fld post");',
          },
          folders: [],
          requests: [
            {
              id: "req_login",
              name: "Login",
              updatedAt: Date.now(),
              draft: createBlankRequestDraft({
                name: "Login",
                method: "POST",
                url: "{{apiBase}}/login",
                scripts: {
                  preRequest: 'pm.request.headers.upsert("X-Step", "login");',
                  postResponse: 'pm.collectionVariables.set("token", pm.response.json().token);',
                },
              }),
            },
          ],
        },
      ],
      requests: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const json = exportPostmanCollectionV21(col);
    const reimported = importPostmanCollectionV21(json);

    expect(reimported.collection.scripts?.preRequest).toBe('console.log("col pre");');
    expect(reimported.collection.scripts?.postResponse).toBe(
      'pm.test("col ok", () => pm.response.to.be.success);',
    );
    expect(reimported.collection.variables).toHaveLength(3);
    expect(reimported.collection.variables?.[1].secret).toBe(true);
    expect(reimported.collection.variables?.[2].enabled).toBe(false);
    expect(reimported.collection.folders[0].scripts?.preRequest).toBe(
      'console.log("fld pre");',
    );
    expect(reimported.collection.folders[0].scripts?.postResponse).toBe(
      'console.log("fld post");',
    );
    expect(reimported.collection.folders[0].requests[0].draft.scripts.postResponse).toBe(
      'pm.collectionVariables.set("token", pm.response.json().token);',
    );
  });

  test("WorkspaceStore persists globals, collection scripts/variables, runs 3-tier scripts, and streams console entries", async () => {
    const adapter = createMemoryStoreAdapter();
    const ws = createWorkspaceStore(adapter, {
      skipHydration: true,
      saveDebounceMs: 10,
    });

    ws.setGlobalVariables([createEnvVariable("gPrefix", "https://api.ws.test", true, false)]);
    const col = ws.createCollection("WS Scripts");
    ws.setCollectionVariables(col.id, [createEnvVariable("cPath", "/users", true, false)]);
    ws.updateCollectionScripts(col.id, {
      preRequest: 'console.log("col-pre");',
      postResponse: 'pm.test("col-status", () => pm.response.to.have.status(200));',
    });
    const folder = ws.createFolder(col.id, null, "Users")!;
    ws.updateFolderScripts(col.id, folder.id, {
      preRequest: 'console.log("fld-pre");',
      postResponse: "",
    });
    const req = ws.addRequestToCollection(
      col.id,
      folder.id,
      createBlankRequestDraft({
        name: "List Users",
        method: "GET",
        url: "{{gPrefix}}{{cPath}}",
        scripts: {
          preRequest: 'console.log("req-pre");',
          postResponse: 'pm.collectionVariables.set("lastUser", pm.response.json().user);',
        },
      }),
    )!;
    ws.openCollectionRequest(col.id, folder.id, req);

    expect(ws.resolvedVariablesForActiveTab()).toMatchObject({
      gPrefix: "https://api.ws.test",
      cPath: "/users",
    });

    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ user: "alice" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;

      await ws.sendActiveRequest();
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(ws.activeTab().testResults).toHaveLength(1);
    expect(ws.activeTab().testResults[0].passed).toBe(true);
    expect(ws.consoleEntries().length).toBe(4); // col-pre, fld-pre, req-pre, network

    const updatedCol = ws.collections().find((c) => c.id === col.id);
    expect(updatedCol?.variables?.find((v) => v.key === "lastUser")?.value).toBe("alice");

    await sleep(30);

    // Reload from persisted snapshot and confirm globals + collection scripts/vars survived
    const ws2 = createWorkspaceStore(adapter, { saveDebounceMs: 10 });
    await waitFor(() => ws2.ready());
    expect(ws2.globals()[0].key).toBe("gPrefix");
    const restoredCol = ws2.collections().find((c) => c.name === "WS Scripts");
    expect(restoredCol?.scripts?.preRequest).toBe('console.log("col-pre");');
    expect(restoredCol?.folders[0].scripts?.preRequest).toBe('console.log("fld-pre");');
    expect(restoredCol?.variables?.find((v) => v.key === "lastUser")?.value).toBe("alice");
  });

  test("persists request cookies, hydrates legacy drafts without cookies, and round-trips Postman v2.1 Cookie headers", async () => {
    // 1. Legacy snapshot without `draft.cookies` hydrates with empty cookies array
    const adapter = createMemoryStoreAdapter();
    await adapter.writeJson(WORKSPACE_STORAGE_KEY, {
      version: 2,
      collections: [
        {
          id: "col_legacy",
          name: "Legacy",
          folders: [],
          requests: [
            {
              id: "req_legacy",
              name: "Old Request",
              updatedAt: 1000,
              draft: {
                name: "Old Request",
                method: "GET",
                url: "https://example.com/old",
                params: [],
                headers: [],
              },
            },
          ],
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      history: [],
      environments: [],
      activeEnvId: null,
    });

    const ws = createWorkspaceStore(adapter, { saveDebounceMs: 10 });
    await waitFor(() => ws.ready());
    expect(ws.collections()[0].requests[0].draft.cookies).toEqual([]);

    // 2. Saving a request with cookies persists and reloads intact
    ws.updateActiveDraft((d) => ({
      ...d,
      cookies: [
        createKeyValueRow("sid", "abc123", true),
        createKeyValueRow("debug", "1", false),
      ],
    }));
    ws.saveActiveTab();
    await sleep(30);

    const wsReloaded = createWorkspaceStore(adapter, { saveDebounceMs: 10 });
    await waitFor(() => wsReloaded.ready());
    expect(
      wsReloaded.collections()[0].requests[0].draft.cookies.map((c) => [
        c.key,
        c.value,
        c.enabled,
      ]),
    ).toEqual([
      ["sid", "abc123", true],
      ["debug", "1", false],
    ]);

    // 3. Postman v2.1 export -> import round-trip extracts Cookie header into draft.cookies
    const exported = exportPostmanCollectionV21(wsReloaded.collections()[0]);
    const parsedJson = JSON.parse(exported) as {
      item: Array<{ request: { header: Array<{ key: string; value: string; disabled?: boolean }> } }>;
    };
    const exportedHeaders = parsedJson.item[0].request.header;
    expect(exportedHeaders).toContainEqual({
      key: "Cookie",
      value: "sid=abc123",
      type: "text",
    });
    expect(exportedHeaders).toContainEqual({
      key: "Cookie",
      value: "debug=1",
      type: "text",
      disabled: true,
    });

    const reimported = importPostmanCollectionV21(exported);
    const reqDraft = reimported.collection.requests[0].draft;
    expect(reqDraft.headers.some((h) => h.key.toLowerCase() === "cookie")).toBe(
      false,
    );
    expect(reqDraft.cookies.map((c) => [c.key, c.value, c.enabled])).toEqual([
      ["sid", "abc123", true],
      ["debug", "1", false],
    ]);
  });
});

describe("console memory budget", () => {
  test("drops the body previews of the oldest network entries first and keeps the rest of each entry", () => {
    const entry = (id: string, body: string): ConsoleEntry => ({
      kind: "network",
      id,
      timestamp: 0,
      origin: "request",
      method: "GET",
      url: `https://api.test/${id}`,
      status: 200,
      statusText: "OK",
      elapsedMs: 1,
      sizeBytes: body.length,
      requestHeaders: [],
      requestBody: "",
      responseHeaders: [],
      responseBody: body,
    });
    const log: ConsoleEntry = { kind: "log", id: "log", timestamp: 0, level: "info", summary: "hi", details: [] };
    const entries = [entry("a", "x".repeat(60)), log, entry("b", "y".repeat(50)), entry("c", "z".repeat(40))];
    const bounded = boundConsoleBodies(entries, 100);
    const net = bounded.filter((e): e is Extract<ConsoleEntry, { kind: "network" }> => e.kind === "network");
    expect(net.map((e) => [e.id, e.responseBody.length, e.bodiesDropped ?? false])).toEqual([
      ["a", 0, true],
      ["b", 50, false],
      ["c", 40, false],
    ]);
    expect(net[0].url).toBe("https://api.test/a");
    expect(bounded[1]).toBe(log);
    // Within the budget nothing is copied.
    expect(boundConsoleBodies(entries, 1000)).toBe(entries);
  });
});
