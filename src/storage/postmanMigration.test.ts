import { describe, expect, test } from "nsh/test";
import { resolveEffectiveAuth } from "../engine/auth";
import { deflateRawSync } from "zlib";
import type {
  Collection,
  EnvVariable,
  Environment,
  HistoryEntry,
} from "../types/models";
import {
  createBlankRequestDraft,
  createEnvVariable,
  createId,
} from "../types/models";
import type { LocalDetectDeps, LocalDetectFsLike } from "./postmanMigration";
import {
  MAX_HISTORY_ENTRIES,
  applyPostmanMigration,
  createDefaultMigrationOptions,
  createDefaultMigrationSelection,
  detectLocalPostmanBackups,
  readLocalPostmanBackup,
  scanPostmanSources,
} from "./postmanMigration";

// ---------------------------------------------------------------------------
// Minimal ZIP Builder for Testing (Stored method 0 & Deflate method 8)
// ---------------------------------------------------------------------------

interface TestZipEntry {
  name: string;
  content: string | Uint8Array;
  method?: 0 | 8 | 99;
}

const textEncoder = new TextEncoder();

function buildTestZip(entries: TestZipEntry[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.name);
    const rawBytes =
      typeof entry.content === "string"
        ? textEncoder.encode(entry.content)
        : entry.content;
    const method = entry.method ?? 0;

    let compressedBytes: Uint8Array;
    if (method === 8) {
      const deflated = deflateRawSync(rawBytes);
      compressedBytes = new Uint8Array(
        deflated.buffer,
        deflated.byteOffset,
        deflated.byteLength,
      );
    } else {
      compressedBytes = rawBytes;
    }

    // Local File Header (30 bytes + name)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // signature
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0, true); // flags
    lv.setUint16(8, method, true); // compression method
    lv.setUint16(10, 0, true); // mod time
    lv.setUint16(12, 0, true); // mod date
    lv.setUint32(14, 0, true); // crc32 (unchecked by reader)
    lv.setUint32(18, compressedBytes.length, true); // compressed size
    lv.setUint32(22, rawBytes.length, true); // uncompressed size
    lv.setUint16(26, nameBytes.length, true); // filename length
    lv.setUint16(28, 0, true); // extra length
    localHeader.set(nameBytes, 30);

    // Central Directory Header (46 bytes + name)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // signature
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0, true); // flags
    cv.setUint16(10, method, true); // compression method
    cv.setUint16(12, 0, true); // mod time
    cv.setUint16(14, 0, true); // mod date
    cv.setUint32(16, 0, true); // crc32
    cv.setUint32(20, compressedBytes.length, true); // compressed size
    cv.setUint32(24, rawBytes.length, true); // uncompressed size
    cv.setUint16(28, nameBytes.length, true); // filename length
    cv.setUint16(30, 0, true); // extra length
    cv.setUint16(32, 0, true); // comment length
    cv.setUint16(34, 0, true); // disk start
    cv.setUint16(36, 0, true); // internal attrs
    cv.setUint32(38, 0, true); // external attrs
    cv.setUint32(42, offset, true); // relative offset of local header
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, compressedBytes);
    centralParts.push(centralHeader);
    offset += localHeader.length + compressedBytes.length;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const cp of centralParts) cdSize += cp.length;

  // End of Central Directory (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // signature
  ev.setUint16(4, 0, true); // disk number
  ev.setUint16(6, 0, true); // cd disk
  ev.setUint16(8, entries.length, true); // entries on disk
  ev.setUint16(10, entries.length, true); // total entries
  ev.setUint32(12, cdSize, true); // cd size
  ev.setUint32(16, cdOffset, true); // cd offset
  ev.setUint16(20, 0, true); // comment length

  const totalLen = offset + cdSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let cursor = 0;
  for (const p of localParts) {
    out.set(p, cursor);
    cursor += p.length;
  }
  for (const p of centralParts) {
    out.set(p, cursor);
    cursor += p.length;
  }
  out.set(eocd, cursor);
  return out;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const V21_COLLECTION = {
  info: {
    name: "Payments API",
    description: "Core payments endpoints",
    schema:
      "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
  },
  auth: {
    type: "bearer",
    bearer: [{ key: "token", value: "{{api_token}}" }],
  },
  variable: [
    { key: "baseUrl", value: "https://api.payments.test", type: "string" },
    { key: "secretKey", value: "sk_live_123", type: "secret" },
  ],
  event: [
    {
      listen: "prerequest",
      script: { exec: ["console.log('col pre');"] },
    },
  ],
  item: [
    {
      name: "Root Health",
      request: {
        method: "GET",
        url: {
          raw: "{{baseUrl}}/health?verbose=1",
          query: [{ key: "verbose", value: "1" }],
        },
        header: [{ key: "X-Client", value: "rustman" }],
      },
      event: [
        {
          listen: "test",
          script: { exec: ["pm.test('ok', () => pm.response.to.have.status(200));"] },
        },
      ],
    },
    {
      name: "Charges",
      event: [
        {
          listen: "prerequest",
          script: { exec: ["console.log('folder pre');"] },
        },
      ],
      item: [
        {
          name: "Create Charge",
          request: {
            method: "POST",
            url: "{{baseUrl}}/charges",
            body: {
              mode: "raw",
              raw: '{"amount": 500}',
              options: { raw: { language: "json" } },
            },
          },
        },
        {
          name: "Refunds",
          item: [
            {
              name: "Issue Refund (OAuth2)",
              request: {
                method: "POST",
                url: "{{baseUrl}}/refunds",
                auth: { type: "oauth2" },
                body: {
                  mode: "graphql",
                  graphql: {
                    query: "mutation { refund(id: 1) { ok } }",
                    variables: '{"dryRun": false}',
                  },
                },
              },
            },
          ],
        },
      ],
    },
  ],
};

