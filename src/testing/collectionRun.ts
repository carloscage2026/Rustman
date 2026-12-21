/**
 * Collection and folder runs: the requests a run sends (in the sidebar's
 * order, or one the user chose, some left out), the flat step list the
 * runner executes, and "save as scenario", which turns that list back into
 * a step tree whose groups mirror the folders.
 */

import { findFolderAncestorPath, flattenRunOrder } from "../engine/collectionTree";
import type { RunOrderEntry } from "../engine/collectionTree";
import type { Collection } from "../types/models";
import { createId } from "../types/models";
import { createGroupStep, createRequestStep } from "./scenarioOps";
import type {
  GroupStep,
  RequestStep,
  RunSource,
  Scenario,
  ScenarioSettings,
  ScenarioStep,
} from "./types";
import { createDefaultScenarioSettings } from "./types";

export interface CollectionRunTarget {
  collectionId: string;
  /** Runs one folder (with its subfolders), or the whole collection when `null`. */
  folderId: string | null;
}

export interface CollectionRunConfig {
  target: CollectionRunTarget;
  /** Request ids in the order to send them; requests not listed follow in collection order. */
  order: string[];
  /** Request ids left out of the run. */
  excluded: string[];
  settings: ScenarioSettings;
}

export interface CollectionRunPlan {
  steps: RequestStep[];
  /** Folder names above each step (same index as `steps`). */
  folderPaths: string[][];
}

export function runTargetKey(target: CollectionRunTarget): string {
  return target.folderId ? `folder:${target.folderId}` : `collection:${target.collectionId}`;
}

export function createCollectionRunConfig(
  target: CollectionRunTarget,
  settings?: Partial<ScenarioSettings>,
): CollectionRunConfig {
  return {
    target: { ...target },
    order: [],
    excluded: [],
    settings: createDefaultScenarioSettings(settings),
  };
}

/** The run's requests in send order, with the left-out ones still listed (`included: false`). */
export function orderedRunEntries(
  collection: Collection,
  config: Pick<CollectionRunConfig, "target" | "order" | "excluded">,
): { entry: RunOrderEntry; included: boolean }[] {
  const base = flattenRunOrder(collection, config.target.folderId);
  const byId = new Map(base.map((e) => [e.item.id, e]));
  const seen = new Set<string>();
  const ordered: RunOrderEntry[] = [];
  for (const id of config.order) {
    const entry = byId.get(id);
    if (entry && !seen.has(id)) {
      seen.add(id);
      ordered.push(entry);
    }
  }
  for (const entry of base) {
    if (!seen.has(entry.item.id)) ordered.push(entry);
  }
  const excluded = new Set(config.excluded);
  return ordered.map((entry) => ({ entry, included: !excluded.has(entry.item.id) }));
}

export function buildCollectionRunPlan(
  collection: Collection,
  config: Pick<CollectionRunConfig, "target" | "order" | "excluded">,
): CollectionRunPlan {
  const steps: RequestStep[] = [];
  const folderPaths: string[][] = [];
  for (const { entry, included } of orderedRunEntries(collection, config)) {
    if (!included) continue;
    steps.push(
      createRequestStep({ collectionId: collection.id, requestId: entry.item.id }),
    );
    folderPaths.push(entry.folderPath.map((f) => f.name));
  }
  return { steps, folderPaths };
}

export function runSourceForTarget(
  collections: Collection[],
  target: CollectionRunTarget,
): RunSource | null {
  const collection = collections.find((c) => c.id === target.collectionId);
  if (!collection) return null;
  if (!target.folderId) {
    return { kind: "collection", id: collection.id, name: collection.name };
  }
  const path = findFolderAncestorPath(collection.folders, target.folderId);
  if (!path) return null;
  return {
    kind: "folder",
    id: target.folderId,
    collectionId: collection.id,
    name: `${collection.name} / ${path.map((f) => f.name).join(" / ")}`,
  };
}

/**
 * A scenario of a collection run's requests in their run order. Consecutive
 * requests of the same folder share a group named after it, so the default
 * order gives the collection's folder tree back.
 */
export function scenarioFromCollectionRun(
  collection: Collection,
  config: CollectionRunConfig,
  name: string,
): Scenario {
  const now = Date.now();
  const root: ScenarioStep[] = [];
  // Open groups, outermost first, with the folder id each mirrors.
  const open: { folderId: string; group: GroupStep }[] = [];
  for (const { entry, included } of orderedRunEntries(collection, config)) {
    if (!included) continue;
    const path = entry.folderPath;
    let common = 0;
    while (common < open.length && common < path.length && open[common].folderId === path[common].id) {
      common += 1;
    }
    open.length = common;
    for (let depth = common; depth < path.length; depth += 1) {
      const group = createGroupStep(path[depth].name);
      const parent = depth === 0 ? root : open[depth - 1].group.children;
      parent.push(group);
      open.push({ folderId: path[depth].id, group });
    }
    const step = createRequestStep({ collectionId: collection.id, requestId: entry.item.id });
    (open.length > 0 ? open[open.length - 1].group.children : root).push(step);
  }
  return {
    id: createId("scn"),
    name,
    steps: root,
    settings: { ...config.settings },
    createdAt: now,
    updatedAt: now,
  };
}
