/**
 * Turns a load test's source (a scenario, or a collection's / folder's HTTP
 * requests) into the plan the Rust engine runs.
 *
 * Variables known now (globals, the collection's, the environment's, case
 * variables) are filled in; names an extractor or the data file sets stay
 * `{{templates}}` the engine fills per request, as do `{{$vu}}`,
 * `{{$iteration}}`, `{{$timestamp}}`, `{{$randomInt}}`, `{{$guid}}` and
 * `{{$loop.index}}`. Static auth becomes headers; OAuth 2.0 and JWT become
 * a variable the app refreshes while the test runs; Digest, SigV4, Hawk and
 * OAuth 1.0a are signed by the engine per request.
 *
 * Scripts, conditions, parallel blocks and forEach/while loops have no
 * meaning at load-test speed: they are left out and listed in `notes`.
 */

import { applyAuth, applySimpleAuth, dynamicAuthSpec, resolveEffectiveAuth } from "../engine/auth";
import type { AuthRuntime } from "../engine/auth";
import { flattenRunOrder, findRequestLocationInCollection, resolveRequestScopeChain } from "../engine/collectionTree";
import { serializeRequestBody } from "../engine/transport";
import { appendQueryParamToUrl, applyPathVariables } from "../engine/url";
import { buildLayeredVariableMap, interpolateString } from "../engine/variables";
import { parseDataFile } from "../testing/dataFile";
import type { DataFile, Scenario, ScenarioStep } from "../testing/types";
import type { AuthConfig, Collection, EnvVariable, Environment, KeyValueRow, RequestDraft } from "../types/models";
import { isWebSocketDraft } from "../types/models";
import type { LoadTestConfig } from "./types";

export interface CompileContext {
  collections: Collection[];
  /** A saved request's draft with the raw body the workspace load left out. */
  completeDraft?: (draft: RequestDraft) => Promise<RequestDraft>;
  environments: Environment[];
  globals: EnvVariable[];
  scenario: (id: string) => Scenario | null;
  dataFile?: (id: string) => Promise<DataFile | null>;
  authRuntime?: AuthRuntime;
}

/** An auth value the app refreshes while the test runs (OAuth 2.0 tokens, JWTs). */
export interface TokenRefresher {
  variable: string;
  refresh: () => Promise<string>;
}

export interface CompiledLoadTest {
  plan: Record<string, unknown>;
  notes: string[];
  /** Hosts the test sends to (`{{templated}}` when only known at run time). */
  hosts: string[];
  requestSteps: { id: string; name: string; method: string; url: string }[];
  refreshers: TokenRefresher[];
}

export class LoadCompileError extends Error {}

function findFolder(folders: Collection["folders"], id: string): Collection["folders"][number] | null {
  for (const f of folders) {
    if (f.id === id) return f;
    const nested = findFolder(f.folders, id);
    if (nested) return nested;
  }
  return null;
}

const ENGINE_VARIABLES = new Set(["$vu", "$iteration", "$timestamp", "$randomInt", "$guid", "$randomUUID", "$loop.index"]);
const VAR_PATTERN = /\{\{\s*([a-zA-Z0-9_.$-]+)\s*\}\}/g;

const CONTENT_TYPES: Record<string, string> = {
  json: "application/json",
  xml: "application/xml",
  html: "text/html",
  text: "text/plain",
};

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

/** Every string inside `value`, mapped (auth configs). */
function mapStrings<T>(value: T, fn: (s: string) => string): T {
  if (typeof value === "string") return fn(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = mapStrings(v, fn);
    return out as T;
  }
  return value;
}

function hostOf(url: string): string {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(url.trim());
  if (!m) return url.trim() || "(no URL)";
  return m[1].includes("{{") ? "(set per request)" : m[1].replace(/^[^@]*@/, "");
}

export function isPrivateHost(host: string): boolean {
  const h = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h === "::1") return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

interface RequestSource {
  stepId: string;
  name: string;
  draft: RequestDraft;
  link: { collectionId: string | null; folderId: string | null; requestId: string | null };
  caseVariables?: KeyValueRow[];
  assertions?: RequestDraft["assertions"];
  extractors?: RequestDraft["extractors"];
}