const V20_COLLECTION = {
  info: {
    name: "Legacy v2.0 API",
    schema:
      "https://schema.getpostman.com/json/collection/v2.0.0/collection.json",
  },
  auth: {
    type: "basic",
    basic: { username: "admin", password: "secret" },
  },
  item: [
    {
      name: "Submit Form",
      request: {
        method: "POST",
        url: "https://legacy.test/form",
        body: {
          mode: "urlencoded",
          urlencoded: [{ key: "a", value: "1" }],
        },
      },
    },
  ],
};

const V1_COLLECTION = {
  id: "col-v1-1",
  name: "Postman v1 Backup Collection",
  description: "From old backup",
  order: ["req-root"],
  folders_order: ["fld-parent"],
  variables: [{ key: "v1Host", value: "https://v1.test" }],
  folders: [
    {
      id: "fld-parent",
      name: "Users",
      order: ["req-list-users"],
      folders_order: ["fld-child"],
    },
    {
      id: "fld-child",
      name: "Admin",
      folder: "fld-parent",
      order: ["req-delete-user"],
    },
  ],
  requests: [
    {
      id: "req-root",
      name: "Ping",
      method: "GET",
      url: "{{v1Host}}/ping",
      headers: "Accept: application/json\nX-Trace: abc",
      preRequestScript: "console.log('v1 pre');",
      tests: "tests['ok'] = responseCode.code === 200;",
    },
    {
      id: "req-list-users",
      name: "List Users",
      method: "GET",
      url: "{{v1Host}}/users",
      queryParams: [{ key: "limit", value: "25", enabled: true }],
      currentHelper: "bearerAuth",
      helperAttributes: { token: "v1-tok" },
    },
    {
      id: "req-delete-user",
      name: "Delete User",
      method: "DELETE",
      url: "{{v1Host}}/users/42",
      currentHelper: "awsSigV4",
      helperAttributes: {},
      dataMode: "raw",
      rawModeData: '{"reason":"cleanup"}',
    },
    {
      id: "req-orphan",
      name: "Orphan Endpoint",
      method: "POST",
      url: "{{v1Host}}/orphan",
      dataMode: "params",
      data: [
        { key: "field", value: "hello", type: "text", enabled: true },
        { key: "doc", src: "/tmp/file.pdf", type: "file", enabled: true },
      ],
    },
  ],
};

