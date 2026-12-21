/**
 * Builds the inputs of `executeRequestWithScripts` for one request without
 * reading tab or store state, and carries a run's variables from one request
 * to the next.
 *
 * The workspace store uses it for the active tab (with the active
 * environment); a runner uses it for each step of a run (with the run's own
 * variable context).
 */

import type { Collection, EnvVariable, RequestDraft } from "../types/models";
import { ensureScripts } from "../types/models";
import type { AuthSource } from "./auth";
import { resolveEffectiveAuth } from "./auth";
import type { ResolvedScopeChain } from "./collectionTree";
import { resolveRequestScopeChain } from "./collectionTree";
import type {
  ExecuteWithScriptsOptions,
  ExecuteWithScriptsResult,
  ScriptChainEntry,
} from "./scriptRunner";
import { applyScopeMutations, hasScopeMutations } from "./scriptRunner";

export interface RequestExecutionContext {
  globals: EnvVariable[];
  /**
   * Variables of the environment the request runs in, or `null` when it runs
   * without one (scripts' environment writes are then dropped, as for a
   * manual send with no active environment).
   */
  environment: EnvVariable[] | null;
  /**
   * Collection variables by collection id as changed during a run. A
   * collection missing here starts from its saved variables.
   */
  collectionVariables: Record<string, EnvVariable[]>;
  /** `pm.variables` values. */
  local: Record<string, string>;
  /** The data row of the current iteration. */
  iterationData?: Record<string, unknown>;
  iteration?: { index: number; count: number };
}

export interface RequestExecutionLink {
  collectionId: string | null;
  folderId: string | null;
  requestId: string | null;
}

/** Everything `executeRequestWithScripts` needs except transport, cancellation and console wiring. */
export type PreparedExecutionOptions = Omit<
  ExecuteWithScriptsOptions,
  | "signal"
  | "fetchImpl"
  | "onConsoleEntry"
  | "onConsoleClear"
  | "scriptTimeoutMs"
  | "maxScriptSteps"
>;

export interface PreparedRequestExecution {
  scopeChain: ResolvedScopeChain;
  /** Where the request's auth came from (`inherit` resolves to a folder's or the collection's). */
  authSource: AuthSource;
  /** Collection whose variables the request reads and writes, or `null`. */
  collectionId: string | null;
  /** Collection variables the request starts from. */
  baseCollectionVariables: EnvVariable[];
  options: PreparedExecutionOptions;
}

function cloneVariables(vars: EnvVariable[] | undefined | null): EnvVariable[] {
  return (vars ?? []).map((v) => ({ ...v }));
}

export function createExecutionContext(
  init?: Partial<RequestExecutionContext>,
): RequestExecutionContext {
  return {
    globals: cloneVariables(init?.globals),
    environment: init?.environment ? cloneVariables(init.environment) : null,
    collectionVariables: Object.fromEntries(
      Object.entries(init?.collectionVariables ?? {}).map(([id, vars]) => [
        id,
        cloneVariables(vars),
      ]),
    ),
    local: { ...(init?.local ?? {}) },
    ...(init?.iterationData ? { iterationData: { ...init.iterationData } } : {}),
    ...(init?.iteration ? { iteration: { ...init.iteration } } : {}),
  };
}

/**
 * Lists the non-empty scripts that run around a request, outermost first:
 * collection, then each ancestor folder, then the request. Collection and
 * folder scripts come from the saved tree; the request's come from `draft`
 * (unsaved edits included).
 */
