import { describe, expect, test } from "nsh/test";
import type { Environment, HttpMethod } from "../types/models";
import {
  HTTP_METHODS,
  createBlankRequestDraft,
  createEnvVariable,
  createFormDataRow,
  createKeyValueRow,
} from "../types/models";
import {
  appendQueryParamToUrl,
  applyQueryParamsToUrl,
  buildVariableMap,
  encodeBase64Utf8,
  executeHttpRequest,
  findUnresolvedVariables,
  formatBodyPretty,
  formatByteSize,
  formatDuration,
  formatJsonPretty,
  formatXmlPretty,
  generateCurlCommand,
  interpolateDraft,
  interpolateString,
  mergeCookieHeaderValue,
  minifyJson,
  normalizeRequestUrl,
  parseCookieHeaderString,
  parseCurlCommand,
  parseQueryParamsFromUrl,
  parseSetCookieHeaders,
  serializeCookiesToHeader,
  tokenizeJson,
  upsertCookieRows,
} from "./index";

// ---------------------------------------------------------------------------
// 1. Variable Interpolation (`variables.ts`)
// ---------------------------------------------------------------------------

describe("variables", () => {
  test("buildVariableMap filters disabled and empty keys, trims keys, and preserves empty values", () => {
    const env: Environment = {
      id: "env_1",
      name: "Dev",
      updatedAt: Date.now(),
      variables: [
        createEnvVariable(" baseUrl ", "https://api.example.com", true),
        createEnvVariable("disabledVar", "skip-me", false),
        createEnvVariable("   ", "ignored", true),
        createEnvVariable("emptyVal", "", true),
        createEnvVariable("dup", "first", true),
        createEnvVariable("dup", "second", true),
      ],
    };

    expect(buildVariableMap(null)).toEqual({});
    expect(buildVariableMap(undefined)).toEqual({});
    expect(buildVariableMap(env)).toEqual({
      baseUrl: "https://api.example.com",
      emptyVal: "",
      dup: "second",
    });
  });

  test("interpolateString resolves simple, spaced, nested, diamond, and empty vars while guarding cycles", () => {
    const vars: Record<string, string> = {
      protocol: "https",
      "api.host-1": "api.rustman.dev",
      baseUrl: "{{protocol}}://{{ api.host-1 }}",
      empty: "",
      $token: "tok_123",
      diamond: "{{$token}}-{{$token}}",
      cycA: "{{cycB}}",
      cycB: "{{cycA}}",
      self: "{{self}}",
    };

    expect(interpolateString("{{baseUrl}}/v1/users", vars)).toBe(
      "https://api.rustman.dev/v1/users",
    );
    expect(interpolateString("a-{{empty}}-b", vars)).toBe("a--b");
    expect(interpolateString("{{diamond}}", vars)).toBe("tok_123-tok_123");
    expect(interpolateString("{{missing}}/ok/{{$token}}", vars)).toBe(
      "{{missing}}/ok/tok_123",
    );
    // Cyclic definitions terminate cleanly without hanging
    expect(interpolateString("{{cycA}}", vars)).toContain("{{cyc");
    expect(interpolateString("{{self}}", vars)).toBe("{{self}}");
  });

  test("findUnresolvedVariables returns deduplicated missing names including transitive ones", () => {
    const vars = {
      host: "example.com",
      derived: "https://{{missingHost}}/v1",
      cycA: "{{cycB}}",
      cycB: "{{cycA}}",
    };

    expect(
      findUnresolvedVariables(
        "{{host}}/{{a}}/{{b}}/{{a}}/{{derived}}/{{cycA}}",
        vars,
      ),
    ).toEqual(["a", "b", "missingHost"]);
    expect(findUnresolvedVariables("plain string", vars)).toEqual([]);
  });

  test("interpolateDraft resolves all fields without mutating original and preserves File handles", () => {
    const file = new File(["hello"], "doc.txt", { type: "text/plain" });
    const fileRow = createFormDataRow("{{fileKey}}", "/local/path", "file", true);
    fileRow.file = file;
    fileRow.fileName = "{{fileLabel}}.txt";

    const draft = createBlankRequestDraft({
      method: "POST",
      url: "{{base}}/items",
      params: [createKeyValueRow("{{pKey}}", "{{pVal}}")],
      headers: [createKeyValueRow("X-{{hKey}}", "{{hVal}}")],
      auth: {
        type: "basic",
        bearerToken: "{{tok}}",
        basicUsername: "{{user}}",
        basicPassword: "{{pass}}",
        apiKeyName: "{{akName}}",
        apiKeyValue: "{{akVal}}",
        apiKeyIn: "header",
      },
      body: {
        mode: "formdata",
        rawLanguage: "json",
        raw: '{"id":"{{id}}"}',
        urlencoded: [createKeyValueRow("{{uKey}}", "{{uVal}}")],
        formdata: [
          createFormDataRow("{{fKey}}", "{{fVal}}", "text", true),
          fileRow,
        ],
      },
    });

    const resolved = interpolateDraft(draft, {
      base: "https://api.test",
      pKey: "q",
      pVal: "rust",
      hKey: "Trace",
      hVal: "abc",
      tok: "t1",
      user: "alice",
      pass: "s3cr3t",
      akName: "X-Key",
      akVal: "k1",
      id: "42",
      uKey: "grant",
      uVal: "client",
      fKey: "note",
      fVal: "hi",
      fileKey: "upload",
      fileLabel: "report",
    });

    // Original unchanged
    expect(draft.url).toBe("{{base}}/items");
    expect(draft.headers[0].key).toBe("X-{{hKey}}");

    // Resolved populated
    expect(resolved.url).toBe("https://api.test/items");
    expect(resolved.params[0]).toMatchObject({ key: "q", value: "rust" });
    expect(resolved.headers[0]).toMatchObject({ key: "X-Trace", value: "abc" });
    expect(resolved.auth).toMatchObject({
      bearerToken: "t1",
      basicUsername: "alice",
      basicPassword: "s3cr3t",
      apiKeyName: "X-Key",
      apiKeyValue: "k1",
    });
    expect(resolved.body.raw).toBe('{"id":"42"}');
    expect(resolved.body.urlencoded[0]).toMatchObject({
      key: "grant",
      value: "client",
    });
    expect(resolved.body.formdata[0]).toMatchObject({
      key: "note",
      value: "hi",
    });
    expect(resolved.body.formdata[1].key).toBe("upload");
    expect(resolved.body.formdata[1].fileName).toBe("report.txt");
    expect(resolved.body.formdata[1].file).toBe(file);
  });
});