const PRODUCTION_ENV = {
  name: "Production",
  _postman_variable_scope: "environment",
  values: [
    { key: "baseUrl", value: "https://prod.api.test", enabled: true },
    {
      key: "api_token",
      value: "",
      currentValue: "tok_cur_999",
      initialValue: "tok_init",
      enabled: true,
      type: "secret",
    },
    {
      key: "fallbackKey",
      initialValue: "from_initial",
      enabled: false,
    },
  ],
};

const GLOBALS_DOC = {
  name: "Workspace Globals",
  _postman_variable_scope: "globals",
  values: [
    { key: "region", value: "us-east-1", enabled: true },
    { key: "globalSecret", value: "top-secret", enabled: true, type: "secret" },
  ],
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("scanPostmanSources — collections, environments, globals, history", () => {
  test("scans standalone v2.1 and v2.0 collections with nested folders, auth, scripts, variables, and warnings", () => {
    const scan = scanPostmanSources([
      { name: "payments.json", content: JSON.stringify(V21_COLLECTION) },
      { name: "legacy.json", content: JSON.stringify(V20_COLLECTION) },
    ]);

    expect(scan.collections.length).toBe(2);

    const v21 = scan.collections[0];
    expect(v21.format).toBe("v2.1");
    expect(v21.collection.name).toBe("Payments API");
    expect(v21.folderCount).toBe(2); // Charges + Refunds
    expect(v21.requestCount).toBe(3);
    expect(v21.variableCount).toBe(2);
    expect(v21.hasScripts).toBe(true);
    expect(v21.collection.variables?.[1].secret).toBe(true);

    // The collection keeps its bearer auth; Root Health and Create Charge inherit it
    expect(v21.collection.auth?.type).toBe("bearer");
    expect(v21.collection.auth?.bearerToken).toBe("{{api_token}}");
    expect(v21.collection.requests[0].draft.auth.type).toBe("inherit");
    expect(v21.collection.folders[0].requests[0].draft.auth.type).toBe("inherit");
    expect(
      resolveEffectiveAuth(v21.collection.folders[0].requests[0].draft.auth, {
        collection: v21.collection,
        ancestorFolders: [v21.collection.folders[0]],
      }).auth.bearerToken,
    ).toBe("{{api_token}}");

    // OAuth 2.0 on Issue Refund is imported, not dropped
    const refundReq = v21.collection.folders[0].folders[0].requests[0];
    expect(refundReq.draft.auth.type).toBe("oauth2");
    expect(refundReq.draft.body.mode).toBe("raw");
    expect(refundReq.draft.body.rawLanguage).toBe("json");
    expect(scan.warnings.some((w) => w.message.includes("Unsupported auth type"))).toBe(false);

    const v20 = scan.collections[1];
    expect(v20.format).toBe("v2.0");
    expect(v20.collection.auth?.type).toBe("basic");
    expect(v20.collection.auth?.basicUsername).toBe("admin");
    expect(v20.collection.requests[0].draft.auth.type).toBe("inherit");
    expect(v20.collection.requests[0].draft.body.mode).toBe("urlencoded");
  });

  test("scans Postman Collection v1 with nested folders, orphan requests, v1 auth/scripts/body", () => {
    const scan = scanPostmanSources([
      { name: "old-v1.json", content: JSON.stringify(V1_COLLECTION) },
    ]);

    expect(scan.collections.length).toBe(1);
    const v1 = scan.collections[0];
    expect(v1.format).toBe("v1");
    expect(v1.folderCount).toBe(2); // Users -> Admin
    expect(v1.requestCount).toBe(4); // Ping + List Users + Delete User + Orphan
    expect(v1.hasScripts).toBe(true);
    expect(v1.variableCount).toBe(1);

    // Root has Ping + Orphan
    expect(v1.collection.requests.map((r) => r.name)).toEqual([
      "Ping",
      "Orphan Endpoint",
    ]);
    expect(v1.collection.requests[0].draft.headers.length).toBe(2);
    expect(v1.collection.requests[0].draft.scripts.preRequest).toContain("v1 pre");
    expect(v1.collection.requests[0].draft.scripts.postResponse).toContain(
      "responseCode.code",
    );

    // Orphan formdata
    expect(v1.collection.requests[1].draft.body.mode).toBe("formdata");
    expect(v1.collection.requests[1].draft.body.formdata[1].type).toBe("file");
    expect(v1.collection.requests[1].draft.body.formdata[1].fileName).toBe("file.pdf");

    // Nested folders Users -> Admin
    const usersFolder = v1.collection.folders[0];
    expect(usersFolder.name).toBe("Users");
    expect(usersFolder.requests[0].draft.auth.type).toBe("bearer");
    expect(usersFolder.requests[0].draft.auth.bearerToken).toBe("v1-tok");
    expect(usersFolder.requests[0].draft.url).toContain("limit=25");

    const adminFolder = usersFolder.folders[0];
    expect(adminFolder.name).toBe("Admin");
    expect(adminFolder.requests[0].draft.method).toBe("DELETE");
    expect(adminFolder.requests[0].draft.auth.type).toBe("none");
    expect(
      scan.warnings.some((w) => w.message.includes("awssigv4")),
    ).toBe(true);
  });

  test("scans standalone environments (value/currentValue/initialValue/secret) and globals", () => {
    const scan = scanPostmanSources([
      { name: "prod.postman_environment.json", content: JSON.stringify(PRODUCTION_ENV) },
      { name: "globals.postman_globals.json", content: JSON.stringify(GLOBALS_DOC) },
    ]);

    expect(scan.environments.length).toBe(1);
    const env = scan.environments[0].environment;
    expect(env.name).toBe("Production");
    expect(env.variables.length).toBe(3);
    expect(env.variables[0].value).toBe("https://prod.api.test");
    expect(env.variables[1].value).toBe("tok_cur_999");
    expect(env.variables[1].secret).toBe(true);
    expect(env.variables[2].value).toBe("from_initial");
    expect(env.variables[2].enabled).toBe(false);

    expect(scan.globals.length).toBe(2);
    expect(scan.globals[0].key).toBe("region");
    expect(scan.globals[1].secret).toBe(true);
  });

  test("scans Postman Data Dump / backup-*.json with collections, environments, globals, and history", () => {
    const dump = {
      version: 1,
      collections: [V1_COLLECTION, V21_COLLECTION],
      environments: [PRODUCTION_ENV],
      globals: GLOBALS_DOC.values,
      history: [
        {
          method: "GET",
          url: "https://api.example.com/v1/items",
          time: 1700000001000,
          status: 200,
          statusText: "OK",
          responseTime: 42,
        },
        {
          method: "POST",
          url: "https://api.example.com/v1/items",
          timestamp: 1700000002000,
          dataMode: "raw",
          rawModeData: '{"x":1}',
        },
      ],
    };

    const scan = scanPostmanSources([
      { name: "backup-2026-12-20.json", content: JSON.stringify(dump) },
    ]);

    expect(scan.collections.length).toBe(2);
    expect(scan.environments.length).toBe(1);
    expect(scan.globals.length).toBe(2);
    expect(scan.history.length).toBe(2);
    expect(scan.history[0].status).toBe(200);
    expect(scan.history[0].elapsedMs).toBe(42);
    expect(scan.history[1].draft.body.raw).toBe('{"x":1}');
  });

  test("unpacks Postman Export Data .zip archives (Stored method 0 & Deflate method 8) and ignores archive.json / __MACOSX", () => {
    const zipBytes = buildTestZip([
      {
        name: "archive.json",
        content: JSON.stringify({
          collection: { "col-1": true },
          environment: { "env-1": true },
        }),
        method: 0,
      },
      {
        name: "__MACOSX/._collection.json",
        content: "junk binary",
        method: 0,
      },
      {
        name: "collection/payments.json",
        content: JSON.stringify(V21_COLLECTION),
        method: 8, // Deflate
      },
      {
        name: "environment/production.json",
        content: JSON.stringify(PRODUCTION_ENV),
        method: 0, // Stored
      },
      {
        name: "globals/workspace.postman_globals.json",
        content: JSON.stringify(GLOBALS_DOC),
        method: 8, // Deflate
      },
    ]);

    const scan = scanPostmanSources([
      { name: "postman-export.zip", content: zipBytes },
    ]);

    expect(scan.collections.length).toBe(1);
    expect(scan.collections[0].collection.name).toBe("Payments API");
    expect(scan.environments.length).toBe(1);
    expect(scan.environments[0].environment.name).toBe("Production");
    expect(scan.globals.length).toBe(2);
    // Only the oauth2 warning from V21_COLLECTION, no spurious archive.json or __MACOSX warnings
    expect(
      scan.warnings.every((w) => !w.sourceName.includes("archive.json")),
    ).toBe(true);
    expect(
      scan.warnings.every((w) => !w.sourceName.includes("__MACOSX")),
    ).toBe(true);
  });

  test("handles malformed inputs and corrupt/unsupported zip entries without failing the batch", () => {
    const unsupportedZip = buildTestZip([
      {
        name: "collection/unsupported.json",
        content: JSON.stringify(V20_COLLECTION),
        method: 99,
      },
    ]);

    const scan = scanPostmanSources([
      { name: "broken.json", content: "{ not valid json" },
      { name: "empty.json", content: "   " },
      { name: "unknown.json", content: JSON.stringify({ foo: "bar" }) },
      { name: "corrupt.zip", content: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2]) },
      { name: "unsupported-method.zip", content: unsupportedZip },
      { name: "good.json", content: JSON.stringify(V20_COLLECTION) },
    ]);

    expect(scan.collections.length).toBe(1);
    expect(scan.collections[0].collection.name).toBe("Legacy v2.0 API");
    expect(scan.warnings.length).toBeGreaterThanOrEqual(5);
    expect(scan.warnings.some((w) => w.sourceName === "broken.json")).toBe(true);
    expect(scan.warnings.some((w) => w.sourceName === "empty.json")).toBe(true);
    expect(scan.warnings.some((w) => w.sourceName === "unknown.json")).toBe(true);
    expect(scan.warnings.some((w) => w.sourceName === "corrupt.zip")).toBe(true);
    expect(
      scan.warnings.some((w) => w.message.includes("Unsupported ZIP compression method")),
    ).toBe(true);
  });
});

