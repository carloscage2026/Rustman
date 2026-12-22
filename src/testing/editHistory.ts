/**
 * Undo and redo for an editor's document (a scenario's steps): up to
 * `limit` states back. Edits that share a `coalesceKey` within
 * `coalesceMs` (typing in one field) become one step.
 */

export interface EditHistory<T> {
  /** Records `previous`, the state before an edit, unless it merges with the last edit. */
  record(previous: T, coalesceKey?: string): void;
  /** The state to go back to from `current`, or `null`. */
  undo(current: T): T | null;
  /** The state to go forward to from `current`, or `null`. */
  redo(current: T): T | null;
  canUndo(): boolean;
  canRedo(): boolean;
  clear(): void;
}

export function createEditHistory<T>(options?: {
  limit?: number;
  coalesceMs?: number;
  now?: () => number;
}): EditHistory<T> {
  const limit = Math.max(1, options?.limit ?? 100);
  const coalesceMs = options?.coalesceMs ?? 1000;
  const now = options?.now ?? Date.now;
  const past: T[] = [];
  let future: T[] = [];
  let lastKey: string | null = null;
  let lastAt = 0;

  return {
    record(previous, coalesceKey) {
      const at = now();
      future = [];
      if (coalesceKey && coalesceKey === lastKey && at - lastAt <= coalesceMs && past.length > 0) {
        lastAt = at;
        return;
      }
      past.push(previous);
      if (past.length > limit) past.splice(0, past.length - limit);
      lastKey = coalesceKey ?? null;
      lastAt = at;
    },
    undo(current) {
      const previous = past.pop();
      if (previous === undefined) return null;
      future.push(current);
      lastKey = null;
      return previous;
    },
    redo(current) {
      const next = future.pop();
      if (next === undefined) return null;
      past.push(current);
      lastKey = null;
      return next;
    },
    canUndo: () => past.length > 0,
    canRedo: () => future.length > 0,
    clear() {
      past.length = 0;
      future = [];
      lastKey = null;
    },
  };
}