export async function compileLoadTest(test: LoadTestConfig, ctx: CompileContext): Promise<CompiledLoadTest> {
  const notes: string[] = [];
  const noted = new Set<string>();
  const note = (text: string) => {
    if (!noted.has(text)) {
      noted.add(text);
      notes.push(text);
    }
  };
  if (!test.source) throw new LoadCompileError("Choose what the load test sends.");
  const environment = test.environmentId ? ctx.environments.find((e) => e.id === test.environmentId) ?? null : null;
  if (test.environmentId && !environment) throw new LoadCompileError("The load test's environment was deleted.");

  // 1. The request tree.
  type Node =
    | { kind: "request"; source: RequestSource }
    | { kind: "delay"; id: string; ms: string }
    | { kind: "group"; id: string; children: Node[] }
    | { kind: "loop"; id: string; count: string; children: Node[] };
  const fromScenario = (steps: ScenarioStep[], trail: string[]): Node[] => {
    const out: Node[] = [];
    for (const step of steps) {
      if (!step.enabled) continue;
      switch (step.kind) {
        case "request": {
          const col = step.ref ? ctx.collections.find((c) => c.id === step.ref!.collectionId) : undefined;
          const loc = col && step.ref ? findRequestLocationInCollection(col, step.ref.requestId) : null;
          const draft = step.mode === "copy" ? step.draft : loc?.item.draft;
          if (!draft) {
            note(`"${step.name ?? step.id}" refers to a request that was deleted; it is left out.`);
            break;
          }
          out.push({
            kind: "request",
            source: {
              stepId: step.id,
              name: step.name || (step.mode === "copy" ? draft.name : loc?.item.name) || "Request",
              draft,
              link: { collectionId: col?.id ?? null, folderId: loc?.folderId ?? null, requestId: loc?.item.id ?? null },
              caseVariables: step.caseVariables,
              assertions: step.assertions,
              extractors: step.extractors,
            },
          });
          break;
        }
        case "group":
          out.push({ kind: "group", id: step.id, children: fromScenario(step.children, trail) });
          break;
        case "delay":
          out.push({ kind: "delay", id: step.id, ms: step.ms });
          break;
        case "loop":
          if (step.mode === "count") {
            out.push({ kind: "loop", id: step.id, count: step.count ?? "1", children: fromScenario(step.body, trail) });
          } else {
            note(`"${step.name ?? "Loop"}": only count loops run in load tests; its steps run once.`);
            out.push({ kind: "group", id: step.id, children: fromScenario(step.body, trail) });
          }
          break;
        case "subScenario": {
          const sub = ctx.scenario(step.scenarioId);
          if (!sub) note("A sub-scenario that was deleted is left out.");
          else if (trail.includes(sub.id)) note(`Sub-scenario "${sub.name}" runs in a circle; it is left out.`);
          else out.push({ kind: "group", id: step.id, children: fromScenario(sub.steps, [...trail, sub.id]) });
          break;
        }
        case "if":
          note("If / else blocks do not run in load tests: both branches are left out.");
          break;
        case "parallel":
          note("Parallel blocks do not run in load tests: their branches are left out.");
          break;
        case "script":
          note("Script blocks do not run in load tests.");
          break;
        case "setVariable":
          note("Set Variables blocks do not run in load tests: use the environment or the data file.");
          break;
      }
    }
    return out;
  };

  let tree: Node[];
  if (test.source.kind === "scenario") {
    const scenario = ctx.scenario(test.source.scenarioId);
    if (!scenario) throw new LoadCompileError("The load test's scenario was deleted.");
    tree = fromScenario(scenario.steps, [scenario.id]);
  } else {
    const source = test.source;
    const col = ctx.collections.find((c) => c.id === source.collectionId);
    if (!col) throw new LoadCompileError("The load test's collection was deleted.");
    const countSockets = (folders: Collection["folders"], requests: Collection["requests"]): number =>
      requests.filter((r) => isWebSocketDraft(r.draft)).length +
      folders.reduce((n, f) => n + countSockets(f.folders, f.requests), 0);
    const folder = source.folderId ? findFolder(col.folders, source.folderId) : null;
    const sockets = folder ? countSockets(folder.folders, folder.requests) : countSockets(col.folders, col.requests);
    if (sockets > 0) note(`${sockets} WebSocket request${sockets === 1 ? " is" : "s are"} left out: load tests send HTTP requests only.`);
    tree = flattenRunOrder(col, source.folderId).map((e) => ({
      kind: "request" as const,
      source: {
        stepId: e.item.id,
        name: e.item.name,
        draft: e.item.draft,
        link: { collectionId: col.id, folderId: e.folderId, requestId: e.item.id },
      },
    }));
  }

  // Bodies the workspace load left out are read now: the plan sends them.
  const completing: Promise<void>[] = [];
  const fill = (nodes: Node[]) => {
    for (const n of nodes) {
      if (n.kind === "request") {
        if (n.source.draft.body.rawOmitted) {
          const source = n.source;
          completing.push(
            (ctx.completeDraft ?? (() => Promise.reject(new Error("not loaded"))))(source.draft).then(
              (draft) => {
                source.draft = draft;
              },
              () => {
                throw new LoadCompileError(`The body of "${source.name}" could not be read.`);
              },
            ),
          );
        }
      } else if (n.kind !== "delay") fill(n.children);
    }
  };
  fill(tree);
  await Promise.all(completing);

  // 2. Names only known at run time: extractors' and the data file's.
  const runtimeNames = new Set<string>(ENGINE_VARIABLES);
  const walk = (nodes: Node[], fn: (s: RequestSource) => void) => {
    for (const n of nodes) {
      if (n.kind === "request") fn(n.source);
      else if (n.kind !== "delay") walk(n.children, fn);
    }
  };
  walk(tree, (s) => {
    for (const e of [...(s.draft.extractors ?? []), ...(s.extractors ?? [])]) {
      if (e.enabled && e.varName.trim()) runtimeNames.add(e.varName.trim());
    }
  });
  let data: { rows: Record<string, string>[]; mode: string } | undefined;
  if (test.dataFileId) {
    const file = ctx.dataFile ? await ctx.dataFile(test.dataFileId) : null;
    if (!file) throw new LoadCompileError("The load test's data file was deleted.");
    const parsed = parseDataFile(file.format, file.content);
    if (parsed.rows.length === 0) throw new LoadCompileError("The data file has no rows.");
    data = {
      rows: parsed.rows.map((row) =>
        Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)])),
      ),
      mode: test.dataMode,
    };
    for (const col of parsed.columns) runtimeNames.add(col);
  }

  // 3. Requests.
  const variables: Record<string, string> = {};
  const refreshers: TokenRefresher[] = [];
  const requestSteps: CompiledLoadTest["requestSteps"] = [];
  const hosts = new Set<string>();
  let authVarCount = 0;

  const compileRequest = async (s: RequestSource): Promise<Record<string, unknown> | null> => {
    const draft = s.draft;
    if (isWebSocketDraft(draft)) {
      note(`"${s.name}" is a WebSocket request; load tests send HTTP requests only.`);
      return null;
    }
    if (draft.scripts.preRequest.trim() || draft.scripts.postResponse.trim()) {
      note("Pre-request and post-response scripts do not run in load tests; assertions and extractors do.");
    }
    const chain = resolveRequestScopeChain(ctx.collections, s.link.collectionId, s.link.folderId, s.link.requestId);
    if (chain.collection) {
      const scripts = chain.collection.scripts;
      if (scripts && (scripts.preRequest.trim() || scripts.postResponse.trim())) {
        note("Collection and folder scripts do not run in load tests.");
      }
    }
    const layered = buildLayeredVariableMap({
      globals: ctx.globals,
      collection: chain.collection?.variables ?? [],
      environment: environment?.variables ?? null,
    });
    for (const row of s.caseVariables ?? []) {
      if (row.enabled && row.key.trim()) layered[row.key.trim()] = interpolateString(row.value, layered, { resolveDynamic: false });
    }
    for (const name of runtimeNames) delete layered[name];
    const I = (text: string) => interpolateString(text, layered, { resolveDynamic: false });

    // URL: path variables, query parameters.
    let url = I(applyPathVariables(draft.url, (draft.pathVariables ?? []).map((r) => ({ ...r, value: I(r.value) }))));
    if (draft.params.length > 0) {
      const hashIdx = url.indexOf("#");
      const withoutHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
      const qIdx = withoutHash.indexOf("?");
      url = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
      for (const p of draft.params) {
        if (p.enabled && (p.key || p.value)) url = appendQueryParamToUrl(url, I(p.key), I(p.value));
      }
    }

    // Headers and cookies.
    const headers: { name: string; value: string }[] = [];
    for (const h of draft.headers) {
      if (h.enabled && h.key.trim()) headers.push({ name: I(h.key.trim()), value: I(h.value) });
    }
    const cookies = draft.cookies.filter((c) => c.enabled && c.key.trim()).map((c) => `${I(c.key.trim())}=${I(c.value)}`);
    if (cookies.length > 0 && !headers.some((h) => h.name.toLowerCase() === "cookie")) {
      headers.push({ name: "Cookie", value: cookies.join("; ") });
    }
    const hasHeader = (name: string) => headers.some((h) => h.name.toLowerCase() === name.toLowerCase());

    // Auth.
    const effective = resolveEffectiveAuth(draft.auth, chain);
    const auth = mapStrings<AuthConfig>(effective.auth, I);
    let authSpec: Record<string, unknown> | null = null;
    if (auth.type === "oauth2" || auth.type === "jwt") {
      const name = `__auth_${(authVarCount += 1)}`;
      const applied = await applyAuth(auth, ctx.authRuntime);
      const header = applied.headers[0];
      const query = applied.query[0];
      if (header && !hasHeader(header.name)) {
        variables[name] = header.value;
        headers.push({ name: header.name, value: `{{${name}}}` });
        refreshers.push({ variable: name, refresh: async () => (await applyAuth(auth, ctx.authRuntime)).headers[0]?.value ?? header.value });
      } else if (query) {
        variables[name] = query.value;
        url = appendQueryParamToUrl(url, query.key, `{{${name}}}`);
        refreshers.push({ variable: name, refresh: async () => (await applyAuth(auth, ctx.authRuntime)).query[0]?.value ?? query.value });
      }
    } else {
      const simple = applySimpleAuth(auth);
      for (const h of simple.headers) if (!hasHeader(h.name)) headers.push(h);
      for (const q of simple.query) url = appendQueryParamToUrl(url, q.key, q.value);
      const spec = dynamicAuthSpec(auth);
      if (spec) authSpec = spec as unknown as Record<string, unknown>;
    }

    // Body.
    const method = draft.method.toUpperCase();
    let body: string | undefined;
    let bodyBase64: string | undefined;
    if (method !== "GET" && method !== "HEAD") {
      const b = draft.body;
      if (b.mode === "raw" && b.raw.length > 0) {
        body = I(b.raw);
        if (!hasHeader("content-type")) headers.push({ name: "Content-Type", value: CONTENT_TYPES[b.rawLanguage] ?? "text/plain" });
      } else if (b.mode === "urlencoded") {
        const params = new URLSearchParams();
        for (const row of b.urlencoded) if (row.enabled && row.key) params.append(I(row.key), I(row.value));
        body = params.toString();
        if (!hasHeader("content-type")) headers.push({ name: "Content-Type", value: "application/x-www-form-urlencoded" });
      } else if (b.mode === "formdata") {
        const form = new FormData();
        for (const row of b.formdata) {
          if (!row.enabled || !row.key) continue;
          if (row.type === "file") {
            if (!row.file) {
              note(`"${s.name}": a form file was not picked in this session; it is left out.`);
              continue;
            }
            if (row.file.size > 10 * 1024 * 1024) throw new LoadCompileError(`"${s.name}": form files can be at most 10 MB.`);
            form.append(I(row.key), row.file, row.fileName ?? row.file.name);
          } else {
            form.append(I(row.key), I(row.value));
          }
        }
        const serialized = await serializeRequestBody(form);
        if (serialized.bytes) bodyBase64 = base64(serialized.bytes);
        if (serialized.contentType && !hasHeader("content-type")) headers.push({ name: "Content-Type", value: serialized.contentType });
      }
    }

    // Checks: the request's own, then the step's.
    const assertions = [...(draft.assertions ?? []), ...(s.assertions ?? [])]
      .filter((a) => a.enabled)
      .map((a) => ({
        id: a.id,
        source: a.source,
        target: a.target ? I(a.target) : null,
        op: a.op,
        expected: a.expected !== undefined ? I(a.expected) : null,
      }));
    const extractors = [...(draft.extractors ?? []), ...(s.extractors ?? [])]
      .filter((e) => e.enabled && e.varName.trim())
      .map((e) => ({
        id: e.id,
        source: e.source,
        expression: e.expression ? I(e.expression) : null,
        group: e.group ?? null,
        defaultValue: e.defaultValue ?? null,
        varName: e.varName.trim(),
      }));
    if ([...(draft.extractors ?? []), ...(s.extractors ?? [])].some((e) => e.enabled && e.scope !== "local")) {
      note("In load tests extracted values stay with each virtual user; they are not written to environments.");
    }
    for (const m of `${url} ${headers.map((h) => h.value).join(" ")} ${body ?? ""}`.matchAll(VAR_PATTERN)) {
      const name = m[1];
      if (name.startsWith("$")) {
        if (!ENGINE_VARIABLES.has(name)) note(`{{${name}}} is not filled in load tests.`);
      } else if (!runtimeNames.has(name) && !(name in variables)) {
        note(`{{${name}}} has no value in the chosen environment: requests that use it fail.`);
      }
    }

    hosts.add(hostOf(url));
    requestSteps.push({ id: s.stepId, name: s.name, method, url });
    return {
      kind: "request",
      id: s.stepId,
      name: s.name,
      method,
      url,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
      assertions,
      extractors,
      ...(authSpec ? { auth: authSpec } : {}),
      thinkTimeMs: Math.max(0, Math.floor(test.thinkTimeMs)),
    };
  };

  const staticMap = buildLayeredVariableMap({ globals: ctx.globals, environment: environment?.variables ?? null });
  const compileNodes = async (nodes: Node[]): Promise<Record<string, unknown>[]> => {
    const out: Record<string, unknown>[] = [];
    for (const n of nodes) {
      if (n.kind === "request") {
        const r = await compileRequest(n.source);
        if (r) out.push(r);
      } else if (n.kind === "delay") {
        const ms = Number.parseInt(interpolateString(n.ms, staticMap, { resolveDynamic: false }), 10);
        if (Number.isFinite(ms) && ms > 0) out.push({ kind: "delay", id: n.id, ms });
      } else if (n.kind === "group") {
        const children = await compileNodes(n.children);
        if (children.length > 0) out.push({ kind: "group", id: n.id, children });
      } else {
        const count = Number.parseInt(interpolateString(n.count, staticMap, { resolveDynamic: false }), 10);
        const children = await compileNodes(n.children);
        if (Number.isFinite(count) && count > 0 && children.length > 0) {
          out.push({ kind: "loop", id: n.id, count: Math.min(count, 10_000), children });
        }
      }
    }
    return out;
  };
  const steps = await compileNodes(tree);
  if (requestSteps.length === 0) throw new LoadCompileError("The load test has no HTTP requests to send.");

  const plan: Record<string, unknown> = {
    model: test.model,
    stages: test.stages.map((s) => ({ durationSec: s.durationSec, target: s.target })),
    ...(test.model === "arrival" ? { preAllocatedVus: test.preAllocatedVus, maxVus: test.maxVus } : {}),
    ...(test.maxIterations ? { maxIterations: test.maxIterations } : {}),
    gracefulStopSec: test.gracefulStopSec,
    http: {
      timeoutMs: test.http.timeoutMs,
      keepAlive: test.http.keepAlive,
      followRedirects: test.http.followRedirects,
      perVuCookies: test.http.perVuCookies,
      maxBodyBytes: 10 * 1024 * 1024,
    },
    steps,
    variables,
    ...(data ? { data } : {}),
    thresholds: test.thresholds.map((t) => ({
      id: t.id,
      metric: t.metric,
      ...(t.stepId ? { stepId: t.stepId } : {}),
      op: t.op,
      value: t.value,
      abortOnFail: t.abortOnFail,
    })),
  };
  return { plan, notes, hosts: Array.from(hosts), requestSteps, refreshers };
}
