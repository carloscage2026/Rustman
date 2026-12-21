import { describe, expect, test } from "nsh/test";
import type { HttpRequestInit, HttpResponseOut } from "rustman/native";
import { exportPostmanCollectionV21, importPostmanCollectionV21 } from "../storage/postman";
import type { AuthConfig, Collection, CollectionFolder } from "../types/models";
import {
  createBlankRequestDraft,
  createDefaultAuth,
  createDefaultAwsV4Auth,
  createDefaultHawkAuth,
  createDefaultJwtAuth,
  createDefaultOAuth1Auth,
  createDefaultOAuth2Auth,
} from "../types/models";
import { applyAuth, resolveEffectiveAuth } from "./auth";
import { generateCurlCommand, parseCurlCommand } from "./curl";
import { executeHttpRequest } from "./http";
import { createExecutionContext, prepareRequestExecution } from "./requestExecution";
import { executeRequestWithScripts } from "./scriptRunner";
import { createNativeFetch } from "./transport";

function recordingFetch() {
  const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    seen.push({ url: String(url), headers, body: typeof init?.body === "string" ? init.body : String(init?.body ?? "") });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { seen, impl };
}

function folder(id: string, auth?: AuthConfig, folders: CollectionFolder[] = []): CollectionFolder {
  return { id, name: id, folders, requests: [], ...(auth ? { auth } : {}) };
}

const bearer = (token: string): AuthConfig => ({ ...createDefaultAuth("bearer"), bearerToken: token });

describe("auth inheritance", () => {
  test("inherit uses the nearest folder, then the collection; none stops it", () => {
    const outer = folder("outer", bearer("outer-token"));
    const inner = folder("inner");
    const col: Collection = {
      id: "c",
      name: "Shop",
      folders: [outer],
      requests: [],
      auth: bearer("col-token"),
      createdAt: 0,
      updatedAt: 0,
    };
    const inherit = createDefaultAuth("inherit");
    expect(resolveEffectiveAuth(inherit, { collection: col, ancestorFolders: [outer, inner] }).auth.bearerToken).toBe("outer-token");
    expect(resolveEffectiveAuth(inherit, { collection: col, ancestorFolders: [inner] }).source).toEqual({
      kind: "collection",
      name: "Shop",
      id: "c",
    });
    const stopper = folder("stop", createDefaultAuth("none"));
    expect(resolveEffectiveAuth(inherit, { collection: col, ancestorFolders: [stopper, inner] }).auth.type).toBe("none");
    expect(resolveEffectiveAuth(bearer("own"), { collection: col, ancestorFolders: [outer] }).auth.bearerToken).toBe("own");
    expect(resolveEffectiveAuth(inherit, { collection: null, ancestorFolders: [] }).source.kind).toBe("none");
  });

  test("requests set to inherit send the collection's auth, with its variables resolved", async () => {
    const col: Collection = {
      id: "c",
      name: "Shop",
      folders: [],
      requests: [
        {
          id: "r",
          name: "List",
          updatedAt: 0,
          draft: createBlankRequestDraft({ url: "https://api.test/items", auth: createDefaultAuth("inherit") }),
        },
      ],
      auth: bearer("{{token}}"),
      variables: [{ id: "v", key: "token", value: "col-secret", enabled: true, secret: true }],
      createdAt: 0,
      updatedAt: 0,
    };
    const prepared = prepareRequestExecution({
      collections: [col],
      link: { collectionId: "c", folderId: null, requestId: "r" },
      draft: col.requests[0].draft,
      requestScopeId: "r",
      context: createExecutionContext(),
    });
    expect(prepared.authSource.kind).toBe("collection");
    const { seen, impl } = recordingFetch();
    await executeRequestWithScripts({ ...prepared.options, fetchImpl: impl });
    expect(seen[0].headers.authorization).toBe("Bearer col-secret");
  });
});

