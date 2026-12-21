/**
 * Pure lookups over a collection tree: the scope chain of a request (its
 * collection and ancestor folders, outermost first), where a request lives,
 * and the order a collection run visits requests in.
 *
 * The sidebar lists a level's folders before its requests, so a run visits
 * them in that order too, depth first.
 */

import type {
  Collection,
  CollectionFolder,
  CollectionRequestItem,
} from "../types/models";
import { isWebSocketDraft } from "../types/models";

export interface ResolvedScopeChain {
  collection: Collection | null;
  /** Folders from the collection root down to the request's folder. */
  ancestorFolders: CollectionFolder[];
}

export interface RequestLocation {
  folderId: string | null;
  item: CollectionRequestItem;
  sortOrder: number;
  siblings: CollectionRequestItem[];
}

export interface RunOrderEntry {
  item: CollectionRequestItem;
  folderId: string | null;
  /** Folders from the collection root down to the request's folder. */
  folderPath: CollectionFolder[];
}

export function hasFolderId(folders: CollectionFolder[], folderId: string): boolean {
  for (const folder of folders) {
    if (folder.id === folderId) return true;
    if (hasFolderId(folder.folders, folderId)) return true;
  }
  return false;
}

export function findFolderAncestorPath(
  folders: CollectionFolder[],
  targetFolderId: string,
  trail: CollectionFolder[] = [],
): CollectionFolder[] | null {
  for (const folder of folders) {
    const nextTrail = [...trail, folder];
    if (folder.id === targetFolderId) return nextTrail;
    const found = findFolderAncestorPath(folder.folders, targetFolderId, nextTrail);
    if (found) return found;
  }
  return null;
}

export function findRequestAncestorPath(
  folders: CollectionFolder[],
  targetRequestId: string,
  trail: CollectionFolder[] = [],
): CollectionFolder[] | null {
  for (const folder of folders) {
    const nextTrail = [...trail, folder];
    if (folder.requests.some((r) => r.id === targetRequestId)) return nextTrail;
    const found = findRequestAncestorPath(folder.folders, targetRequestId, nextTrail);
    if (found) return found;
  }
  return null;
}

/**
 * Finds the collection and ancestor folders of a request. The folder id wins
 * when it still exists; otherwise the request id is searched for, so a tab
 * whose folder link went stale still inherits its scripts and variables.
 */
export function resolveRequestScopeChain(
  collections: Collection[],
  collectionId: string | null,
  folderId: string | null,
  savedRequestId: string | null,
): ResolvedScopeChain {
  if (!collectionId) {
    return { collection: null, ancestorFolders: [] };
  }
  const col = collections.find((c) => c.id === collectionId) ?? null;
  if (!col) {
    return { collection: null, ancestorFolders: [] };
  }
  if (folderId) {
    const byFolder = findFolderAncestorPath(col.folders, folderId);
    if (byFolder) {
      return { collection: col, ancestorFolders: byFolder };
    }
  }
  if (savedRequestId) {
    if (col.requests.some((r) => r.id === savedRequestId)) {
      return { collection: col, ancestorFolders: [] };
    }
    const byReq = findRequestAncestorPath(col.folders, savedRequestId);
    if (byReq) {
      return { collection: col, ancestorFolders: byReq };
    }
  }
  return { collection: col, ancestorFolders: [] };
}

export function findRequestLocationInFolders(
  folders: CollectionFolder[],
  targetRequestId: string,
): (RequestLocation & { folderId: string }) | null {
  for (const f of folders) {
    const idx = f.requests.findIndex((r) => r.id === targetRequestId);
    if (idx >= 0) {
      return {
        folderId: f.id,
        item: f.requests[idx],
        sortOrder: idx,
        siblings: f.requests,
      };
    }
    const nested = findRequestLocationInFolders(f.folders, targetRequestId);
    if (nested) return nested;
  }
  return null;
}

export function findRequestLocationInCollection(
  col: Collection,
  targetRequestId: string,
): RequestLocation | null {
  const rootIdx = col.requests.findIndex((r) => r.id === targetRequestId);
  if (rootIdx >= 0) {
    return {
      folderId: null,
      item: col.requests[rootIdx],
      sortOrder: rootIdx,
      siblings: col.requests,
    };
  }
  return findRequestLocationInFolders(col.folders, targetRequestId);
}

function collectFolderRunOrder(
  folder: CollectionFolder,
  trail: CollectionFolder[],
  out: RunOrderEntry[],
): void {
  const path = [...trail, folder];
  for (const child of folder.folders) {
    collectFolderRunOrder(child, path, out);
  }
  for (const item of folder.requests) {
    if (isWebSocketDraft(item.draft)) continue;
    out.push({ item, folderId: folder.id, folderPath: path });
  }
}

/**
 * Lists the HTTP requests of a collection, or of one folder in it, in the
 * order a run sends them: each level's folders (depth first), then its
 * requests. WebSocket requests are left out. An unknown folder id gives an
 * empty list.
 */
export function flattenRunOrder(
  collection: Collection,
  startFolderId?: string | null,
): RunOrderEntry[] {
  const out: RunOrderEntry[] = [];
  if (startFolderId) {
    const path = findFolderAncestorPath(collection.folders, startFolderId);
    if (!path) return out;
    const folder = path[path.length - 1];
    collectFolderRunOrder(folder, path.slice(0, -1), out);
    return out;
  }
  for (const folder of collection.folders) {
    collectFolderRunOrder(folder, [], out);
  }
  for (const item of collection.requests) {
    if (isWebSocketDraft(item.draft)) continue;
    out.push({ item, folderId: null, folderPath: [] });
  }
  return out;
}
