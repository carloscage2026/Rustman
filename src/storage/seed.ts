import type { Collection, Environment } from "../types/models";
import {
  createBlankRequestDraft,
  createEnvVariable,
  createId,
  createKeyValueRow,
} from "../types/models";

/**
 * Seed starter collections and environments for first launch.
 * Owned & expandable by `storage-builder`.
 */
export function createSeedCollections(): Collection[] {
  const now = Date.now();
  return [
    {
      id: createId("col"),
      name: "Starter APIs",
      description: "Ready-to-run sample endpoints",
      folders: [],
      requests: [
        {
          id: createId("req"),
          name: "Get Sample Post",
          updatedAt: now,
          draft: createBlankRequestDraft({
            name: "Get Sample Post",
            method: "GET",
            url: "{{baseUrl}}/posts/1",
            headers: [createKeyValueRow("Accept", "application/json")],
          }),
        },
      ],
      createdAt: now,
      updatedAt: now,
    },
  ];
}

export function createSeedEnvironments(): Environment[] {
  const now = Date.now();
  return [
    {
      id: createId("env"),
      name: "Starter Env",
      updatedAt: now,
      variables: [
        createEnvVariable("baseUrl", "https://jsonplaceholder.typicode.com"),
        createEnvVariable("echoUrl", "https://httpbin.org"),
      ],
    },
  ];
}
