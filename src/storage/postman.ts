import type { Collection } from "../types/models";
import { createId } from "../types/models";

/**
 * Imports a Postman Collection v2.1 JSON document into a Rustman Collection.
 * Stub baseline — full recursive converter owned by `storage-builder`.
 */
export function importPostmanCollectionV21(jsonText: string): {
  collection: Collection;
  requestCount: number;
} {
  const parsed = JSON.parse(jsonText) as { info?: { name?: string } };
  if (!parsed || typeof parsed !== "object" || !parsed.info?.name) {
    throw new Error("Invalid Postman Collection v2.1 JSON: missing info.name");
  }
  const now = Date.now();
  return {
    collection: {
      id: createId("col"),
      name: parsed.info.name,
      folders: [],
      requests: [],
      createdAt: now,
      updatedAt: now,
    },
    requestCount: 0,
  };
}

/**
 * Exports a Rustman Collection to Postman Collection v2.1 JSON format.
 * Stub baseline — full recursive exporter owned by `storage-builder`.
 */
export function exportPostmanCollectionV21(collection: Collection): string {
  return JSON.stringify(
    {
      info: {
        _postman_id: collection.id,
        name: collection.name,
        schema:
          "https://schema.getpostman.com/json/collection/v2.1.0/collection.json",
      },
      item: [],
    },
    null,
    2,
  );
}