// ---------------------------------------------------------------------------
// 2. Bidirectional URL <-> Query Params Sync (`url.ts`)
// ---------------------------------------------------------------------------

describe("url", () => {
  test("parseQueryParamsFromUrl handles templates, duplicates, equals in values, malformed %, hash, and disabled rows", () => {
    const disabled = createKeyValueRow("debug", "true", false, "keep me");
    const existingEnabled = createKeyValueRow("q", "old", true, "search query");

    const parsed = parseQueryParamsFromUrl(
      "{{baseUrl}}/search?q=hello+world&token={{api_token}}&expr=a=b=c&tag=1&tag=2&pct=100%25%20ok%2&flag#sec?not=param",
      [existingEnabled, disabled],
    );

    const enabled = parsed.filter((r) => r.enabled);
    const off = parsed.filter((r) => !r.enabled);

    expect(enabled.map((r) => [r.key, r.value])).toEqual([
      ["q", "hello world"],
      ["token", "{{api_token}}"],
      ["expr", "a=b=c"],
      ["tag", "1"],
      ["tag", "2"],
      ["pct", "100% ok%2"],
      ["flag", ""],
    ]);
    // Reused ID & description on matched existing row
    expect(enabled[0].id).toBe(existingEnabled.id);
    expect(enabled[0].description).toBe("search query");
    // Preserved disabled row
    expect(off).toHaveLength(1);
    expect(off[0]).toMatchObject({
      id: disabled.id,
      key: "debug",
      value: "true",
      enabled: false,
      description: "keep me",
    });
  });

  test("applyQueryParamsToUrl preserves {{var}} templates and hash fragments while encoding special chars", () => {
    const rows = [
      createKeyValueRow("token", "{{api_token}}", true),
      createKeyValueRow("q", "a & b + c", true),
      createKeyValueRow("off", "ignored", false),
      createKeyValueRow("{{dynKey}}", "prefix {{v}} #1", true),
    ];

    const built = applyQueryParamsToUrl("{{baseUrl}}/items?old=1#top", rows);
    expect(built).toBe(
      "{{baseUrl}}/items?token={{api_token}}&q=a%20%26%20b%20%2B%20c&{{dynKey}}=prefix%20{{v}}%20%231#top",
    );

    // Bidirectional round-trip
    const reparsed = parseQueryParamsFromUrl(built, rows);
    const active = reparsed.filter((r) => r.enabled);
    expect(active.map((r) => [r.key, r.value])).toEqual([
      ["token", "{{api_token}}"],
      ["q", "a & b + c"],
      ["{{dynKey}}", "prefix {{v}} #1"],
    ]);

    // Removing all enabled params strips `?` but keeps hash
    expect(
      applyQueryParamsToUrl("https://ex.com/a?x=1#frag", [
        createKeyValueRow("x", "1", false),
      ]),
    ).toBe("https://ex.com/a#frag");
  });

  test("appendQueryParamToUrl appends without clobbering existing query or hash", () => {
    expect(appendQueryParamToUrl("https://ex.com/a#h", "k", "v")).toBe(
      "https://ex.com/a?k=v#h",
    );
    expect(appendQueryParamToUrl("https://ex.com/a?x=1#h", "k", "{{v}}")).toBe(
      "https://ex.com/a?x=1&k={{v}}#h",
    );
  });

  test("normalizeRequestUrl chooses http:// for loopback and https:// for external hosts", () => {
    expect(normalizeRequestUrl("   ")).toBe("");
    expect(normalizeRequestUrl("https://api.example.com/v1")).toBe(
      "https://api.example.com/v1",
    );
    expect(normalizeRequestUrl("http://example.com")).toBe("http://example.com");
    expect(normalizeRequestUrl("//cdn.example.com/a.js")).toBe(
      "https://cdn.example.com/a.js",
    );
    expect(normalizeRequestUrl("localhost:3000/api")).toBe(
      "http://localhost:3000/api",
    );
    expect(normalizeRequestUrl("127.0.0.1:8080/health")).toBe(
      "http://127.0.0.1:8080/health",
    );
    expect(normalizeRequestUrl("[::1]:9000/test")).toBe(
      "http://[::1]:9000/test",
    );
    expect(normalizeRequestUrl("api.github.com/users")).toBe(
      "https://api.github.com/users",
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Formatting, JSON Tokenizer & macOS Cookie Parser (`format.ts`)
// ---------------------------------------------------------------------------

describe("format", () => {
  test("formatJsonPretty and minifyJson handle valid and invalid JSON", () => {
    const pretty = formatJsonPretty('{"a":1,"b":[true,null]}', 2);
    expect(pretty.ok).toBe(true);
    if (pretty.ok) {
      expect(pretty.formatted).toBe('{\n  "a": 1,\n  "b": [\n    true,\n    null\n  ]\n}');
      const mini = minifyJson(pretty.formatted);
      expect(mini).toEqual({ ok: true, minified: '{"a":1,"b":[true,null]}' });
    }

    const bad = formatJsonPretty("{invalid");
    expect(bad.ok).toBe(false);
    expect(minifyJson("{invalid").ok).toBe(false);
  });

  test("formatXmlPretty formats declarations, comments, CDATA, quoted > attrs, and inline leaves", () => {
    const rawXml =
      '<?xml version="1.0"?><root><user id="1" expr="a > b"><name>Alice</name><bio></bio><active/><raw><![CDATA[<tag>1</tag>]]></raw><!-- note --></user></root>';
    const formatted = formatXmlPretty(rawXml, 2);
    expect(formatted).toBe(
      [
        '<?xml version="1.0"?>',
        "<root>",
        '  <user id="1" expr="a > b">',
        "    <name>Alice</name>",
        "    <bio></bio>",
        "    <active/>",
        "    <raw><![CDATA[<tag>1</tag>]]></raw>",
        "    <!-- note -->",
        "  </user>",
        "</root>",
      ].join("\n"),
    );
  });

  test("formatBodyPretty detects JSON, XML, HTML, and plain text", () => {
    const jsonRes = formatBodyPretty('{"ok":true}', "application/problem+json");
    expect(jsonRes.language).toBe("json");
    expect(jsonRes.text).toContain('\n  "ok": true\n');

    const xmlRes = formatBodyPretty("<root><a/></root>", "application/xml");
    expect(xmlRes.language).toBe("xml");
    expect(xmlRes.text).toBe("<root>\n  <a/>\n</root>");

    const htmlRes = formatBodyPretty("<html><body>Hi</body></html>", "text/html");
    expect(htmlRes.language).toBe("html");

    const textRes = formatBodyPretty("hello plain text", "text/plain");
    expect(textRes).toEqual({ text: "hello plain text", language: "text" });
  });

  test("tokenizeJson accurately classifies every token type and is 100% lossless", () => {
    const sample = JSON.stringify(
      {
        title: 'Hello "Rustman": \\n',
        count: -42.5e3,
        active: true,
        deleted: false,
        meta: null,
        items: [1, "two"],
      },
      null,
      2,
    );

    const tokens = tokenizeJson(sample);
    expect(tokens.map((t) => t.text).join("")).toBe(sample);

    const keys = tokens.filter((t) => t.type === "key").map((t) => t.text);
    expect(keys).toEqual([
      '"title"',
      '"count"',
      '"active"',
      '"deleted"',
      '"meta"',
      '"items"',
    ]);

    const strings = tokens.filter((t) => t.type === "string").map((t) => t.text);
    expect(strings).toEqual(['"Hello \\"Rustman\\": \\\\n"', '"two"']);

    const numbers = tokens.filter((t) => t.type === "number").map((t) => t.text);
    expect(numbers).toEqual(["-42500", "1"]);

    const bools = tokens.filter((t) => t.type === "boolean").map((t) => t.text);
    expect(bools).toEqual(["true", "false"]);

    const nulls = tokens.filter((t) => t.type === "null").map((t) => t.text);
    expect(nulls).toEqual(["null"]);

    // Edge cases: empty input, scientific notation string, minified JSON, unterminated string
    expect(tokenizeJson("")).toEqual([]);
    const sci = '{"n":-1.25e+10}';
    const sciTokens = tokenizeJson(sci);
    expect(sciTokens.map((t) => t.text).join("")).toBe(sci);
    expect(sciTokens.find((t) => t.type === "number")?.text).toBe("-1.25e+10");

    const partial = '{"broken": "unterminated';
    expect(tokenizeJson(partial).map((t) => t.text).join("")).toBe(partial);
  });

  test("formatByteSize and formatDuration handle edge values cleanly", () => {
    expect(formatByteSize(-5)).toBe("0 B");
    expect(formatByteSize(Number.NaN)).toBe("0 B");
    expect(formatByteSize(512)).toBe("512 B");
    expect(formatByteSize(1536)).toBe("1.5 KB");
    expect(formatByteSize(2 * 1024 * 1024)).toBe("2.00 MB");
    expect(formatByteSize(1.5 * 1024 * 1024 * 1024)).toBe("1.50 GB");

    expect(formatDuration(-1)).toBe("0 ms");
    expect(formatDuration(85)).toBe("85 ms");
    expect(formatDuration(1250)).toBe("1.25 s");
  });

  test("parseSetCookieHeaders handles macOS comma-joined Set-Cookie preserving Expires dates and quoted commas", () => {
    const macJoined = [
      'session=abc==; Path=/; Expires=Mon, 01 Jan 2029 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax, ' +
        'prefs="a=1,b=2;c=3"; Domain=.example.com; Max-Age=3600; Path=/app, ' +
        "expired=old; Expires=Thu, 01-Jan-1970 00:00:01 GMT, " +
        "tags=x,y,z; Path=/, " +
        "theme=dark; SameSite=Strict",
    ];

    const cookies = parseSetCookieHeaders(macJoined);
    expect(cookies).toHaveLength(5);

    expect(cookies[0]).toMatchObject({
      name: "session",
      value: "abc==",
      path: "/",
      expires: "Mon, 01 Jan 2029 00:00:00 GMT",
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
    });

    expect(cookies[1]).toMatchObject({
      name: "prefs",
      value: '"a=1,b=2;c=3"',
      domain: ".example.com",
      maxAge: "3600",
      path: "/app",
      httpOnly: false,
      secure: false,
    });

    expect(cookies[2]).toMatchObject({
      name: "expired",
      value: "old",
      expires: "Thu, 01-Jan-1970 00:00:01 GMT",
    });

    expect(cookies[3]).toMatchObject({
      name: "tags",
      value: "x,y,z",
      path: "/",
    });

    expect(cookies[4]).toMatchObject({
      name: "theme",
      value: "dark",
      sameSite: "Strict",
    });

    const deletedAndFresh = parseSetCookieHeaders([
      "deleted=; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/, fresh=ok; Partitioned",
    ]);
    expect(deletedAndFresh).toHaveLength(2);
    expect(deletedAndFresh[0]).toMatchObject({
      name: "deleted",
      value: "",
      expires: "Thu, 01 Jan 1970 00:00:00 GMT",
      path: "/",
    });
    expect(deletedAndFresh[1]).toMatchObject({ name: "fresh", value: "ok" });
  });
});

// ---------------------------------------------------------------------------
// 4. cURL Import & Export (`curl.ts`)
// ---------------------------------------------------------------------------

describe("curl", () => {
  test("parseCurlCommand parses multiline JSON POST with headers, cookies, UA, auth, redirects, and quotes", () => {
    const cmd = `
      $ curl -sSL -X POST \\
        -H 'Content-Type: application/json' \\
        -H "X-Custom: it's \\"quoted\\"" \\
        -A 'Rustman/1.0' \\
        -b 'sid=123' -b 'theme=dark' \\
        -u 'alice:p:a:s:s' \\
        -m 12.5 \\
        --data-raw '{"msg":"it'\\''s ok","n":1}' \\
        'https://api.example.com/v1/items?page=2&sort=desc'
    `;

    const draft = parseCurlCommand(cmd);
    expect(draft.method).toBe("POST");
    expect(draft.url).toBe("https://api.example.com/v1/items?page=2&sort=desc");
    expect(draft.params.map((p) => [p.key, p.value])).toEqual([
      ["page", "2"],
      ["sort", "desc"],
    ]);
    expect(draft.settings).toEqual({ timeoutMs: 12500, followRedirects: true });
    expect(draft.auth).toMatchObject({
      type: "basic",
      basicUsername: "alice",
      basicPassword: "p:a:s:s",
    });

    const headerMap = new Map(draft.headers.map((h) => [h.key, h.value]));
    expect(headerMap.get("Content-Type")).toBe("application/json");
    expect(headerMap.get("X-Custom")).toBe('it\'s "quoted"');
    expect(headerMap.get("User-Agent")).toBe("Rustman/1.0");
    expect(headerMap.has("Cookie")).toBe(false);
    expect(draft.cookies.map((c) => [c.key, c.value, c.enabled])).toEqual([
      ["sid", "123", true],
      ["theme", "dark", true],
    ]);

    expect(draft.body.mode).toBe("raw");
    expect(draft.body.rawLanguage).toBe("json");
    expect(draft.body.raw).toBe('{"msg":"it\'s ok","n":1}');
  });

  test("parseCurlCommand supports --data-urlencode, -F (text + file), -G, -I, and ANSI-C quotes", () => {
    const urlenc = parseCurlCommand(
      `curl --data-urlencode 'q=hello world' --data-urlencode 'lang=rust' https://api.example.com/search`,
    );
    expect(urlenc.method).toBe("POST");
    expect(urlenc.body.mode).toBe("urlencoded");
    expect(urlenc.body.urlencoded.map((r) => [r.key, r.value])).toEqual([
      ["q", "hello world"],
      ["lang", "rust"],
    ]);
    expect(urlenc.settings.followRedirects).toBe(false);

    const form = parseCurlCommand(
      `curl -F 'title=Report' -F 'file=@/tmp/data.pdf;type=application/pdf;filename=annual.pdf' --form-string 'literal=@not-a-file' https://api.example.com/upload`,
    );
    expect(form.method).toBe("POST");
    expect(form.body.mode).toBe("formdata");
    expect(form.body.formdata).toHaveLength(3);
    expect(form.body.formdata[0]).toMatchObject({
      key: "title",
      value: "Report",
      type: "text",
    });
    expect(form.body.formdata[1]).toMatchObject({
      key: "file",
      value: "/tmp/data.pdf",
      type: "file",
      fileName: "annual.pdf",
    });
    expect(form.body.formdata[2]).toMatchObject({
      key: "literal",
      value: "@not-a-file",
      type: "text",
    });

    const getWithData = parseCurlCommand(
      `curl -G --data-urlencode 'q=hello world' https://api.example.com/items`,
    );
    expect(getWithData.method).toBe("GET");
    expect(getWithData.url).toBe("https://api.example.com/items?q=hello%20world");
    expect(getWithData.body.mode).toBe("none");

    const headReq = parseCurlCommand(`curl -I https://api.example.com/ping`);
    expect(headReq.method).toBe("HEAD");

    const ansiC = parseCurlCommand(
      `curl -d $'line1\\nline2' https://api.example.com/text`,
    );
    expect(ansiC.body.raw).toBe("line1\nline2");
  });

  test("parseCurlCommand throws descriptive errors on empty input, missing URL, or unterminated quotes", () => {
    expect(() => parseCurlCommand("   ")).toThrow("empty");
    expect(() => parseCurlCommand("curl -X POST -H 'A: 1'")).toThrow("No URL");
    expect(() => parseCurlCommand("curl 'https://unterminated")).toThrow(
      "Unterminated",
    );
  });

  test("generateCurlCommand interpolates variables and round-trips through parseCurlCommand", () => {
    const draft = createBlankRequestDraft({
      method: "PATCH",
      url: "{{baseUrl}}/users/{{id}}?active=true",
      params: [createKeyValueRow("active", "true")],
      headers: [createKeyValueRow("X-Request-Id", "{{reqId}}")],
      auth: {
        type: "basic",
        bearerToken: "",
        basicUsername: "admin",
        basicPassword: "it's secret",
        apiKeyName: "X-API-Key",
        apiKeyValue: "",
        apiKeyIn: "header",
      },
      body: {
        mode: "raw",
        rawLanguage: "json",
        raw: '{"name":"{{name}}"}',
        urlencoded: [],
        formdata: [],
      },
      settings: { timeoutMs: 15000, followRedirects: true },
    });

    const curlText = generateCurlCommand(draft, {
      baseUrl: "https://api.example.com",
      id: "7",
      reqId: "req-99",
      name: "Bob O'Neil",
    });

    expect(curlText).toContain("-L");
    expect(curlText).toContain("-X PATCH");
    expect(curlText).toContain("Content-Type: application/json");

    const reparsed = parseCurlCommand(curlText);
    expect(reparsed.method).toBe("PATCH");
    expect(reparsed.url).toBe("https://api.example.com/users/7?active=true");
    expect(reparsed.auth).toMatchObject({
      type: "basic",
      basicUsername: "admin",
      basicPassword: "it's secret",
    });
    expect(reparsed.body.mode).toBe("raw");
    expect(reparsed.body.rawLanguage).toBe("json");
    expect(reparsed.body.raw).toBe('{"name":"Bob O\'Neil"}');
    expect(reparsed.settings).toEqual({
      timeoutMs: 15000,
      followRedirects: true,
    });
  });

  test("generateCurlCommand handles Bearer, API Key (header & query), and omits body on GET/HEAD", () => {
    const getWithBody = createBlankRequestDraft({
      method: "GET",
      url: "https://api.example.com/data",
      auth: {
        type: "apikey",
        bearerToken: "",
        basicUsername: "",
        basicPassword: "",
        apiKeyName: "api_key",
        apiKeyValue: "secret123",
        apiKeyIn: "query",
      },
      body: {
        mode: "raw",
        rawLanguage: "json",
        raw: '{"ignored":true}',
        urlencoded: [],
        formdata: [],
      },
      settings: { timeoutMs: 30000, followRedirects: false },
    });

    const cmd = generateCurlCommand(getWithBody);
    expect(cmd).not.toContain("-L");
    expect(cmd).not.toContain("--data-raw");
    expect(cmd).toContain("https://api.example.com/data?api_key=secret123");
  });

  test("parseCurlCommand handles Chrome DevTools URL-first format, --json, proxy -x, and multiple -d flags", () => {
    const chromeCmd = `curl 'https://api.example.com/graphql' \\
      -H 'accept: application/json' \\
      -H 'content-type: application/json' \\
      --data-raw '{"query":"{ me { id } }"}' \\
      --compressed`;
    const chromeDraft = parseCurlCommand(chromeCmd);
    expect(chromeDraft.method).toBe("POST");
    expect(chromeDraft.url).toBe("https://api.example.com/graphql");
    expect(chromeDraft.body).toMatchObject({
      mode: "raw",
      rawLanguage: "json",
      raw: '{"query":"{ me { id } }"}',
    });

    const jsonFlagDraft = parseCurlCommand(
      `curl -x http://proxy.local:8080 --json '{"a":1}' https://api.example.com/v2`,
    );
    expect(jsonFlagDraft.url).toBe("https://api.example.com/v2");
    expect(jsonFlagDraft.method).toBe("POST");
    expect(jsonFlagDraft.body).toMatchObject({
      mode: "raw",
      rawLanguage: "json",
      raw: '{"a":1}',
    });
    expect(
      jsonFlagDraft.headers.some(
        (h) =>
          h.key.toLowerCase() === "content-type" &&
          h.value === "application/json",
      ),
    ).toBe(true);

    const multiData = parseCurlCommand(
      `curl -d 'a=1' -d 'b=hello+world' https://api.example.com/form`,
    );
    expect(multiData.body.mode).toBe("urlencoded");
    expect(multiData.body.urlencoded.map((r) => [r.key, r.value])).toEqual([
      ["a", "1"],
      ["b", "hello world"],
    ]);
  });

  test("generateCurlCommand round-trips urlencoded and formdata (text + File) requests", () => {
    const encDraft = createBlankRequestDraft({
      method: "POST",
      url: "https://api.example.com/token",
      body: {
        mode: "urlencoded",
        rawLanguage: "json",
        raw: "",
        urlencoded: [
          createKeyValueRow("grant_type", "client_credentials", true),
          createKeyValueRow("scope", "read&write", true),
          createKeyValueRow("disabled", "nope", false),
        ],
        formdata: [],
      },
      settings: { timeoutMs: 30000, followRedirects: true },
    });
    const encParsed = parseCurlCommand(generateCurlCommand(encDraft));
    expect(encParsed.body.mode).toBe("urlencoded");
    expect(encParsed.body.urlencoded.map((r) => [r.key, r.value])).toEqual([
      ["grant_type", "client_credentials"],
      ["scope", "read&write"],
    ]);

    const fileRow = createFormDataRow("avatar", "", "file", true);
    fileRow.file = new File(["img"], "photo.png", { type: "image/png" });
    const fdDraft = createBlankRequestDraft({
      method: "POST",
      url: "https://api.example.com/profile",
      body: {
        mode: "formdata",
        rawLanguage: "json",
        raw: "",
        urlencoded: [],
        formdata: [createFormDataRow("bio", "hello", "text", true), fileRow],
      },
      settings: { timeoutMs: 30000, followRedirects: false },
    });
    const fdParsed = parseCurlCommand(generateCurlCommand(fdDraft));
    expect(fdParsed.body.mode).toBe("formdata");
    expect(fdParsed.body.formdata[0]).toMatchObject({
      key: "bio",
      value: "hello",
      type: "text",
    });
    expect(fdParsed.body.formdata[1]).toMatchObject({
      key: "avatar",
      type: "file",
      fileName: "photo.png",
    });
  });
});

// ---------------------------------------------------------------------------
// 5. HTTP Execution Engine (`http.ts`)
// ---------------------------------------------------------------------------

interface CapturedCall {
  url: string;
  init: RequestInit | undefined;
}

function makeMockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const fetchImpl = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    calls.push({ url, init });
    return await handler(url, init);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

describe("http engine", () => {
  test("validates empty, malformed, and non-HTTP URLs as invalid_url", async () => {
    const emptyRes = await executeHttpRequest(
      createBlankRequestDraft({ url: "   " }),
    );
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) expect(emptyRes.error.kind).toBe("invalid_url");

    const ftpRes = await executeHttpRequest(
      createBlankRequestDraft({ url: "ftp://files.example.com/a.zip" }),
    );
    expect(ftpRes.ok).toBe(false);
    if (!ftpRes.ok) expect(ftpRes.error.kind).toBe("invalid_url");

    const badRes = await executeHttpRequest(
      createBlankRequestDraft({ url: "https://exa mple.com/bad" }),
    );
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.error.kind).toBe("invalid_url");

    const unresolvedHostRes = await executeHttpRequest(
      createBlankRequestDraft({ url: "https://{{missingHost}}/api" }),
    );
    expect(unresolvedHostRes.ok).toBe(false);
    if (!unresolvedHostRes.ok) {
      expect(unresolvedHostRes.error.kind).toBe("invalid_url");
      expect(unresolvedHostRes.error.message).toContain("{{missingHost}}");
    }
  });

  test("executes all 7 HTTP methods and strictly omits body on GET and HEAD", async () => {
    for (const method of HTTP_METHODS) {
      const { fetchImpl, calls } = makeMockFetch(
        () =>
          new Response(method === "HEAD" ? null : '{"ok":true}', {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );

      const draft = createBlankRequestDraft({
        method: method as HttpMethod,
        url: "https://api.example.com/resource",
        body: {
          mode: "raw",
          rawLanguage: "json",
          raw: '{"payload":1}',
          urlencoded: [],
          formdata: [],
        },
      });

      const res = await executeHttpRequest(draft, { fetchImpl });
      expect(res.ok).toBe(true);
      expect(calls).toHaveLength(1);
      expect(calls[0].init?.method).toBe(method);

      if (method === "GET" || method === "HEAD") {
        expect(calls[0].init?.body).toBeUndefined();
      } else {
        expect(calls[0].init?.body).toBe('{"payload":1}');
        const hdrs = calls[0].init?.headers as Headers;
        expect(hdrs.get("content-type")).toBe("application/json");
      }
    }
  });

  test("applies Bearer, UTF-8 safe Basic, API Key (header & query), and respects explicit header overrides", async () => {
    // 1. UTF-8 safe Basic Auth
    const basicMock = makeMockFetch(() => new Response("ok", { status: 200 }));
    const basicDraft = createBlankRequestDraft({
      method: "GET",
      url: "https://api.example.com/secure",
      auth: {
        type: "basic",
        bearerToken: "",
        basicUsername: "{{u}}",
        basicPassword: "{{p}}",
        apiKeyName: "X-API-Key",
        apiKeyValue: "",
        apiKeyIn: "header",
      },
    });
    const basicRes = await executeHttpRequest(basicDraft, {
      variables: { u: "用户", p: "pässwörd🔑" },
      fetchImpl: basicMock.fetchImpl,
    });
    expect(basicRes.ok).toBe(true);
    const authHeader = (basicMock.calls[0].init?.headers as Headers).get(
      "authorization",
    );
    expect(authHeader).toBe(`Basic ${encodeBase64Utf8("用户:pässwörd🔑")}`);
    // Verify Base64 decodes back to exact UTF-8 bytes
    const rawBin = atob(authHeader!.slice("Basic ".length));
    const decodedBytes = new Uint8Array(rawBin.length);
    for (let i = 0; i < rawBin.length; i++) decodedBytes[i] = rawBin.charCodeAt(i);
    expect(new TextDecoder().decode(decodedBytes)).toBe("用户:pässwörd🔑");

    // 2. Bearer Auth
    const bearerMock = makeMockFetch(() => new Response("ok", { status: 200 }));
    await executeHttpRequest(
      createBlankRequestDraft({
        url: "https://api.example.com/me",
        auth: {
          type: "bearer",
          bearerToken: "{{tok}}",
          basicUsername: "",
          basicPassword: "",
          apiKeyName: "",
          apiKeyValue: "",
          apiKeyIn: "header",
        },
      }),
      { variables: { tok: "jwt_abc" }, fetchImpl: bearerMock.fetchImpl },
    );
    expect(
      (bearerMock.calls[0].init?.headers as Headers).get("authorization"),
    ).toBe("Bearer jwt_abc");

    // 3. Explicit Authorization header overrides auth config
    const overrideMock = makeMockFetch(() => new Response("ok", { status: 200 }));
    await executeHttpRequest(
      createBlankRequestDraft({
        url: "https://api.example.com/me",
        headers: [createKeyValueRow("Authorization", "Custom override")],
        auth: {
          type: "bearer",
          bearerToken: "ignored_token",
          basicUsername: "",
          basicPassword: "",
          apiKeyName: "",
          apiKeyValue: "",
          apiKeyIn: "header",
        },
      }),
      { fetchImpl: overrideMock.fetchImpl },
    );
    expect(
      (overrideMock.calls[0].init?.headers as Headers).get("authorization"),
    ).toBe("Custom override");

    // 4. API Key in header
    const apiHeaderMock = makeMockFetch(() => new Response("ok", { status: 200 }));
    await executeHttpRequest(
      createBlankRequestDraft({
        url: "https://api.example.com/data",
        auth: {
          type: "apikey",
          bearerToken: "",
          basicUsername: "",
          basicPassword: "",
          apiKeyName: "X-Api-Key",
          apiKeyValue: "key_999",
          apiKeyIn: "header",
        },
      }),
      { fetchImpl: apiHeaderMock.fetchImpl },
    );
    expect(
      (apiHeaderMock.calls[0].init?.headers as Headers).get("x-api-key"),
    ).toBe("key_999");

    // 5. API Key in query + baseUrl with embedded query + special param encoding
    const apiQueryMock = makeMockFetch(() => new Response("ok", { status: 200 }));
    const queryRes = await executeHttpRequest(
      createBlankRequestDraft({
        url: "{{base}}?q={{q}}",
        params: [createKeyValueRow("q", "{{q}}")],
        auth: {
          type: "apikey",
          bearerToken: "",
          basicUsername: "",
          basicPassword: "",
          apiKeyName: "api_key",
          apiKeyValue: "{{key}}",
          apiKeyIn: "query",
        },
      }),
      {
        variables: {
          base: "https://api.example.com/v1?ver=2",
          q: "a&b",
          key: "sec_1",
        },
        fetchImpl: apiQueryMock.fetchImpl,
      },
    );
    expect(queryRes.ok).toBe(true);
    expect(apiQueryMock.calls[0].url).toBe(
      "https://api.example.com/v1?ver=2&q=a%26b&api_key=sec_1",
    );
  });

  test("handles raw Content-Type defaults, URLSearchParams, and FormData (text + File)", async () => {
    // Raw XML default Content-Type vs explicit override
    const xmlMock = makeMockFetch(() => new Response("ok", { status: 200 }));
    await executeHttpRequest(
      createBlankRequestDraft({
        method: "POST",
        url: "https://api.example.com/xml",
        body: {
          mode: "raw",
          rawLanguage: "xml",
          raw: "<a/>",
          urlencoded: [],
          formdata: [],
        },
      }),
      { fetchImpl: xmlMock.fetchImpl },
    );
    expect((xmlMock.calls[0].init?.headers as Headers).get("content-type")).toBe(
      "application/xml",
    );

    const customCtMock = makeMockFetch(() => new Response("ok", { status: 200 }));
    await executeHttpRequest(
      createBlankRequestDraft({
        method: "POST",
        url: "https://api.example.com/json",
        headers: [createKeyValueRow("Content-Type", "application/merge-patch+json")],
        body: {
          mode: "raw",
          rawLanguage: "json",
          raw: '{"a":1}',
          urlencoded: [],
          formdata: [],
        },
      }),
      { fetchImpl: customCtMock.fetchImpl },
    );
    expect(
      (customCtMock.calls[0].init?.headers as Headers).get("content-type"),
    ).toBe("application/merge-patch+json");

    // urlencoded via URLSearchParams
    const urlencMock = makeMockFetch(() => new Response("ok", { status: 200 }));
    await executeHttpRequest(
      createBlankRequestDraft({
        method: "POST",
        url: "https://api.example.com/login",
        body: {
          mode: "urlencoded",
          rawLanguage: "json",
          raw: "",
          urlencoded: [
            createKeyValueRow("user", "alice", true),
            createKeyValueRow("skip", "no", false),
            createKeyValueRow("scope", "read write", true),
          ],
          formdata: [],
        },
      }),
      { fetchImpl: urlencMock.fetchImpl },
    );
    const encBody = urlencMock.calls[0].init?.body;
    expect(encBody instanceof URLSearchParams).toBe(true);
    expect((encBody as URLSearchParams).toString()).toBe(
      "user=alice&scope=read+write",
    );

    // formdata via FormData (text + File) with NO manual Content-Type header
    const fdMock = makeMockFetch(() => new Response("ok", { status: 201 }));
    const attachment = new File(["binary-content"], "hello.txt", {
      type: "text/plain",
    });
    const fileRow = createFormDataRow("doc", "", "file", true);
    fileRow.file = attachment;
    fileRow.fileName = "renamed.txt";

    await executeHttpRequest(
      createBlankRequestDraft({
        method: "POST",
        url: "https://api.example.com/upload",
        body: {
          mode: "formdata",
          rawLanguage: "json",
          raw: "",
          urlencoded: [],
          formdata: [
            createFormDataRow("title", "{{t}}", "text", true),
            createFormDataRow("ignored", "x", "text", false),
            fileRow,
          ],
        },
      }),
      { variables: { t: "Quarterly" }, fetchImpl: fdMock.fetchImpl },
    );
    const fdBody = fdMock.calls[0].init?.body;
    expect(fdBody instanceof FormData).toBe(true);
    const fd = fdBody as FormData;
    expect(fd.get("title")).toBe("Quarterly");
    expect(fd.get("ignored")).toBeNull();
    const sentFile = fd.get("doc");
    expect(sentFile instanceof File).toBe(true);
    expect((sentFile as File).name).toBe("renamed.txt");
    expect((fdMock.calls[0].init?.headers as Headers).has("content-type")).toBe(
      false,
    );
  });

  test("honors followRedirects setting ('follow' vs 'manual')", async () => {
    const mock = makeMockFetch(
      () =>
        new Response("", {
          status: 302,
          headers: { location: "https://api.example.com/new" },
        }),
    );

    const manualRes = await executeHttpRequest(
      createBlankRequestDraft({
        url: "https://api.example.com/old",
        settings: { timeoutMs: 5000, followRedirects: false },
      }),
      { fetchImpl: mock.fetchImpl },
    );
    expect(manualRes.ok).toBe(true);
    expect(mock.calls[0].init?.redirect).toBe("manual");
    if (manualRes.ok) {
      expect(manualRes.response.status).toBe(302);
      expect(manualRes.response.statusText).toBe("Found");
    }

    await executeHttpRequest(
      createBlankRequestDraft({
        url: "https://api.example.com/old",
        settings: { timeoutMs: 5000, followRedirects: true },
      }),
      { fetchImpl: mock.fetchImpl },
    );
    expect(mock.calls[1].init?.redirect).toBe("follow");
  });

  test("distinguishes user cancellation vs timeout via AbortSignal.any and AbortSignal.timeout", async () => {
    // 1. Pre-aborted signal returns immediately without calling fetch
    const preCtrl = new AbortController();
    preCtrl.abort();
    const preMock = makeMockFetch(() => new Response("ok"));
    const preRes = await executeHttpRequest(
      createBlankRequestDraft({ url: "https://api.example.com/never" }),
      { signal: preCtrl.signal, fetchImpl: preMock.fetchImpl },
    );
    expect(preRes.ok).toBe(false);
    expect(preMock.calls).toHaveLength(0);
    if (!preRes.ok) expect(preRes.error.kind).toBe("aborted");

    // Helper fetch that respects AbortSignal
    const hangingFetch = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(sig.reason ?? new DOMException("Aborted", "AbortError"));
          return;
        }
        sig?.addEventListener("abort", () => {
          reject(sig.reason ?? new DOMException("Aborted", "AbortError"));
        });
      })) as typeof fetch;

    // 2. In-flight user cancellation -> kind: "aborted"
    const userCtrl = new AbortController();
    setTimeout(() => userCtrl.abort(), 15);
    const cancelRes = await executeHttpRequest(
      createBlankRequestDraft({
        url: "https://api.example.com/slow",
        settings: { timeoutMs: 5000, followRedirects: true },
      }),
      { signal: userCtrl.signal, fetchImpl: hangingFetch },
    );
    expect(cancelRes.ok).toBe(false);
    if (!cancelRes.ok) {
      expect(cancelRes.error.kind).toBe("aborted");
    }

    // 3. In-flight timeout -> kind: "timeout"
    const timeoutCtrl = new AbortController();
    const timeoutRes = await executeHttpRequest(
      createBlankRequestDraft({
        url: "https://api.example.com/hang",
        settings: { timeoutMs: 35, followRedirects: true },
      }),
      { signal: timeoutCtrl.signal, fetchImpl: hangingFetch },
    );
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) {
      expect(timeoutRes.error.kind).toBe("timeout");
      expect(timeoutRes.error.message).toContain("35 ms");
      expect(timeoutRes.error.elapsedMs).toBeGreaterThanOrEqual(0);
    }

    // 4. Network error -> kind: "network"
    const netErrFetch = (async () => {
      throw new TypeError("DNS lookup failed");
    }) as typeof fetch;
    const netRes = await executeHttpRequest(
      createBlankRequestDraft({ url: "https://api.example.com/down" }),
      { fetchImpl: netErrFetch },
    );
    expect(netRes.ok).toBe(false);
    if (!netRes.ok) {
      expect(netRes.error.kind).toBe("network");
      expect(netRes.error.message).toContain("DNS lookup failed");
    }
  });

  test("measures UTF-8 sizeBytes accurately and parses comma-joined Set-Cookie response headers", async () => {
    const utf8Body = '{"greeting":"你好🚀"}';
    const expectedBytes = new TextEncoder().encode(utf8Body).byteLength;

    const mockHeaders = new Headers({
      "content-type": "application/json; charset=utf-8",
      "x-powered-by": "rustman",
    });
    // Simulate macOS NSURLSession comma-joined Set-Cookie
    mockHeaders.append(
      "set-cookie",
      "sid=abc123; Expires=Mon, 01 Jan 2029 00:00:00 GMT; Path=/; HttpOnly, theme=dark; Secure",
    );

    const { fetchImpl } = makeMockFetch(
      () => new Response(utf8Body, { status: 200, headers: mockHeaders }),
    );

    const res = await executeHttpRequest(
      createBlankRequestDraft({ url: "https://api.example.com/utf8" }),
      { fetchImpl },
    );

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.response.status).toBe(200);
      expect(res.response.bodyText).toBe(utf8Body);
      expect(res.response.sizeBytes).toBe(expectedBytes);
      expect(res.response.sizeBytes).toBeGreaterThan(utf8Body.length);
      expect(res.response.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(res.response.cookies).toHaveLength(2);
      expect(res.response.cookies[0]).toMatchObject({
        name: "sid",
        value: "abc123",
        expires: "Mon, 01 Jan 2029 00:00:00 GMT",
        httpOnly: true,
      });
      expect(res.response.cookies[1]).toMatchObject({
        name: "theme",
        value: "dark",
        secure: true,
      });
    }
  });

  test("omits AbortSignal when timeoutMs is 0 and no user signal is passed, and uses globalThis.fetch by default", async () => {
    const origFetch = globalThis.fetch;
    let capturedSignal: AbortSignal | null | undefined = null;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      capturedSignal = init?.signal;
      return new Response("pong", { status: 200 });
    }) as typeof fetch;

    try {
      const res = await executeHttpRequest(
        createBlankRequestDraft({
          url: "localhost:3000/ping",
          settings: { timeoutMs: 0, followRedirects: true },
        }),
      );
      expect(res.ok).toBe(true);
      expect(res.resolvedUrl).toBe("http://localhost:3000/ping");
      expect(capturedSignal).toBeUndefined();
      if (res.ok) {
        expect(res.response.bodyText).toBe("pong");
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("request cookies: parse, serialize, merge, interpolate, execute over HTTP, and cURL round-trip", async () => {
    // 1. Cookie header parsing & serialization helpers
    const parsed = parseCookieHeaderString(
      'Cookie: sid=abc==; theme=dark; quoted="a;b"; empty=',
    );
    expect(parsed.map((c) => [c.key, c.value, c.enabled])).toEqual([
      ["sid", "abc==", true],
      ["theme", "dark", true],
      ["quoted", '"a;b"', true],
      ["empty", "", true],
    ]);

    const serialized = serializeCookiesToHeader([
      createKeyValueRow("sid", "abc==", true),
      createKeyValueRow("skip", "1", false),
      createKeyValueRow("theme", "dark", true),
    ]);
    expect(serialized).toBe("sid=abc==; theme=dark");

    // Merge overrides duplicate name while keeping order
    expect(
      mergeCookieHeaderValue("a=1; sid=old; b=2", [
        createKeyValueRow("sid", "new", true),
        createKeyValueRow("c", "3", true),
        createKeyValueRow("off", "0", false),
      ]),
    ).toBe("a=1; sid=new; b=2; c=3");

    // Upsert updates existing cookie by name and appends new ones
    const upserted = upsertCookieRows(
      [createKeyValueRow("sid", "old", true)],
      [
        createKeyValueRow("sid", "fresh", true),
        createKeyValueRow("lang", "zh", true),
      ],
    );
    expect(upserted.map((c) => [c.key, c.value])).toEqual([
      ["sid", "fresh"],
      ["lang", "zh"],
    ]);

    // 2. Variable interpolation in draft.cookies
    const draft = createBlankRequestDraft({
      method: "GET",
      url: "https://api.example.com/profile",
      headers: [createKeyValueRow("Cookie", "manual=1; sid=stale", true)],
      cookies: [
        createKeyValueRow("sid", "{{sessionId}}", true),
        createKeyValueRow("disabled", "nope", false),
        createKeyValueRow("locale", "{{lang}}", true),
      ],
    });
    const interpolated = interpolateDraft(draft, {
      sessionId: "tok_999",
      lang: "en-US",
    });
    expect(interpolated.cookies.map((c) => [c.key, c.value])).toEqual([
      ["sid", "tok_999"],
      ["disabled", "nope"],
      ["locale", "en-US"],
    ]);

    // 3. executeHttpRequest sends merged Cookie header and captures it in sentRequest
    const { calls, fetchImpl } = makeMockFetch(
      () => new Response('{"ok":true}', { status: 200 }),
    );
    const res = await executeHttpRequest(draft, {
      variables: { sessionId: "tok_999", lang: "en-US" },
      fetchImpl,
    });
    expect(res.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const sentHeaders = new Headers(calls[0].init?.headers);
    expect(sentHeaders.get("cookie")).toBe("manual=1; sid=tok_999; locale=en-US");
    if (res.ok) {
      expect(
        res.sentRequest.headers.find((h) => h.name.toLowerCase() === "cookie")
          ?.value,
      ).toBe("manual=1; sid=tok_999; locale=en-US");
    }

    // 4. cURL export -> import round-trip preserves cookies cleanly
    const cookieOnlyDraft = createBlankRequestDraft({
      method: "GET",
      url: "https://api.example.com/me",
      cookies: [
        createKeyValueRow("sid", "{{sessionId}}", true),
        createKeyValueRow("theme", "dark", true),
      ],
    });
    const exportedCurl = generateCurlCommand(cookieOnlyDraft, {
      sessionId: "tok_999",
    });
    expect(exportedCurl).toContain("-b 'sid=tok_999; theme=dark'");
    const reimported = parseCurlCommand(exportedCurl);
    expect(reimported.headers.some((h) => h.key.toLowerCase() === "cookie")).toBe(
      false,
    );
    expect(reimported.cookies.map((c) => [c.key, c.value])).toEqual([
      ["sid", "tok_999"],
      ["theme", "dark"],
    ]);

    // Parsing -H 'Cookie: ...' also populates draft.cookies
    const fromHeaderCurl = parseCurlCommand(
      `curl -H 'Cookie: a=1; b=2==' -H 'Accept: application/json' https://api.example.com/test`,
    );
    expect(fromHeaderCurl.headers.map((h) => h.key)).toEqual(["Accept"]);
    expect(fromHeaderCurl.cookies.map((c) => [c.key, c.value])).toEqual([
      ["a", "1"],
      ["b", "2=="],
    ]);
  });
});
