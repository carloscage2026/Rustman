import type { Collection, Environment } from "../types/models";
import {
  createBlankRequestDraft,
  createDefaultAuth,
  createDefaultBody,
  createDefaultSettings,
  createEnvVariable,
  createFormDataRow,
  createId,
  createKeyValueRow,
} from "../types/models";

/**
 * Rich starter collections seeded on first launch so users can immediately
 * click Send and explore variables, query params, auth, headers, bodies, and
 * nested folders.
 */
export function createSeedCollections(): Collection[] {
  const now = Date.now();
  return [
    {
      id: createId("col"),
      name: "Starter APIs",
      description:
        "Ready-to-run sample endpoints using {{baseUrl}} and {{echoUrl}} environment variables",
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
        {
          id: createId("req"),
          name: "List Posts by User",
          updatedAt: now,
          draft: createBlankRequestDraft({
            name: "List Posts by User",
            method: "GET",
            url: "{{baseUrl}}/posts?userId=1",
            params: [
              createKeyValueRow("userId", "1", true, "Filter posts by author"),
              createKeyValueRow("_limit", "5", false, "Optional page size"),
            ],
            headers: [createKeyValueRow("Accept", "application/json")],
          }),
        },
        {
          id: createId("req"),
          name: "Create Post (JSON)",
          updatedAt: now,
          draft: createBlankRequestDraft({
            name: "Create Post (JSON)",
            method: "POST",
            url: "{{baseUrl}}/posts",
            headers: [
              createKeyValueRow("Content-Type", "application/json"),
              createKeyValueRow("Accept", "application/json"),
            ],
            body: {
              ...createDefaultBody(),
              mode: "raw",
              rawLanguage: "json",
              raw: JSON.stringify(
                {
                  title: "Hello from Rustman",
                  body: "Native API client built with NSH",
                  userId: 1,
                },
                null,
                2,
              ),
            },
          }),
        },
      ],
      folders: [
        {
          id: createId("fld"),
          name: "HTTPBin Echo & Auth",
          requests: [
            {
              id: createId("req"),
              name: "Echo Headers & Query",
              updatedAt: now,
              draft: createBlankRequestDraft({
                name: "Echo Headers & Query",
                method: "GET",
                url: "{{echoUrl}}/get?client=rustman",
                params: [createKeyValueRow("client", "rustman", true)],
                headers: [
                  createKeyValueRow("X-Client", "Rustman/1.0"),
                  createKeyValueRow("Accept", "application/json"),
                ],
              }),
            },
            {
              id: createId("req"),
              name: "Bearer Auth Check",
              updatedAt: now,
              draft: createBlankRequestDraft({
                name: "Bearer Auth Check",
                method: "GET",
                url: "{{echoUrl}}/bearer",
                auth: {
                  ...createDefaultAuth(),
                  type: "bearer",
                  bearerToken: "{{apiToken}}",
                },
              }),
            },
            {
              id: createId("req"),
              name: "Submit URL-Encoded Form",
              updatedAt: now,
              draft: createBlankRequestDraft({
                name: "Submit URL-Encoded Form",
                method: "POST",
                url: "{{echoUrl}}/post",
                body: {
                  ...createDefaultBody(),
                  mode: "urlencoded",
                  urlencoded: [
                    createKeyValueRow("app", "Rustman", true),
                    createKeyValueRow("platform", "macos", true),
                  ],
                },
              }),
            },
            {
              id: createId("req"),
              name: "Submit Multipart Form",
              updatedAt: now,
              draft: createBlankRequestDraft({
                name: "Submit Multipart Form",
                method: "POST",
                url: "{{echoUrl}}/post",
                body: {
                  ...createDefaultBody(),
                  mode: "formdata",
                  formdata: [
                    createFormDataRow("title", "Rustman Upload Demo", "text", true),
                    createFormDataRow("tag", "api-testing", "text", true),
                  ],
                },
              }),
            },
            {
              id: createId("req"),
              name: "Inspect Set-Cookie (No Redirect)",
              updatedAt: now,
              draft: createBlankRequestDraft({
                name: "Inspect Set-Cookie (No Redirect)",
                method: "GET",
                url: "{{echoUrl}}/cookies/set?session=rustman_demo&theme=dark",
                params: [
                  createKeyValueRow("session", "rustman_demo", true),
                  createKeyValueRow("theme", "dark", true),
                ],
                settings: {
                  ...createDefaultSettings(),
                  followRedirects: false,
                },
              }),
            },
          ],
          folders: [
            {
              id: createId("fld"),
              name: "Mutations",
              folders: [],
              requests: [
                {
                  id: createId("req"),
                  name: "Patch Post Title",
                  updatedAt: now,
                  draft: createBlankRequestDraft({
                    name: "Patch Post Title",
                    method: "PATCH",
                    url: "{{baseUrl}}/posts/1",
                    headers: [
                      createKeyValueRow("Content-Type", "application/json"),
                    ],
                    body: {
                      ...createDefaultBody(),
                      mode: "raw",
                      rawLanguage: "json",
                      raw: JSON.stringify(
                        { title: "Updated via Rustman" },
                        null,
                        2,
                      ),
                    },
                  }),
                },
                {
                  id: createId("req"),
                  name: "Delete Sample Post",
                  updatedAt: now,
                  draft: createBlankRequestDraft({
                    name: "Delete Sample Post",
                    method: "DELETE",
                    url: "{{baseUrl}}/posts/1",
                  }),
                },
                {
                  id: createId("req"),
                  name: "Script & Tests Demo",
                  updatedAt: now,
                  draft: createBlankRequestDraft({
                    name: "Script & Tests Demo",
                    method: "GET",
                    url: "{{baseUrl}}/posts/1",
                    headers: [createKeyValueRow("Accept", "application/json")],
                    scripts: {
                      preRequest: [
                        'const traceId = pm.variables.replaceIn("{{$guid}}");',
                        'pm.request.headers.upsert({ key: "X-Trace-Id", value: traceId });',
                        'console.log("Prepared request with trace:", traceId);',
                      ].join("\n"),
                      postResponse: [
                        'pm.test("Status code is 200", () => {',
                        "  pm.response.to.have.status(200);",
                        "});",
                        'pm.test("Post contains id and title", () => {',
                        "  const data = pm.response.json();",
                        '  pm.expect(data).to.have.property("id");',
                        '  pm.expect(data).to.have.property("title");',
                        '  console.log("Fetched post:", { id: data.id, title: data.title });',
                        "});",
                      ].join("\n"),
                    },
                  }),
                },
              ],
            },
          ],
        },
      ],
      variables: [createEnvVariable("collectionTag", "starter-v1", true, false)],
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
        createEnvVariable("apiToken", "rustman-demo-token", true, true),
      ],
    },
    {
      id: createId("env"),
      name: "Local Development",
      updatedAt: now,
      variables: [
        createEnvVariable("baseUrl", "http://localhost:3000"),
        createEnvVariable("echoUrl", "http://localhost:8080"),
        createEnvVariable("apiToken", "local-dev-secret", true, true),
      ],
    },
  ];
}
