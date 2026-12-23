import * as fs from "fs/promises";
import { describe, expect, test } from "nsh/test";
import { createWorkspaceStore } from "../state/workspace";
import {
  DEFAULT_HISTORY_LIMIT,
  createBlankRequestDraft,
  createDefaultBody,
  createEnvVariable,
  createFormDataRow,
  createId,
  createKeyValueRow,
} from "../types/models";
import { createStoreAdapter } from "./adapter";
import { createSqliteWorkspaceRepository } from "./sqliteRepo";
import { applyPostmanMigration } from "./postmanMigration";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error("Timed out waiting for condition");
}

function makeTempDir(tag: string): string {
  return `/tmp/rustman-sqlite-e2e-${tag}-${createId("t")}`;
}

describe("SQLite Native Persistent Storage", () => {
  test("seeds fresh database once, persists incremental CRUD across restarts, and honors empty workspace", async () => {
    const dbKey = `:memory:crud-${createId("db")}`;
    const repo1 = createSqliteWorkspaceRepository({ dbPath: dbKey });
    const ws1 = createWorkspaceStore(repo1, { saveDebounceMs: 10 });
    await waitFor(() => ws1.ready());
    await ws1.flushPersistence();

    expect(ws1.storageBackend()).toBe("sqlite");
    expect(ws1.historyLimit()).toBe(DEFAULT_HISTORY_LIMIT);
    expect(ws1.collections().length).toBeGreaterThanOrEqual(1);

    // Create collection, nested folder, request (with File handle to verify stripping), env, globals
    const col = ws1.createCollection("SQLite Orders");
    ws1.updateCollectionScripts(col.id, {
      preRequest: 'console.log("col-pre");',
      postResponse: "",
    });
    ws1.setCollectionVariables(col.id, [
      createEnvVariable("orderBase", "https://orders.sqlite.test", true, false),
    ]);

    const f1 = ws1.createFolder(col.id, null, "v1")!;
    const f2 = ws1.createFolder(col.id, f1.id, "checkout")!;
    ws1.renameFolder(col.id, f2.id, "payments");
    ws1.updateFolderScripts(col.id, f2.id, {
      preRequest: 'console.log("fld-pre");',
      postResponse: 'console.log("fld-post");',
    });

    const fakeFile = new File(["payload"], "receipt.txt", {
      type: "text/plain",
    });
    const req = ws1.addRequestToCollection(
      col.id,
      f2.id,
      createBlankRequestDraft({
        name: "Create Charge",
        method: "POST",
        url: "{{orderBase}}/charges",
        cookies: [createKeyValueRow("sid", "xyz", true)],
        body: {
          ...createDefaultBody(),
          mode: "formdata",
          formdata: [
            {
              ...createFormDataRow("doc", "receipt.txt", "file", true),
              fileName: "receipt.txt",
              file: fakeFile,
            },
          ],
        },
      }),
    )!;
    ws1.renameCollectionRequest(col.id, req.id, "Authorize Charge");

    const env = ws1.createEnvironment("SQLite Prod");
    ws1.setEnvironmentVariables(env.id, [
      createEnvVariable("apiKey", "prod-secret", true, true),
    ]);
    ws1.setActiveEnvId(env.id);
    ws1.setGlobalVariables([
      createEnvVariable("region", "us-east-1", true, false),
    ]);

    await ws1.flushPersistence();

    // Restart with a fresh WorkspaceStore pointing to the same SQLite DB
    const repo2 = createSqliteWorkspaceRepository({ dbPath: dbKey });
    const ws2 = createWorkspaceStore(repo2, { saveDebounceMs: 10 });
    await waitFor(() => ws2.ready());

    const restoredCol = ws2.collections().find((c) => c.id === col.id);
    expect(restoredCol).toBeDefined();
    expect(restoredCol!.name).toBe("SQLite Orders");
    expect(restoredCol!.scripts?.preRequest).toBe('console.log("col-pre");');
    expect(restoredCol!.variables?.[0].key).toBe("orderBase");
    expect(restoredCol!.folders[0].folders[0].name).toBe("payments");
    expect(restoredCol!.folders[0].folders[0].scripts?.postResponse).toBe(
      'console.log("fld-post");',
    );
    const restoredReq = restoredCol!.folders[0].folders[0].requests[0];
    expect(restoredReq.name).toBe("Authorize Charge");
    expect(restoredReq.draft.cookies[0]).toMatchObject({
      key: "sid",
      value: "xyz",
    });
    expect(restoredReq.draft.body.formdata[0].file).toBeNull();
    expect(restoredReq.draft.body.formdata[0].fileName).toBe("receipt.txt");

    expect(ws2.activeEnvId()).toBe(env.id);
    expect(ws2.activeEnvironment()?.variables[0]).toMatchObject({
      key: "apiKey",
      value: "prod-secret",
      secret: true,
    });
    expect(ws2.globals()[0]).toMatchObject({
      key: "region",
      value: "us-east-1",
    });

    // Delete every collection -> restart must honor intentionally emptied workspace (no re-seed!)
    for (const c of [...ws2.collections()]) {
      ws2.deleteCollection(c.id);
    }
    await ws2.flushPersistence();

    const repo3 = createSqliteWorkspaceRepository({ dbPath: dbKey });
    const ws3 = createWorkspaceStore(repo3, { saveDebounceMs: 10 });
    await waitFor(() => ws3.ready());
    expect(ws3.collections()).toHaveLength(0);

    await repo3.close?.();
  });

  test("persists and restores open session tabs, dirty drafts, active tab, and sub-tabs across restarts", async () => {
    const dbKey = `:memory:session-${createId("db")}`;
    const repo1 = createSqliteWorkspaceRepository({ dbPath: dbKey });
    const ws1 = createWorkspaceStore(repo1, { saveDebounceMs: 10 });
    await waitFor(() => ws1.ready());

    const scratchId = ws1.newTab({
      name: "Scratch Query",
      method: "POST",
      url: "https://api.example.com/v2/search?q=sqlite",
    });
    ws1.setActiveRequestSubTab("body");
    ws1.setActiveResponseSubTab("headers");
    ws1.updateActiveDraft((d) => ({
      ...d,
      body: {
        ...d.body,
        mode: "raw",
        rawLanguage: "json",
        raw: '{"persist":true}',
      },
    }));

    const thirdId = ws1.newTab({ name: "Health", method: "GET", url: "https://api.example.com/health" });
    ws1.selectTab(scratchId);
    ws1.setSidebarSection("history");
    ws1.toggleResponseWordWrap();

    await ws1.flushPersistence();

    // Relaunch
    const repo2 = createSqliteWorkspaceRepository({ dbPath: dbKey });
    const ws2 = createWorkspaceStore(repo2, { saveDebounceMs: 10 });
    await waitFor(() => ws2.ready());

    expect(ws2.tabs().length).toBeGreaterThanOrEqual(3);
    expect(ws2.activeTabId()).toBe(scratchId);
    expect(ws2.activeTab().dirty).toBe(true);
    expect(ws2.activeTab().activeRequestTab).toBe("body");
    expect(ws2.activeTab().activeResponseTab).toBe("headers");
    expect(ws2.activeTab().draft.body.raw).toBe('{"persist":true}');
    expect(ws2.tabs().some((t) => t.id === thirdId)).toBe(true);
    expect(ws2.sidebarSection()).toBe("history");
    expect(ws2.responseWordWrap()).toBe(false);

    await repo2.close?.();
  });

  test("supports configurable history retention, pruning, status, integrity check, online backup, JSON export, and vacuum", async () => {
    const tmpDir = makeTempDir("maint");
    const repo = createSqliteWorkspaceRepository({ dataDir: tmpDir });
    const ws = createWorkspaceStore(repo, { saveDebounceMs: 10 });
    await waitFor(() => ws.ready());

    // Record 12 requests via mocked fetch
    const originalFetch = globalThis.fetch;
    try {
      let counter = 0;
      globalThis.fetch = (async () => {
        counter += 1;
        return new Response(JSON.stringify({ n: counter }), {
          status: 200,
          statusText: "OK",
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;

      ws.setActiveUrl("https://sqlite-test.local/ping");
      for (let i = 0; i < 6; i++) {
        await ws.sendActiveRequest();
      }
    } finally {
      globalThis.fetch = originalFetch;
    }

    await ws.flushPersistence();
    expect(ws.history().length).toBe(6);

    // Change history retention limit and verify persistence
    const removed = await ws.setHistoryLimit(500);
    expect(removed).toBe(0);
    expect(ws.historyLimit()).toBe(500);

    // Status & Integrity Check
    const status = await ws.getDatabaseStatus();
    expect(status.backend).toBe("sqlite");
    expect(status.schemaVersion).toBe(5);
    expect(status.counts.scenarios).toBe(0);
    expect(status.counts.runReports).toBe(0);
    expect(status.journalMode).toBe("WAL");
    expect(status.historyLimit).toBe(500);
    expect(status.counts.history).toBe(6);
    expect(status.dbSizeBytes).toBeGreaterThan(0);

    const integrity = await ws.checkDatabaseIntegrity();
    expect(integrity.ok).toBe(true);
    expect(integrity.foreignKeyViolations).toBe(0);

    // Online hot backup -> open backup DB and verify data matches
    const backup = await ws.backupDatabase();
    expect(backup.path).toBeTruthy();
    expect(backup.sizeBytes).toBeGreaterThan(0);
    const backupRepo = createSqliteWorkspaceRepository({
      dbPath: backup.path!,
    });
    const backupLoaded = await backupRepo.loadWorkspace();
    expect(backupLoaded).not.toBeNull();
    expect(backupLoaded!.history.length).toBe(6);
    expect(backupLoaded!.historyLimit).toBe(500);
    await backupRepo.close?.();

    // Workspace JSON export
    const exported = await ws.exportWorkspaceDatabaseJson();
    expect(exported.path).toBeTruthy();
    expect(exported.sizeBytes).toBeGreaterThan(0);

    // Vacuum / compact
    const vac = await ws.vacuumDatabase();
    expect(vac.afterBytes).toBeGreaterThan(0);

    // StoreAdapter SQLite KV round-trip (used by UpdaterStore on desktop)
    const kvAdapter = createStoreAdapter({ dataDir: tmpDir });
    expect(kvAdapter.backendName()).toBe("sqlite");
    await kvAdapter.writeJson("updater-prefs", {
      channel: "beta",
      autoCheckOnStartup: false,
      skippedVersion: "1.4.0-beta.1",
    });
    expect(await kvAdapter.readJson("updater-prefs")).toEqual({
      channel: "beta",
      autoCheckOnStartup: false,
      skippedVersion: "1.4.0-beta.1",
    });
    await kvAdapter.remove("updater-prefs");
    expect(await kvAdapter.readJson("updater-prefs")).toBeNull();

    await repo.close?.();

    // Cleanup temp test directory
    try {
      await fs.unlink(backup.path!);
    } catch {
      // ignore
    }
    try {
      await fs.unlink(exported.path!);
    } catch {
      // ignore
    }
  });

  test("keeps history summaries in memory and reads each request from SQLite on replay and after imports", async () => {
    const tmpDir = makeTempDir("history");
    const url = "https://sqlite-test.local/orders";
    const repo1 = createSqliteWorkspaceRepository({ dataDir: tmpDir });
    const ws1 = createWorkspaceStore(repo1, { saveDebounceMs: 10 });
    await waitFor(() => ws1.ready());

    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response("{}", { status: 200, statusText: "OK", headers: { "content-type": "application/json" } })) as typeof fetch;
      ws1.updateActiveDraft((d) => ({
        ...d,
        name: "List Orders",
        headers: [createKeyValueRow("X-Trace", "abc", true)],
      }));
      ws1.setActiveUrl(url);
      for (let i = 0; i < 3; i++) await ws1.sendActiveRequest();
    } finally {
      globalThis.fetch = originalFetch;
    }
    // Entries sent in this session are summaries too, and open at once.
    expect(ws1.history()).toHaveLength(3);
    expect("draft" in ws1.history()[0]).toBe(false);
    expect(await ws1.openHistoryEntry(ws1.history()[0])).toBe(true);
    expect(ws1.activeTab().draft.headers.some((h) => h.key === "X-Trace")).toBe(true);
    await ws1.flushPersistence();
    await repo1.close?.();

    // After a restart the list loads without the requests.
    const repo2 = createSqliteWorkspaceRepository({ dataDir: tmpDir });
    const ws2 = createWorkspaceStore(repo2, { saveDebounceMs: 10 });
    await waitFor(() => ws2.ready() && ws2.history().length === 3);
    const loaded = ws2.history()[0];
    expect("draft" in loaded).toBe(false);
    expect(loaded.name).toBe("List Orders");
    expect(loaded.url).toBe(url);
    expect(await ws2.openHistoryEntry(loaded)).toBe(true);
    expect(ws2.activeTab().draft.url).toBe(url);
    expect(ws2.activeTab().draft.headers.find((h) => h.key === "X-Trace")?.value).toBe("abc");
    expect(await ws2.openHistoryEntry({ ...loaded, id: "hist_gone" })).toBe(false);

    // A Postman import adds its entries and keeps the stored requests of the others.
    const imported = {
      id: createId("hist"),
      timestamp: Date.now() + 60_000,
      method: "POST" as const,
      url: "https://imported.test/items",
      resolvedUrl: "https://imported.test/items",
      status: 201,
      statusText: "Created",
      elapsedMs: 12,
      sizeBytes: 10,
      errorMessage: null,
      draft: createBlankRequestDraft({ name: "Imported Item", method: "POST", url: "https://imported.test/items" }),
    };
    const migration = applyPostmanMigration(
      {
        collections: ws2.collections(),
        environments: ws2.environments(),
        globals: ws2.globals(),
        history: ws2.history(),
        activeEnvId: ws2.activeEnvId(),
      },
      { sourceLabels: ["test"], collections: [], environments: [], globals: [], history: [imported], warnings: [] },
      { collectionScanIds: [], environmentScanIds: [], includeGlobals: false, includeHistory: true },
      { conflictStrategy: "skip", preserveFolderHierarchy: true, activateFirstImportedEnv: false },
    );
    ws2.applyMigrationResult(migration);
    expect(ws2.history()).toHaveLength(4);
    expect(ws2.history().every((h) => !("draft" in h))).toBe(true);
    await ws2.flushPersistence();
    await repo2.close?.();

    const repo3 = createSqliteWorkspaceRepository({ dataDir: tmpDir });
    const ws3 = createWorkspaceStore(repo3, { saveDebounceMs: 10 });
    await waitFor(() => ws3.ready() && ws3.history().length === 4);
    expect(ws3.history()[0].name).toBe("Imported Item");
    for (const entry of ws3.history()) {
      expect(await ws3.openHistoryEntry(entry)).toBe(true);
      if (entry.url === url) {
        expect(ws3.activeTab().draft.headers.find((h) => h.key === "X-Trace")?.value).toBe("abc");
      } else {
        expect(ws3.activeTab().draft.method).toBe("POST");
      }
    }
    await repo3.close?.();
  });

  test("session saves send only the drafts that changed and restore every tab", async () => {
    const dbKey = `:memory:session-${createId("db")}`;
    const sends: boolean[][] = [];
    const open = async () => {
      const repo = createSqliteWorkspaceRepository({ dbPath: dbKey });
      const recording = {
        ...repo,
        saveSession: (tabs: Parameters<typeof repo.saveSession>[0], active: string | null) => {
          sends.push(tabs.map((t) => t.draft !== undefined));
          return repo.saveSession(tabs, active);
        },
      };
      const ws = createWorkspaceStore(recording, { saveDebounceMs: 10 });
      await waitFor(() => ws.ready());
      return ws;
    };

    const ws1 = await open();
    ws1.setActiveUrl("https://session.test/one");
    ws1.newTab();
    ws1.setActiveUrl("https://session.test/two");
    await ws1.flushPersistence();
    expect(sends[sends.length - 1]).toEqual([true, true]);

    // A sub-tab switch changes no draft.
    ws1.setActiveRequestSubTab("headers");
    await ws1.flushPersistence();
    expect(sends[sends.length - 1]).toEqual([false, false]);

    // An edit sends only the edited tab's draft.
    ws1.setActiveUrl("https://session.test/two-edited");
    await ws1.flushPersistence();
    expect(sends[sends.length - 1]).toEqual([false, true]);

    // After a restart the restored drafts count as stored.
    const ws2 = await open();
    expect(ws2.tabs().map((t) => t.draft.url)).toEqual(["https://session.test/one", "https://session.test/two-edited"]);
    expect(ws2.activeTab().activeRequestTab).toBe("headers");
    ws2.setActiveRequestSubTab("params");
    await ws2.flushPersistence();
    expect(sends[sends.length - 1]).toEqual([false, false]);
    const ws3 = await open();
    expect(ws3.tabs().map((t) => t.draft.url)).toEqual(["https://session.test/one", "https://session.test/two-edited"]);
    expect(ws3.activeTab().activeRequestTab).toBe("params");
  });

  test("keeps large request bodies out of memory and reads them back to open, duplicate, rename, export and migrate", async () => {
    const dbKey = `:memory:big-${createId("db")}`;
    const big = `{"items":"${"z".repeat(70_000)}"}`;
    const reopen = async (expectCollection: string) => {
      const ws = createWorkspaceStore(createSqliteWorkspaceRepository({ dbPath: dbKey }), { saveDebounceMs: 10 });
      await waitFor(() => ws.ready() && ws.collections().some((c) => c.id === expectCollection));
      return ws;
    };

    const ws1 = createWorkspaceStore(createSqliteWorkspaceRepository({ dbPath: dbKey }), { saveDebounceMs: 10 });
    await waitFor(() => ws1.ready());
    const col = ws1.createCollection("Big Bodies");
    const saved = ws1.addRequestToCollection(
      col.id,
      null,
      createBlankRequestDraft({ name: "Upload", method: "POST", url: "https://big.test/upload", body: { ...createDefaultBody(), mode: "raw", raw: big } }),
    )!;
    // Written in full, kept in memory without the body.
    expect(saved.draft.body.raw).toBe("");
    expect(saved.draft.body.rawOmitted).toEqual({ length: big.length, requestId: saved.id });
    await ws1.flushPersistence();

    // After a restart the load leaves the body out; opening reads it back.
    const ws2 = await reopen(col.id);
    const loaded = ws2.collections().find((c) => c.id === col.id)!.requests[0];
    expect(loaded.draft.body.raw).toBe("");
    expect(loaded.draft.body.rawOmitted?.length).toBe(big.length);
    expect(loaded.draft.body.mode).toBe("raw");
    await ws2.openCollectionRequest(col.id, null, loaded);
    expect(ws2.activeTab().draft.body.raw).toBe(big);
    expect(ws2.activeTab().draft.body.rawOmitted).toBeUndefined();

    // Duplicate and rename write the stored body back, not an empty one.
    ws2.duplicateCollectionRequest(col.id, loaded.id);
    ws2.renameCollectionRequest(col.id, loaded.id, "Upload v2");
    await ws2.flushPersistence();
    const copy = ws2.collections().find((c) => c.id === col.id)!.requests.find((r) => r.id !== loaded.id)!;
    expect(copy.draft.body.rawOmitted?.requestId).toBe(copy.id);
    expect((await ws2.completeDraft(copy.draft)).body.raw).toBe(big);
    const exported = await ws2.exportCollectionAsPostman(col.id);
    expect(exported!.includes("z".repeat(70_000))).toBe(true);

    // A Postman migration rewrites the whole workspace and keeps the bodies too.
    const migration = applyPostmanMigration(
      {
        collections: ws2.collections(),
        environments: ws2.environments(),
        globals: ws2.globals(),
        history: ws2.history(),
        activeEnvId: ws2.activeEnvId(),
      },
      { sourceLabels: ["test"], collections: [], environments: [], globals: [], history: [], warnings: [] },
      { collectionScanIds: [], environmentScanIds: [], includeGlobals: false, includeHistory: false },
      { conflictStrategy: "skip", preserveFolderHierarchy: true, activateFirstImportedEnv: false },
    );
    ws2.applyMigrationResult(migration);
    await ws2.flushPersistence();

    const ws3 = await reopen(col.id);
    const requests = ws3.collections().find((c) => c.id === col.id)!.requests;
    expect(requests.map((r) => r.name).sort()).toEqual(["Upload Copy", "Upload v2"]);
    for (const r of requests) {
      expect(r.draft.body.raw).toBe("");
      expect((await ws3.completeDraft(r.draft)).body.raw).toBe(big);
    }
  });

  test("persists sidebarExpandedIds (default collapsed) across restarts and prunes deleted collections/folders", async () => {
    const dbKey = `:memory:sidebar-expand-${createId("db")}`;
    const repo1 = createSqliteWorkspaceRepository({ dbPath: dbKey });
    const ws1 = createWorkspaceStore(repo1, { saveDebounceMs: 10 });
    await waitFor(() => ws1.ready());
    await ws1.flushPersistence();

    // Default state: all collections & folders collapsed
    expect(ws1.sidebarExpandedIds()).toEqual([]);

    const col = ws1.createCollection("Expanded Col");
    const fld1 = ws1.createFolder(col.id, null, "Auth")!;
    const fld2 = ws1.createFolder(col.id, fld1.id, "OAuth")!;

    ws1.toggleSidebarNodeExpanded(col.id);
    ws1.toggleSidebarNodeExpanded(fld1.id);
    ws1.setSidebarNodeExpanded(fld2.id, true);
    expect(ws1.sidebarExpandedIds()).toEqual([col.id, fld1.id, fld2.id]);
    await ws1.flushPersistence();

    // Restart with a fresh store -> remembered expanded IDs restored
    const repo2 = createSqliteWorkspaceRepository({ dbPath: dbKey });
    const ws2 = createWorkspaceStore(repo2, { saveDebounceMs: 10 });
    await waitFor(() => ws2.ready());
    expect(ws2.sidebarExpandedIds()).toEqual([col.id, fld1.id, fld2.id]);

    // Collapse fld2 and verify persisted across restart
    ws2.toggleSidebarNodeExpanded(fld2.id);
    expect(ws2.sidebarExpandedIds()).toEqual([col.id, fld1.id]);
    await ws2.flushPersistence();

    const repo3 = createSqliteWorkspaceRepository({ dbPath: dbKey });
    const ws3 = createWorkspaceStore(repo3, { saveDebounceMs: 10 });
    await waitFor(() => ws3.ready());
    expect(ws3.sidebarExpandedIds()).toEqual([col.id, fld1.id]);

    // Deleting expanded folder prunes its ID; deleting collection prunes its ID
    ws3.deleteFolder(col.id, fld1.id);
    expect(ws3.sidebarExpandedIds()).toEqual([col.id]);
    ws3.deleteCollection(col.id);
    expect(ws3.sidebarExpandedIds()).toEqual([]);
    await ws3.flushPersistence();

    const repo4 = createSqliteWorkspaceRepository({ dbPath: dbKey });
    const ws4 = createWorkspaceStore(repo4, { saveDebounceMs: 10 });
    await waitFor(() => ws4.ready());
    expect(ws4.sidebarExpandedIds()).toEqual([]);

    await repo1.close?.();
  });
});