describe("detectLocalPostmanBackups & readLocalPostmanBackup", () => {
  function makeMockFs(
    filesByDir: Record<
      string,
      Array<{
        name: string;
        isDir?: boolean;
        size?: number;
        mtimeMs?: number;
        text?: string;
        bytes?: Uint8Array;
      }>
    >,
    dirError?: Error,
  ): LocalDetectFsLike {
    const fileMap = new Map<string, { size: number; mtimeMs: number; text?: string; bytes?: Uint8Array }>();
    for (const [dir, entries] of Object.entries(filesByDir)) {
      for (const e of entries) {
        if (!e.isDir) {
          fileMap.set(`${dir}/${e.name}`, {
            size: e.size ?? 100,
            mtimeMs: e.mtimeMs ?? 1000,
            text: e.text,
            bytes: e.bytes,
          });
        }
      }
    }

    return {
      async readdir(path) {
        if (dirError) throw dirError;
        const list = filesByDir[path];
        if (!list) {
          const err = new Error(`ENOENT: no such directory ${path}`) as Error & { code?: string };
          err.code = "ENOENT";
          throw err;
        }
        return list.map((e) => ({
          name: e.name,
          isDirectory: () => Boolean(e.isDir),
        }));
      },
      async stat(path) {
        const item = fileMap.get(path);
        if (!item) {
          const err = new Error(`ENOENT: ${path}`) as Error & { code?: string };
          err.code = "ENOENT";
          throw err;
        }
        return {
          size: item.size,
          mtimeMs: item.mtimeMs,
          isFile: () => true,
          isDirectory: () => false,
        };
      },
      async readFile(path: string, encoding?: "utf8"): Promise<any> {
        const item = fileMap.get(path);
        if (!item) throw new Error(`ENOENT: ${path}`);
        if (encoding === "utf8") {
          return item.text ?? "";
        }
        return item.bytes ?? new Uint8Array();
      },
    };
  }

  test("detects local backups on macos sorted newest-first and reads json/zip", async () => {
    const dir = "/Users/alice/Library/Application Support/Postman";
    const zipBytes = buildTestZip([
      { name: "collection/a.json", content: JSON.stringify(V20_COLLECTION), method: 0 },
    ]);
    const fsImpl = makeMockFs({
      [dir]: [
        { name: "Partitions", isDir: true },
        { name: ".DS_Store", size: 12, mtimeMs: 9999 },
        { name: "Preferences", size: 50, mtimeMs: 8000 },
        { name: "backup-2026-01-01.json", size: 1024, mtimeMs: 1000, text: '{"version":1}' },
        { name: "backup-2026-06-15.json", size: 2048, mtimeMs: 5000, text: '{"version":1,"collections":[]}' },
        { name: "export.zip", size: zipBytes.length, mtimeMs: 3000, bytes: zipBytes },
      ],
    });

    const deps: LocalDetectDeps = {
      platform: () => "macos",
      homedir: () => "/Users/alice",
      fsImpl,
    };

    const res = await detectLocalPostmanBackups(deps);
    expect(res.status).toBe("found");
    expect(res.platform).toBe("macos");
    expect(res.searchedDirs).toEqual([dir]);
    expect(res.backups.map((b) => b.filename)).toEqual([
      "backup-2026-06-15.json",
      "export.zip",
      "backup-2026-01-01.json",
    ]);
    expect(res.backups[0].sizeBytes).toBe(2048);
    expect(res.backups[0].mtimeMs).toBe(5000);

    const jsonInput = await readLocalPostmanBackup(res.backups[0].path, deps);
    expect(jsonInput.name).toBe("backup-2026-06-15.json");
    expect(typeof jsonInput.content).toBe("string");

    const zipInput = await readLocalPostmanBackup(res.backups[1].path, deps);
    expect(zipInput.name).toBe("export.zip");
    expect(zipInput.content instanceof Uint8Array).toBe(true);
  });

  test("resolves windows and linux Postman paths", async () => {
    const winDir = "C:/Users/bob/AppData/Roaming/Postman";
    const winRes = await detectLocalPostmanBackups({
      platform: () => "windows",
      homedir: () => "C:/Users/bob",
      fsImpl: makeMockFs({
        [winDir]: [{ name: "backup-win.json", size: 512, mtimeMs: 2000 }],
      }),
    });
    expect(winRes.status).toBe("found");
    expect(winRes.searchedDirs).toEqual([winDir]);

    const linuxDir = "/home/carol/.config/Postman";
    const linuxRes = await detectLocalPostmanBackups({
      platform: () => "linux",
      homedir: () => "/home/carol",
      fsImpl: makeMockFs({
        [linuxDir]: [{ name: "backup-linux.json", size: 256, mtimeMs: 3000 }],
      }),
    });
    expect(linuxRes.status).toBe("found");
    expect(linuxRes.searchedDirs).toEqual([linuxDir]);
  });

  test("returns not_found when directory is missing and unavailable on permission error", async () => {
    const notFound = await detectLocalPostmanBackups({
      platform: () => "macos",
      homedir: () => "/Users/nobody",
      fsImpl: makeMockFs({}),
    });
    expect(notFound.status).toBe("not_found");
    expect(notFound.backups).toEqual([]);

    const accessErr = new Error("ERR_ACCESS_DENIED: fs.read not allowed") as Error & {
      code?: string;
    };
    accessErr.code = "ERR_ACCESS_DENIED";
    const unavail = await detectLocalPostmanBackups({
      platform: () => "macos",
      homedir: () => "/Users/restricted",
      fsImpl: makeMockFs({}, accessErr),
    });
    expect(unavail.status).toBe("unavailable");
    expect(unavail.backups).toEqual([]);
  });
});

