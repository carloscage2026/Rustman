/**
 * Loads Rust-side `BodyDocument`s (formatted, indexed body text) for the
 * viewers, off the engine thread, cached per owner object (a response, a
 * request body) so tab switches never format the same body again.
 */

import { computed, resource } from "nsh";
import type { Accessor } from "nsh";
import { BodyFormat } from "rustman/native";
import type { BodyDocument } from "rustman/native";

export type BodyDocumentLanguage = "json" | "xml" | "text";

export interface BodyDocumentSource {
  /** Object the document belongs to (cache key; collected with it). */
  owner: object;
  text: string;
  language: BodyDocumentLanguage;
}

const cache = new WeakMap<object, Map<BodyDocumentLanguage, Promise<BodyDocument>>>();

export function loadBodyDocument(source: BodyDocumentSource): Promise<BodyDocument> {
  let byLanguage = cache.get(source.owner);
  if (!byLanguage) {
    byLanguage = new Map();
    cache.set(source.owner, byLanguage);
  }
  let pending = byLanguage.get(source.language);
  if (!pending) {
    const entry = BodyFormat.build(source.text, source.language);
    const map = byLanguage;
    entry.catch(() => map.delete(source.language));
    byLanguage.set(source.language, entry);
    pending = entry;
  }
  return pending;
}

export interface BodyDocumentState {
  /** The document of the current source; null while it builds. */
  doc: Accessor<BodyDocument | null>;
  loading: Accessor<boolean>;
  error: Accessor<string | null>;
}

interface Loaded {
  source: BodyDocumentSource;
  doc: BodyDocument;
}

/** The document of `source()` once built; null while building or without a source. */
export function useBodyDocument(
  source: () => BodyDocumentSource | null,
): BodyDocumentState {
  const current = computed(source, {
    equals: (a, b) =>
      a === b ||
      (a !== null && b !== null && a !== undefined && b !== undefined &&
        a.owner === b.owner && a.language === b.language && a.text === b.text),
  });
  const loaded = resource(current, async (src): Promise<Loaded> => ({
    source: src,
    doc: await loadBodyDocument(src),
  }));
  const doc = computed(() => {
    const value = loaded();
    const src = current();
    return value && src && value.source === src ? value.doc : null;
  });
  return {
    doc,
    loading: () => current() !== null && doc() === null && !loaded.error(),
    error: () => {
      const e = loaded.error();
      return e ? (e instanceof Error ? e.message : String(e)) : null;
    },
  };
}