describe("applying auth", () => {
  test("OAuth 2.0 tokens come from the runtime and JWTs are signed natively", async () => {
    const oauth2: AuthConfig = { ...createDefaultAuth("oauth2"), oauth2: { ...createDefaultOAuth2Auth(), headerPrefix: "Token" } };
    const applied = await applyAuth(oauth2, { oauth2Token: async () => ({ accessToken: "at-1" }) });
    expect(applied.headers).toEqual([{ name: "Authorization", value: "Token at-1" }]);
    await expect(applyAuth(oauth2)).rejects.toThrow(/no access token/);

    const inQuery: AuthConfig = {
      ...createDefaultAuth("oauth2"),
      oauth2: { ...createDefaultOAuth2Auth(), addTokenTo: "query", queryParamName: "access_token", accessToken: "pasted" },
    };
    expect((await applyAuth(inQuery)).query).toEqual([{ key: "access_token", value: "pasted" }]);

    const jwt: AuthConfig = {
      ...createDefaultAuth("jwt"),
      jwt: { ...createDefaultJwtAuth(), algorithm: "HS256", secret: "s3cret", payload: '{"sub":"7"}' },
    };
    const header = (await applyAuth(jwt)).headers[0].value;
    expect(header.startsWith("Bearer eyJ")).toBe(true);
    const claims = JSON.parse(atob(header.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    expect(claims.sub).toBe("7");
    expect(typeof claims.iat).toBe("number");

    const broken: AuthConfig = { ...jwt, jwt: { ...jwt.jwt!, algorithm: "RS256", privateKey: "nope" } };
    await expect(applyAuth(broken)).rejects.toThrow(/Invalid RSA private key/);
  });

  test("the system stack gets SigV4, Hawk and OAuth 1.0 signed up front; Digest needs the engine", async () => {
    const run = async (auth: AuthConfig, init?: Partial<Parameters<typeof createBlankRequestDraft>[0]>) => {
      const { seen, impl } = recordingFetch();
      const result = await executeHttpRequest(
        createBlankRequestDraft({ method: "POST", url: "https://api.test/v1/items?b=2&a=1", auth, ...init }),
        { fetchImpl: impl },
      );
      return { result, seen };
    };

    const aws = await run({ ...createDefaultAuth("awsv4"), awsv4: { ...createDefaultAwsV4Auth(), accessKey: "AKID", secretKey: "sk", region: "eu-west-1", service: "execute-api" } }, {
      body: { mode: "raw", rawLanguage: "json", raw: '{"x":1}', urlencoded: [], formdata: [] },
    });
    expect(aws.result.ok).toBe(true);
    expect(aws.seen[0].headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/eu-west-1\/execute-api\/aws4_request, SignedHeaders=.*host.*x-amz-date/);
    expect(aws.seen[0].headers["x-amz-date"]).toMatch(/^\d{8}T\d{6}Z$/);

    const hawk = await run({ ...createDefaultAuth("hawk"), hawk: { ...createDefaultHawkAuth(), id: "id1", key: "k1" } });
    expect(hawk.seen[0].headers.authorization).toMatch(/^Hawk id="id1", ts="\d+", nonce="[0-9a-f]+", mac="/);

    const oauth1 = await run({
      ...createDefaultAuth("oauth1"),
      oauth1: { ...createDefaultOAuth1Auth(), consumerKey: "ck", consumerSecret: "cs", addParamsTo: "query" },
    });
    expect(oauth1.seen[0].url).toContain("oauth_consumer_key=ck");
    expect(oauth1.seen[0].url).toContain("oauth_signature=");

    const digest = await run({ ...createDefaultAuth("digest"), digest: { username: "u", password: "p" } });
    expect(digest.result.ok).toBe(false);
    expect(digest.result.ok ? "" : digest.result.error.message).toMatch(/needs Rustman's HTTP engine/);
  });

  test("the native engine receives request-dependent auth to sign per hop", async () => {
    const calls: HttpRequestInit[] = [];
    const bridge = {
      async execute(init: HttpRequestInit): Promise<HttpResponseOut> {
        calls.push(init);
        return {
          status: 200,
          statusText: "OK",
          url: init.url,
          redirected: false,
          redirects: [],
          httpVersion: "HTTP/1.1",
          headers: [],
          body: new Uint8Array(0),
          wireBytes: 0,
          timings: { ttfbMs: 1, downloadMs: 0, totalMs: 1, reusedConnection: true },
        };
      },
      cancel: () => true,
    };
    await executeHttpRequest(
      createBlankRequestDraft({ url: "https://api.test/secure", auth: { ...createDefaultAuth("digest"), digest: { username: "{{user}}", password: "pw" } } }),
      { fetchImpl: createNativeFetch(bridge), variables: { user: "alice" } },
    );
    expect(JSON.parse(calls[0].authJson ?? "{}")).toEqual({ type: "digest", username: "alice", password: "pw" });
  });
});

describe("cURL auth", () => {
  test("imports --digest, --aws-sigv4 and --oauth2-bearer, wherever the flags appear", () => {
    const digest = parseCurlCommand("curl --digest -u alice:pw https://api.test/a");
    expect(digest.auth.type).toBe("digest");
    expect(digest.auth.digest).toEqual({ username: "alice", password: "pw" });

    const aws = parseCurlCommand(`curl --aws-sigv4 "aws:amz:eu-west-1:s3" -u AKID:SECRET https://bucket.s3.amazonaws.com/key`);
    expect(aws.url).toBe("https://bucket.s3.amazonaws.com/key");
    expect(aws.auth.awsv4).toMatchObject({ accessKey: "AKID", secretKey: "SECRET", region: "eu-west-1", service: "s3" });

    const bearerFlag = parseCurlCommand("curl --oauth2-bearer tok123 https://api.test/me");
    expect(bearerFlag.url).toBe("https://api.test/me");
    expect(bearerFlag.auth).toMatchObject({ type: "bearer", bearerToken: "tok123" });
  });

  test("exports Digest and SigV4 as curl flags and notes auth it cannot carry", () => {
    const digest = generateCurlCommand(
      createBlankRequestDraft({ url: "https://api.test/a", auth: { ...createDefaultAuth("digest"), digest: { username: "u", password: "p" } } }),
    );
    expect(digest).toContain("--digest");
    expect(digest).toContain("-u 'u:p'");
    const hawk = generateCurlCommand(createBlankRequestDraft({ url: "https://api.test/a", auth: createDefaultAuth("hawk") }));
    expect(hawk.startsWith("# Hawk auth is signed per request")).toBe(true);
  });
});

describe("Postman auth round trip", () => {
  test("every supported type survives export and import", () => {
    const types: AuthConfig[] = [
      bearer("b"),
      { ...createDefaultAuth("digest"), digest: { username: "du", password: "dp" } },
      { ...createDefaultAuth("awsv4"), awsv4: { ...createDefaultAwsV4Auth(), accessKey: "a", secretKey: "s", sessionToken: "t", region: "ap-east-1", service: "s3" } },
      { ...createDefaultAuth("hawk"), hawk: { ...createDefaultHawkAuth(), id: "i", key: "k", algorithm: "sha1", ext: "e", includePayloadHash: true } },
      { ...createDefaultAuth("oauth1"), oauth1: { ...createDefaultOAuth1Auth(), consumerKey: "ck", consumerSecret: "cs", signatureMethod: "HMAC-SHA256", realm: "r", addParamsTo: "body" } },
      {
        ...createDefaultAuth("oauth2"),
        oauth2: {
          ...createDefaultOAuth2Auth(),
          grantType: "client_credentials",
          accessTokenUrl: "https://idp.test/token",
          clientId: "cid",
          clientSecret: "sec",
          scope: "read",
          clientAuth: "body",
          extraTokenParams: "audience=api",
        },
      },
      { ...createDefaultAuth("jwt"), jwt: { ...createDefaultJwtAuth(), algorithm: "ES256", privateKey: "PEM", payload: '{"a":1}', addTo: "query", queryParamName: "jwt" } },
      createDefaultAuth("inherit"),
      createDefaultAuth("none"),
    ];
    const col: Collection = {
      id: "c",
      name: "Auth",
      folders: [{ id: "f", name: "F", folders: [], requests: [], auth: bearer("folder") }],
      requests: types.map((auth, i) => ({
        id: `r${i}`,
        name: `R${i}`,
        updatedAt: 0,
        draft: createBlankRequestDraft({ name: `R${i}`, url: "https://api.test", auth }),
      })),
      auth: { ...createDefaultAuth("apikey"), apiKeyName: "X-Key", apiKeyValue: "v" },
      createdAt: 0,
      updatedAt: 0,
    };
    const back = importPostmanCollectionV21(exportPostmanCollectionV21(col)).collection;
    expect(back.auth).toMatchObject({ type: "apikey", apiKeyName: "X-Key", apiKeyValue: "v" });
    expect(back.folders[0].auth?.bearerToken).toBe("folder");
    back.requests.forEach((req, i) => {
      const original = types[i];
      expect(req.draft.auth.type).toBe(original.type);
      for (const key of ["digest", "awsv4", "hawk", "oauth1", "oauth2", "jwt"] as const) {
        if (original[key]) expect(req.draft.auth[key]).toEqual(original[key]);
      }
    });
  });
});