export function buildScriptChains(
  scopeChain: ResolvedScopeChain,
  draft: RequestDraft,
  requestScopeId: string,
): { preRequestChain: ScriptChainEntry[]; postResponseChain: ScriptChainEntry[] } {
  const preRequestChain: ScriptChainEntry[] = [];
  const postResponseChain: ScriptChainEntry[] = [];

  if (scopeChain.collection) {
    const colScripts = ensureScripts(scopeChain.collection.scripts);
    if (colScripts.preRequest.trim()) {
      preRequestChain.push({
        source: {
          scope: "collection",
          name: scopeChain.collection.name,
          phase: "prerequest",
          scopeId: scopeChain.collection.id,
        },
        code: colScripts.preRequest,
      });
    }
    if (colScripts.postResponse.trim()) {
      postResponseChain.push({
        source: {
          scope: "collection",
          name: scopeChain.collection.name,
          phase: "test",
          scopeId: scopeChain.collection.id,
        },
        code: colScripts.postResponse,
      });
    }
  }

  for (const folder of scopeChain.ancestorFolders) {
    const fldScripts = ensureScripts(folder.scripts);
    if (fldScripts.preRequest.trim()) {
      preRequestChain.push({
        source: {
          scope: "folder",
          name: folder.name,
          phase: "prerequest",
          scopeId: folder.id,
        },
        code: fldScripts.preRequest,
      });
    }
    if (fldScripts.postResponse.trim()) {
      postResponseChain.push({
        source: {
          scope: "folder",
          name: folder.name,
          phase: "test",
          scopeId: folder.id,
        },
        code: fldScripts.postResponse,
      });
    }
  }

  const requestName = draft.name || "Untitled Request";
  const reqScripts = ensureScripts(draft.scripts);
  if (reqScripts.preRequest.trim()) {
    preRequestChain.push({
      source: {
        scope: "request",
        name: requestName,
        phase: "prerequest",
        scopeId: requestScopeId,
      },
      code: reqScripts.preRequest,
    });
  }
  if (reqScripts.postResponse.trim()) {
    postResponseChain.push({
      source: {
        scope: "request",
        name: requestName,
        phase: "test",
        scopeId: requestScopeId,
      },
      code: reqScripts.postResponse,
    });
  }

  return { preRequestChain, postResponseChain };
}

/**
 * Resolves a request's scope chain and builds its script chains and variable
 * layers from `context`. `requestScopeId` identifies the request in
 * `pm.info.requestId` and in its scripts' source (the saved request id, or a
 * tab or step id for unsaved requests).
 */
export function prepareRequestExecution(args: {
  collections: Collection[];
  link: RequestExecutionLink;
  draft: RequestDraft;
  requestScopeId: string;
  context: RequestExecutionContext;
}): PreparedRequestExecution {
  const { collections, link, requestScopeId, context } = args;
  const scopeChain = resolveRequestScopeChain(
    collections,
    link.collectionId,
    link.folderId,
    link.requestId,
  );
  const { preRequestChain, postResponseChain } = buildScriptChains(
    scopeChain,
    args.draft,
    requestScopeId,
  );
  const effective = resolveEffectiveAuth(args.draft.auth, scopeChain);
  const draft = effective.source.kind === "request" ? args.draft : { ...args.draft, auth: effective.auth };

  const collection = scopeChain.collection;
  const baseCollectionVariables = collection
    ? cloneVariables(context.collectionVariables[collection.id] ?? collection.variables)
    : [];

  const location: string[] = [];
  if (collection) location.push(collection.name);
  for (const folder of scopeChain.ancestorFolders) location.push(folder.name);
  location.push(draft.name || "Untitled Request");

  return {
    scopeChain,
    authSource: effective.source,
    collectionId: collection?.id ?? null,
    baseCollectionVariables,
    options: {
      draft,
      preRequestChain,
      postResponseChain,
      globals: cloneVariables(context.globals),
      collectionVariables: cloneVariables(baseCollectionVariables),
      environmentVariables: cloneVariables(context.environment),
      localVariables: { ...context.local },
      ...(context.iterationData
        ? { iterationData: { ...context.iterationData } }
        : {}),
      info: {
        requestId: requestScopeId,
        iteration: context.iteration?.index ?? 0,
        iterationCount: context.iteration?.count ?? 1,
        location,
      },
    },
  };
}

/**
 * Returns the context the next request of a run starts from: the scripts'
 * global, environment and collection writes applied, and their `pm.variables`
 * values kept.
 */
export function applyMutationsToContext(
  context: RequestExecutionContext,
  prepared: Pick<PreparedRequestExecution, "collectionId" | "baseCollectionVariables">,
  result: Pick<ExecuteWithScriptsResult, "mutations" | "localVariables">,
): RequestExecutionContext {
  const { mutations } = result;
  const next: RequestExecutionContext = {
    ...context,
    collectionVariables: { ...context.collectionVariables },
    local: { ...result.localVariables },
  };
  if (hasScopeMutations(mutations.globals)) {
    next.globals = applyScopeMutations(context.globals, mutations.globals);
  }
  if (context.environment && hasScopeMutations(mutations.environment)) {
    next.environment = applyScopeMutations(context.environment, mutations.environment);
  }
  if (prepared.collectionId && hasScopeMutations(mutations.collection)) {
    next.collectionVariables[prepared.collectionId] = applyScopeMutations(
      context.collectionVariables[prepared.collectionId] ??
        prepared.baseCollectionVariables,
      mutations.collection,
    );
  }
  return next;
}