describe("applyPostmanMigration — conflict strategies, selection, flattening, history", () => {
  function makeExistingState() {
    const existingCol: Collection = {
      id: "col_existing",
      name: "Payments API",
      folders: [],
      requests: [],
      createdAt: 100,
      updatedAt: 100,
    };
    const existingEnv: Environment = {
      id: "env_existing",
      name: "Production",
      variables: [createEnvVariable("oldKey", "oldVal")],
      updatedAt: 100,
    };
    const existingGlobals: EnvVariable[] = [
      createEnvVariable("region", "eu-west-1"),
    ];
    const existingHistory: HistoryEntry[] = [
      {
        id: createId("hist"),
        timestamp: 1700000001000,
        method: "GET",
        url: "https://api.example.com/v1/items",
        resolvedUrl: "https://api.example.com/v1/items",
        status: 200,
        statusText: "OK",
        elapsedMs: 10,
        sizeBytes: 12,
        errorMessage: null,
        draft: createBlankRequestDraft({
          method: "GET",
          url: "https://api.example.com/v1/items",
        }),
      },
    ];
    return {
      collections: [existingCol],
      environments: [existingEnv],
      globals: existingGlobals,
      history: existingHistory,
      activeEnvId: existingEnv.id,
    };
  }

  function makeFullScan() {
    return scanPostmanSources([
      {
        name: "dump.json",
        content: JSON.stringify({
          collections: [V21_COLLECTION, V20_COLLECTION],
          environments: [PRODUCTION_ENV, { name: "Staging", values: [{ key: "k", value: "v" }] }],
          globals: GLOBALS_DOC.values,
          history: [
            {
              method: "GET",
              url: "https://api.example.com/v1/items",
              timestamp: 1700000001000, // duplicate of existing
            },
            {
              method: "POST",
              url: "https://api.example.com/v1/new",
              timestamp: 1700000005000,
            },
          ],
        }),
      },
    ]);
  }

  test("conflictStrategy: skip preserves existing items and imports non-conflicting ones", () => {
    const current = makeExistingState();
    const scan = makeFullScan();
    const selection = createDefaultMigrationSelection(scan);
    const options = {
      ...createDefaultMigrationOptions(),
      conflictStrategy: "skip" as const,
    };

    const res = applyPostmanMigration(current, scan, selection, options);

    expect(res.report.collections).toEqual({
      imported: 1,
      overwritten: 0,
      renamed: 0,
      skipped: 1,
    });
    expect(res.report.environments).toEqual({
      imported: 1,
      overwritten: 0,
      renamed: 0,
      skipped: 1,
    });
    expect(res.report.globals).toEqual({
      imported: 1,
      overwritten: 0,
      skipped: 1,
    });
    expect(res.report.history).toEqual({ imported: 1, skipped: 1 });
    expect(res.report.activatedEnvName).toBe("Staging");
    expect(res.nextActiveEnvId).not.toBe(current.activeEnvId);

    // Existing collection & global untouched
    expect(res.nextCollections[0].requests.length).toBe(0);
    expect(res.nextGlobals.find((g) => g.key === "region")?.value).toBe("eu-west-1");
    // Input state not mutated
    expect(current.collections.length).toBe(1);
    expect(current.environments.length).toBe(1);
  });

  test("conflictStrategy: overwrite replaces matching items while keeping IDs", () => {
    const current = makeExistingState();
    const scan = makeFullScan();
    const selection = createDefaultMigrationSelection(scan);
    const options = {
      ...createDefaultMigrationOptions(),
      conflictStrategy: "overwrite" as const,
      activateFirstImportedEnv: true,
    };

    const res = applyPostmanMigration(current, scan, selection, options);

    expect(res.report.collections.overwritten).toBe(1);
    expect(res.report.collections.imported).toBe(1);
    expect(res.nextCollections[0].id).toBe("col_existing");
    expect(res.nextCollections[0].folders.length).toBe(1);

    expect(res.report.environments.overwritten).toBe(1);
    expect(res.nextEnvironments[0].id).toBe("env_existing");
    expect(res.nextEnvironments[0].variables.length).toBe(3);
    expect(res.nextActiveEnvId).toBe("env_existing");
    expect(res.report.activatedEnvName).toBe("Production");

    expect(res.report.globals.overwritten).toBe(1);
    expect(res.nextGlobals.find((g) => g.key === "region")?.value).toBe("us-east-1");
  });

  test("conflictStrategy: keep-both renames duplicates with clean unique suffix", () => {
    const current = makeExistingState();
    const scan = makeFullScan();
    const selection = createDefaultMigrationSelection(scan);
    const options = {
      ...createDefaultMigrationOptions(),
      conflictStrategy: "keep-both" as const,
      activateFirstImportedEnv: false,
    };

    const res = applyPostmanMigration(current, scan, selection, options);

    expect(res.report.collections.renamed).toBe(1);
    expect(res.nextCollections.map((c) => c.name)).toEqual([
      "Payments API",
      "Payments API (Imported)",
      "Legacy v2.0 API",
    ]);
    expect(res.report.environments.renamed).toBe(1);
    expect(res.nextEnvironments.map((e) => e.name)).toEqual([
      "Production",
      "Production (Imported)",
      "Staging",
    ]);
    // activateFirstImportedEnv is false -> keeps original activeEnvId
    expect(res.nextActiveEnvId).toBe("env_existing");
    expect(res.report.activatedEnvName).toBeNull();

    // Globals keep-both creates region_imported
    expect(res.nextGlobals.map((g) => g.key)).toEqual([
      "region",
      "region_imported",
      "globalSecret",
    ]);
  });

  test("preserveFolderHierarchy: false flattens nested folders into collection root", () => {
    const scan = scanPostmanSources([
      { name: "payments.json", content: JSON.stringify(V21_COLLECTION) },
    ]);
    const selection = createDefaultMigrationSelection(scan);
    const res = applyPostmanMigration(
      { collections: [], environments: [], globals: [], history: [], activeEnvId: null },
      scan,
      selection,
      {
        conflictStrategy: "keep-both",
        preserveFolderHierarchy: false,
        activateFirstImportedEnv: false,
      },
    );

    expect(res.nextCollections.length).toBe(1);
    expect(res.nextCollections[0].folders.length).toBe(0);
    expect(res.nextCollections[0].requests.length).toBe(3);
    expect(res.report.totalFoldersImported).toBe(0);
    expect(res.report.totalRequestsImported).toBe(3);
  });

  test("partial selection imports only selected items and caps history at MAX_HISTORY_ENTRIES", () => {
    const manyHistory = Array.from({ length: MAX_HISTORY_ENTRIES + 25 }, (_, i) => ({
      method: "GET",
      url: `https://example.test/req/${i}`,
      timestamp: 1700000000000 + i * 1000,
    }));
    const scan = scanPostmanSources([
      {
        name: "big-dump.json",
        content: JSON.stringify({
          collections: [V21_COLLECTION, V20_COLLECTION],
          environments: [PRODUCTION_ENV],
          globals: GLOBALS_DOC.values,
          history: manyHistory,
        }),
      },
    ]);

    const res = applyPostmanMigration(
      { collections: [], environments: [], globals: [], history: [], activeEnvId: null },
      scan,
      {
        collectionScanIds: [scan.collections[1].scanId], // only v2.0
        environmentScanIds: [], // none
        includeGlobals: false,
        includeHistory: true,
      },
      createDefaultMigrationOptions(),
    );

    expect(res.nextCollections.length).toBe(1);
    expect(res.nextCollections[0].name).toBe("Legacy v2.0 API");
    expect(res.nextEnvironments.length).toBe(0);
    expect(res.nextGlobals.length).toBe(0);
    expect(res.nextHistory.length).toBe(MAX_HISTORY_ENTRIES);
    // Newest entry first
    expect(res.nextHistory[0].url).toBe(
      `https://example.test/req/${MAX_HISTORY_ENTRIES + 24}`,
    );
  });
});
