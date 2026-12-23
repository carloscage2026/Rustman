import type {
  FormDataRow,
  HttpMethod,
  KeyValueRow,
  RawBodyLanguage,
  RequestDraft,
} from "../types/models";
import {
  HTTP_METHODS,
  createBlankRequestDraft,
  createDefaultAwsV4Auth,
  createFormDataRow,
  createKeyValueRow,
} from "../types/models";
import {
  mergeCookieHeaderValue,
  parseCookieHeaderString,
  upsertCookieRows,
} from "./format";
import {
  appendQueryParamToUrl,
  applyPathVariables,
  applyQueryParamsToUrl,
  parseQueryParamsFromUrl,
} from "./url";
import { interpolateDraft, interpolateString } from "./variables";

const VALID_METHODS = new Set<string>(HTTP_METHODS);

const SHORT_VALUE_FLAGS = new Set<string>([
  "X",
  "H",
  "d",
  "F",
  "u",
  "A",
  "b",
  "e",
  "m",
  "o",
  "x",
  "w",
  "c",
  "D",
  "T",
  "E",
  "K",
  "r",
  "U",
  "y",
  "Y",
  "z",
]);

const SHORT_BOOL_FLAGS = new Set<string>([
  "s",
  "S",
  "L",
  "I",
  "G",
  "v",
  "i",
  "k",
  "f",
  "g",
  "n",
  "N",
  "O",
  "0",
  "4",
  "6",
  "q",
  "R",
  "B",
  "j",
  "J",
  "l",
]);

const IGNORED_LONG_VALUE_FLAGS = new Set<string>([
  "--output",
  "--proxy",
  "--proxy-user",
  "--connect-timeout",
  "--retry",
  "--retry-delay",
  "--retry-max-time",
  "--cacert",
  "--capath",
  "--cert",
  "--key",
  "--resolve",
  "--interface",
  "--max-redirs",
  "--write-out",
  "--cookie-jar",
  "--dump-header",
  "--upload-file",
  "--config",
  "--range",
  "--limit-rate",
  "--ciphers",
  "--tls-max",
  "--doh-url",
]);

const RAW_LANGUAGE_CONTENT_TYPES: Record<RawBodyLanguage, string> = {
  json: "application/json",
  xml: "application/xml",
  html: "text/html",
  text: "text/plain",
};

/**
 * Tokenizes a POSIX / cURL command line supporting single quotes, double quotes,
 * ANSI-C `$'...'` quotes, backslash escapes, and `\` / `^` line continuations.
 */
function tokenizeShellCommand(input: string): string[] {
  const tokens: string[] = [];
  const len = input.length;
  let i = 0;
  let current = "";
  let hasToken = false;

  const flush = () => {
    if (hasToken) {
      tokens.push(current);
      current = "";
      hasToken = false;
    }
  };

  while (i < len) {
    const ch = input[i];

    // Whitespace outside quotes
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      flush();
      i += 1;
      continue;
    }

    // Backslash escape or line continuation outside quotes
    if (ch === "\\") {
      if (i + 1 < len && input[i + 1] === "\n") {
        i += 2;
        continue;
      }
      if (i + 2 < len && input[i + 1] === "\r" && input[i + 2] === "\n") {
        i += 3;
        continue;
      }
      if (i + 1 < len) {
        current += input[i + 1];
        hasToken = true;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    // Windows cmd.exe caret line continuation (`^\n` or `^\r\n`)
    if (ch === "^") {
      if (i + 1 < len && input[i + 1] === "\n") {
        i += 2;
        continue;
      }
      if (i + 2 < len && input[i + 1] === "\r" && input[i + 2] === "\n") {
        i += 3;
        continue;
      }
    }

    // ANSI-C quoting: $'...'
    if (ch === "$" && i + 1 < len && input[i + 1] === "'") {
      hasToken = true;
      i += 2;
      let closed = false;
      while (i < len) {
        const c = input[i];
        if (c === "'") {
          closed = true;
          i += 1;
          break;
        }
        if (c === "\\" && i + 1 < len) {
          const next = input[i + 1];
          switch (next) {
            case "'":
            case '"':
            case "\\":
              current += next;
              i += 2;
              break;
            case "n":
              current += "\n";
              i += 2;
              break;
            case "r":
              current += "\r";
              i += 2;
              break;
            case "t":
              current += "\t";
              i += 2;
              break;
            case "b":
              current += "\b";
              i += 2;
              break;
            case "f":
              current += "\f";
              i += 2;
              break;
            case "x": {
              const hex = input.slice(i + 2, i + 4);
              if (/^[0-9a-fA-F]{2}$/.test(hex)) {
                current += String.fromCharCode(parseInt(hex, 16));
                i += 4;
              } else {
                current += "\\x";
                i += 2;
              }
              break;
            }
            case "u": {
              const hex = input.slice(i + 2, i + 6);
              if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                current += String.fromCharCode(parseInt(hex, 16));
                i += 6;
              } else {
                current += "\\u";
                i += 2;
              }
              break;
            }
            default:
              current += next;
              i += 2;
              break;
          }
          continue;
        }
        current += c;
        i += 1;
      }
      if (!closed) {
        throw new Error("Unterminated ANSI-C quote in cURL command");
      }
      continue;
    }

    // Single-quoted string
    if (ch === "'") {
      hasToken = true;
      i += 1;
      let closed = false;
      while (i < len) {
        if (input[i] === "'") {
          closed = true;
          i += 1;
          break;
        }
        current += input[i];
        i += 1;
      }
      if (!closed) {
        throw new Error("Unterminated single quote in cURL command");
      }
      continue;
    }

    // Double-quoted string
    if (ch === '"') {
      hasToken = true;
      i += 1;
      let closed = false;
      while (i < len) {
        const c = input[i];
        if (c === '"') {
          closed = true;
          i += 1;
          break;
        }
        if (c === "\\" && i + 1 < len) {
          const next = input[i + 1];
          if (next === "\n") {
            i += 2;
            continue;
          }
          if (next === "\r" && i + 2 < len && input[i + 2] === "\n") {
            i += 3;
            continue;
          }
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            current += next;
            i += 2;
            continue;
          }
          current += "\\" + next;
          i += 2;
          continue;
        }
        current += c;
        i += 1;
      }
      if (!closed) {
        throw new Error("Unterminated double quote in cURL command");
      }
      continue;
    }

    current += ch;
    hasToken = true;
    i += 1;
  }

  flush();
  return tokens;
}

function safeDecodeFormPart(input: string): string {
  try {
    return decodeURIComponent(input.replace(/\+/g, " "));
  } catch {
    return input;
  }
}

function parseUrlEncodedString(raw: string): KeyValueRow[] {
  const rows: KeyValueRow[] = [];
  if (!raw) return rows;
  const parts = raw.split("&");
  for (const part of parts) {
    if (!part) continue;
    const eq = part.indexOf("=");
    const key = eq >= 0 ? safeDecodeFormPart(part.slice(0, eq)) : safeDecodeFormPart(part);
    const val = eq >= 0 ? safeDecodeFormPart(part.slice(eq + 1)) : "";
    rows.push(createKeyValueRow(key, val, true));
  }
  return rows;
}

function looksLikeFormUrlEncoded(raw: string): boolean {
  if (!raw || /[\r\n{}[\]<>]/.test(raw)) return false;
  const parts = raw.split("&");
  if (parts.length === 0) return false;
  return parts.every((p) => {
    const eq = p.indexOf("=");
    return eq > 0 && !/\s/.test(p.slice(0, eq));
  });
}

function parseFormField(raw: string, allowFilePrefix: boolean): FormDataRow {
  const eq = raw.indexOf("=");
  const key = eq >= 0 ? raw.slice(0, eq) : raw;
  const val = eq >= 0 ? raw.slice(eq + 1) : "";

  if (allowFilePrefix && val.startsWith("@")) {
    const spec = val.slice(1);
    const segments = spec.split(";");
    const filePath = segments[0] ?? "";
    let fileName = filePath.split(/[/\\]/).pop() || filePath;
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i].trim();
      if (/^filename=/i.test(seg)) {
        fileName = seg.slice("filename=".length).replace(/^["']|["']$/g, "");
      }
    }
    const row = createFormDataRow(key, filePath, "file", true);
    row.fileName = fileName;
    return row;
  }

  return createFormDataRow(key, val, "text", true);
}

function deriveNameFromUrl(url: string, method: HttpMethod): string {
  try {
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)
      ? url
      : `https://${url}`;
    const u = new URL(withScheme);
    const path = u.pathname && u.pathname !== "/" ? u.pathname : u.hostname;
    return `${method} ${path}`;
  } catch {
    return url ? `${method} ${url}` : "Imported cURL";
  }
}

/**
 * Parses a cURL command string into a RequestDraft.
 * Supports `-X`/`--request`, `-H`/`--header`, `-d`/`--data`/`--data-raw`/
 * `--data-binary`/`--data-ascii`/`--data-urlencode`, `-F`/`--form`/`--form-string`,
 * `-u`/`--user`, `-L`/`--location`, `-A`/`--user-agent`, `-b`/`--cookie`,
 * `-e`/`--referer`, `-I`/`--head`, `-G`/`--get`, `-m`/`--max-time`, `--url`,
 * combined short flags (`-sSL`), quotes, and line continuations.
 */
export function parseCurlCommand(input: string): RequestDraft {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("cURL command is empty");
  }

  const tokens = tokenizeShellCommand(trimmed);
  if (tokens.length === 0) {
    throw new Error("cURL command is empty");
  }

  let idx = 0;
  if (tokens[idx] === "$" && tokens.length > 1) {
    idx += 1;
  }
  if (/^(?:.*[/\\])?curl(?:\.exe)?$/i.test(tokens[idx] ?? "")) {
    idx += 1;
  }

  let explicitMethod: HttpMethod | null = null;
  let headFlag = false;
  let forceGet = false;
  let followRedirects = false;
  let timeoutMs = 30000;
  let url = "";

  const headers: KeyValueRow[] = [];
  const cookies: string[] = [];
  const dataEntries: Array<{ value: string; urlencoded: boolean }> = [];
  const formRows: FormDataRow[] = [];

  let basicUsername = "";
  let basicPassword = "";
  let hasBasicAuth = false;
  let digestAuth = false;
  let awsSigV4: string | null = null;
  let oauth2Bearer: string | null = null;

  const setMethod = (rawMethod: string) => {
    const upper = rawMethod.trim().toUpperCase();
    if (VALID_METHODS.has(upper)) {
      explicitMethod = upper as HttpMethod;
    }
  };

  const addHeaderLine = (line: string) => {
    const colon = line.indexOf(":");
    if (colon > 0) {
      const key = line.slice(0, colon).trim();
      const val = line.slice(colon + 1).trim();
      if (key) {
        headers.push(createKeyValueRow(key, val, true));
      }
    }
  };

  const handleFlagWithValue = (flag: string, value: string) => {
    switch (flag) {
      case "-X":
      case "--request":
        setMethod(value);
        break;
      case "-H":
      case "--header":
        addHeaderLine(value);
        break;
      case "-d":
      case "--data":
      case "--data-raw":
      case "--data-ascii":
      case "--data-binary":
        dataEntries.push({ value, urlencoded: false });
        break;
      case "--data-urlencode":
        dataEntries.push({ value, urlencoded: true });
        break;
      case "--json":
        dataEntries.push({ value, urlencoded: false });
        if (!headers.some((h) => h.key.toLowerCase() === "content-type")) {
          headers.push(createKeyValueRow("Content-Type", "application/json", true));
        }
        if (!headers.some((h) => h.key.toLowerCase() === "accept")) {
          headers.push(createKeyValueRow("Accept", "application/json", true));
        }
        break;
      case "-F":
      case "--form":
        formRows.push(parseFormField(value, true));
        break;
      case "--form-string":
        formRows.push(parseFormField(value, false));
        break;
      case "--aws-sigv4":
        awsSigV4 = value;
        break;
      case "--oauth2-bearer":
        oauth2Bearer = value;
        break;
      case "-u":
      case "--user": {
        hasBasicAuth = true;
        const colon = value.indexOf(":");
        if (colon >= 0) {
          basicUsername = value.slice(0, colon);
          basicPassword = value.slice(colon + 1);
        } else {
          basicUsername = value;
          basicPassword = "";
        }
        break;
      }
      case "-A":
      case "--user-agent":
        headers.push(createKeyValueRow("User-Agent", value, true));
        break;
      case "-b":
      case "--cookie":
        if (value.trim()) cookies.push(value.trim());
        break;
      case "-e":
      case "--referer":
        headers.push(createKeyValueRow("Referer", value, true));
        break;
      case "-m":
      case "--max-time": {
        const secs = Number(value);
        if (Number.isFinite(secs) && secs >= 0) {
          timeoutMs = Math.round(secs * 1000);
        }
        break;
      }
      case "--url":
        url = value;
        break;
      default:
        break;
    }
  };

  let positionalOnly = false;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    idx += 1;

    if (positionalOnly) {
      if (!url) url = tok;
      continue;
    }

    if (tok === "--") {
      positionalOnly = true;
      continue;
    }

    // Long option `--foo` or `--foo=bar`
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      const flagName = eq >= 0 ? tok.slice(0, eq) : tok;
      const inlineVal = eq >= 0 ? tok.slice(eq + 1) : undefined;

      if (flagName === "--location" || flagName === "--location-trusted") {
        followRedirects = true;
        continue;
      }
      if (flagName === "--no-location") {
        followRedirects = false;
        continue;
      }
      if (flagName === "--head") {
        headFlag = true;
        continue;
      }
      if (flagName === "--get") {
        forceGet = true;
        continue;
      }
      if (flagName === "--digest") {
        digestAuth = true;
        continue;
      }

      const isKnownValueFlag =
        flagName === "--request" ||
        flagName === "--header" ||
        flagName === "--data" ||
        flagName === "--data-raw" ||
        flagName === "--data-ascii" ||
        flagName === "--data-binary" ||
        flagName === "--data-urlencode" ||
        flagName === "--json" ||
        flagName === "--form" ||
        flagName === "--form-string" ||
        flagName === "--user" ||
        flagName === "--user-agent" ||
        flagName === "--cookie" ||
        flagName === "--referer" ||
        flagName === "--max-time" ||
        flagName === "--aws-sigv4" ||
        flagName === "--oauth2-bearer" ||
        flagName === "--url";

      if (isKnownValueFlag || IGNORED_LONG_VALUE_FLAGS.has(flagName)) {
        const val =
          inlineVal !== undefined ? inlineVal : (tokens[idx++] ?? "");
        if (isKnownValueFlag) {
          handleFlagWithValue(flagName, val);
        }
        continue;
      }

      // Unknown boolean long flag (e.g. --compressed, --silent, --insecure)
      continue;
    }

    // Short option(s) `-X`, `-XPOST`, `-sSL`, etc.
    if (tok.startsWith("-") && tok.length >= 2) {
      const firstFlag = tok[1];

      if (SHORT_VALUE_FLAGS.has(firstFlag)) {
        const val = tok.length > 2 ? tok.slice(2) : (tokens[idx++] ?? "");
        handleFlagWithValue(`-${firstFlag}`, val);
        continue;
      }

      // Combined or single short boolean flags (e.g., -L, -sSL, -sSI)
      let allBool = true;
      for (let k = 1; k < tok.length; k++) {
        if (!SHORT_BOOL_FLAGS.has(tok[k])) {
          allBool = false;
          break;
        }
      }
      if (allBool) {
        for (let k = 1; k < tok.length; k++) {
          const f = tok[k];
          if (f === "L") followRedirects = true;
          else if (f === "I") headFlag = true;
          else if (f === "G") forceGet = true;
        }
        continue;
      }

      // Fallback: ignore unknown short flag
      continue;
    }

    // Positional URL argument
    if (!url) {
      url = tok;
    }
  }

  if (!url.trim()) {
    throw new Error("No URL found in cURL command");
  }

  // Extract `-H 'Cookie: ...'` headers and `-b` / `--cookie` flags into structured draft.cookies
  const nonCookieHeaders: KeyValueRow[] = [];
  let cookieRows: KeyValueRow[] = [];
  for (const h of headers) {
    if (h.key.trim().toLowerCase() === "cookie") {
      cookieRows = upsertCookieRows(
        cookieRows,
        parseCookieHeaderString(h.value, h.enabled),
      );
    } else {
      nonCookieHeaders.push(h);
    }
  }
  for (const rawCookie of cookies) {
    cookieRows = upsertCookieRows(
      cookieRows,
      parseCookieHeaderString(rawCookie, true),
    );
  }

  const hasData = dataEntries.length > 0;
  const hasForm = formRows.length > 0;

  let method: HttpMethod = "GET";
  if (forceGet) {
    method = "GET";
  } else if (explicitMethod) {
    method = explicitMethod;
  } else if (headFlag) {
    method = "HEAD";
  } else if (hasData || hasForm) {
    method = "POST";
  }

  let finalUrl = url;
  const draft = createBlankRequestDraft({
    name: deriveNameFromUrl(url, method),
    method,
    url: finalUrl,
    headers: nonCookieHeaders,
    cookies: cookieRows,
    settings: {
      timeoutMs,
      followRedirects,
    },
  });

  // Assigned by the flag handlers above (closures TypeScript does not track).
  const sigv4Provider = awsSigV4 as string | null;
  const bearerFlag = oauth2Bearer as string | null;
  const wantsDigest = digestAuth as boolean;
  if (sigv4Provider !== null) {
    // `--aws-sigv4 "aws:amz:REGION:SERVICE"` with `-u ACCESS_KEY:SECRET_KEY`.
    const [, , region, service] = sigv4Provider.split(":");
    draft.auth = {
      ...draft.auth,
      type: "awsv4",
      awsv4: {
        ...createDefaultAwsV4Auth(),
        accessKey: basicUsername,
        secretKey: basicPassword,
        ...(region ? { region } : {}),
        ...(service ? { service } : {}),
      },
    };
  } else if (hasBasicAuth && wantsDigest) {
    draft.auth = { ...draft.auth, type: "digest", digest: { username: basicUsername, password: basicPassword } };
  } else if (hasBasicAuth) {
    draft.auth = {
      ...draft.auth,
      type: "basic",
      basicUsername,
      basicPassword,
    };
  } else if (bearerFlag !== null) {
    draft.auth = { ...draft.auth, type: "bearer", bearerToken: bearerFlag };
  }

  // `-G` moves `-d` / `--data-urlencode` entries onto the URL query string
  if (forceGet && hasData) {
    const queryRows = parseQueryParamsFromUrl(finalUrl);
    for (const entry of dataEntries) {
      if (entry.urlencoded) {
        const eq = entry.value.indexOf("=");
        if (eq >= 0) {
          queryRows.push(
            createKeyValueRow(
              entry.value.slice(0, eq),
              entry.value.slice(eq + 1),
              true,
            ),
          );
        } else if (entry.value) {
          queryRows.push(createKeyValueRow(entry.value, "", true));
        }
      } else {
        queryRows.push(...parseUrlEncodedString(entry.value));
      }
    }
    draft.params = queryRows;
    draft.url = applyQueryParamsToUrl(finalUrl, queryRows);
    return draft;
  }

  draft.params = parseQueryParamsFromUrl(finalUrl);

  if (hasForm) {
    draft.body = {
      ...draft.body,
      mode: "formdata",
      formdata: formRows,
    };
    return draft;
  }

  if (hasData) {
    const ctHeader = headers.find(
      (h) => h.key.toLowerCase() === "content-type",
    );
    const ct = (ctHeader?.value ?? "").toLowerCase();
    const anyUrlencodeFlag = dataEntries.some((e) => e.urlencoded);

    if (
      anyUrlencodeFlag ||
      ct.includes("application/x-www-form-urlencoded")
    ) {
      const urlencodedRows: KeyValueRow[] = [];
      for (const entry of dataEntries) {
        if (entry.urlencoded) {
          const eq = entry.value.indexOf("=");
          if (eq >= 0) {
            urlencodedRows.push(
              createKeyValueRow(
                entry.value.slice(0, eq),
                entry.value.slice(eq + 1),
                true,
              ),
            );
          } else if (entry.value) {
            urlencodedRows.push(createKeyValueRow(entry.value, "", true));
          }
        } else {
          urlencodedRows.push(...parseUrlEncodedString(entry.value));
        }
      }
      draft.body = {
        ...draft.body,
        mode: "urlencoded",
        urlencoded: urlencodedRows,
      };
      return draft;
    }

    const rawBody = dataEntries.map((e) => e.value).join("&");
    const trimmedBody = rawBody.trim();

    if (ct.includes("json")) {
      draft.body = { ...draft.body, mode: "raw", rawLanguage: "json", raw: rawBody };
      return draft;
    }
    if (ct.includes("xml")) {
      draft.body = { ...draft.body, mode: "raw", rawLanguage: "xml", raw: rawBody };
      return draft;
    }
    if (ct.includes("html")) {
      draft.body = { ...draft.body, mode: "raw", rawLanguage: "html", raw: rawBody };
      return draft;
    }
    if (ct.includes("text/")) {
      draft.body = { ...draft.body, mode: "raw", rawLanguage: "text", raw: rawBody };
      return draft;
    }

    // No explicit Content-Type: infer JSON, urlencoded, XML, or plain text
    if (trimmedBody.startsWith("{") || trimmedBody.startsWith("[")) {
      try {
        JSON.parse(trimmedBody);
        draft.body = {
          ...draft.body,
          mode: "raw",
          rawLanguage: "json",
          raw: rawBody,
        };
        return draft;
      } catch {
        // Fall through to other heuristics
      }
    }

    if (looksLikeFormUrlEncoded(rawBody)) {
      draft.body = {
        ...draft.body,
        mode: "urlencoded",
        urlencoded: parseUrlEncodedString(rawBody),
      };
      return draft;
    }

    if (
      trimmedBody.startsWith("<?xml") ||
      (trimmedBody.startsWith("<") && trimmedBody.endsWith(">"))
    ) {
      draft.body = {
        ...draft.body,
        mode: "raw",
        rawLanguage: "xml",
        raw: rawBody,
      };
      return draft;
    }

    draft.body = {
      ...draft.body,
      mode: "raw",
      rawLanguage: "text",
      raw: rawBody,
    };
  }

  return draft;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function buildExportUrl(
  draft: RequestDraft,
  resolved: RequestDraft,
  variables?: Record<string, string>,
): string {
  if (!resolved.url.trim()) return "";
  const rawUrl = applyPathVariables(draft.url, resolved.pathVariables);
  const resolvedUrl = applyPathVariables(resolved.url, resolved.pathVariables);

  let targetUrl: string;
  if (draft.params.length > 0) {
    const hashIdx = rawUrl.indexOf("#");
    const rawHash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : "";
    const rawWithoutHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
    const qIdx = rawWithoutHash.indexOf("?");
    const rawBase = qIdx >= 0 ? rawWithoutHash.slice(0, qIdx) : rawWithoutHash;

    const base = variables ? interpolateString(rawBase, variables) : rawBase;
    const hash = variables ? interpolateString(rawHash, variables) : rawHash;
    targetUrl = `${base}${hash}`;

    for (const p of resolved.params) {
      if (p.enabled && (p.key.length > 0 || p.value.length > 0)) {
        targetUrl = appendQueryParamToUrl(targetUrl, p.key, p.value);
      }
    }
  } else {
    targetUrl = resolvedUrl;
  }

  if (
    resolved.auth.type === "apikey" &&
    resolved.auth.apiKeyIn === "query" &&
    resolved.auth.apiKeyName.trim().length > 0
  ) {
    targetUrl = appendQueryParamToUrl(
      targetUrl,
      resolved.auth.apiKeyName.trim(),
      resolved.auth.apiKeyValue,
    );
  }

  return targetUrl;
}

/**
 * Generates an executable POSIX cURL command from a RequestDraft,
 * optionally interpolating environment variables.
 */
/** A shell comment for auth a cURL command cannot carry (it is signed or fetched per request). */
function curlAuthNote(type: string): string | null {
  switch (type) {
    case "hawk":
      return "# Hawk auth is signed per request and is not part of this command.";
    case "oauth1":
      return "# OAuth 1.0 is signed per request and is not part of this command.";
    case "jwt":
      return "# The JWT is signed per request and is not part of this command.";
    case "oauth2":
      return "# The OAuth 2.0 access token comes from Rustman's token store and is not part of this command.";
    default:
      return null;
  }
}

export function generateCurlCommand(
  draft: RequestDraft,
  variables?: Record<string, string>,
): string {
  if (draft.body.rawOmitted) {
    // Never export a large saved body as empty (`WorkspaceStore.completeDraft` reads it).
    throw new Error("The request body is not loaded.");
  }
  const resolved = variables ? interpolateDraft(draft, variables) : draft;
  const parts: string[] = ["curl"];

  if (resolved.settings.followRedirects) {
    parts.push("-L");
  }

  parts.push(`-X ${resolved.method}`);

  const explicitHeaderNames = new Set<string>();
  for (const h of resolved.headers) {
    if (h.enabled && h.key.trim().length > 0) {
      explicitHeaderNames.add(h.key.trim().toLowerCase());
    }
  }

  // Auth flags / headers
  const authNote = curlAuthNote(resolved.auth.type);
  if (resolved.auth.type === "digest" && resolved.auth.digest) {
    parts.push("--digest");
    parts.push(`-u ${shellQuote(`${resolved.auth.digest.username}:${resolved.auth.digest.password}`)}`);
  } else if (resolved.auth.type === "awsv4" && resolved.auth.awsv4) {
    const aws = resolved.auth.awsv4;
    parts.push(`--aws-sigv4 ${shellQuote(`aws:amz:${aws.region}:${aws.service}`)}`);
    parts.push(`-u ${shellQuote(`${aws.accessKey}:${aws.secretKey}`)}`);
    if (aws.sessionToken) parts.push(`-H ${shellQuote(`X-Amz-Security-Token: ${aws.sessionToken}`)}`);
  } else if (
    resolved.auth.type === "oauth2" &&
    resolved.auth.oauth2?.accessToken &&
    resolved.auth.oauth2.addTokenTo === "header" &&
    !explicitHeaderNames.has("authorization")
  ) {
    const prefix = resolved.auth.oauth2.headerPrefix.trim();
    parts.push(`-H ${shellQuote(`Authorization: ${prefix ? `${prefix} ` : ""}${resolved.auth.oauth2.accessToken}`)}`);
  } else if (
    resolved.auth.type === "bearer" &&
    resolved.auth.bearerToken.length > 0 &&
    !explicitHeaderNames.has("authorization")
  ) {
    parts.push(`-H ${shellQuote(`Authorization: Bearer ${resolved.auth.bearerToken}`)}`);
  } else if (
    resolved.auth.type === "basic" &&
    (resolved.auth.basicUsername.length > 0 ||
      resolved.auth.basicPassword.length > 0) &&
    !explicitHeaderNames.has("authorization")
  ) {
    parts.push(
      `-u ${shellQuote(`${resolved.auth.basicUsername}:${resolved.auth.basicPassword}`)}`,
    );
  } else if (
    resolved.auth.type === "apikey" &&
    resolved.auth.apiKeyIn === "header" &&
    resolved.auth.apiKeyName.trim().length > 0 &&
    !explicitHeaderNames.has(resolved.auth.apiKeyName.trim().toLowerCase())
  ) {
    parts.push(
      `-H ${shellQuote(`${resolved.auth.apiKeyName.trim()}: ${resolved.auth.apiKeyValue}`)}`,
    );
  }

  // User headers (defer Cookie header so we can merge with structured draft.cookies)
  const explicitCookieValues: string[] = [];
  for (const h of resolved.headers) {
    const key = h.key.trim();
    if (!h.enabled || key.length === 0) continue;
    if (key.toLowerCase() === "cookie") {
      if (h.value.trim().length > 0) {
        explicitCookieValues.push(h.value.trim());
      }
      continue;
    }
    parts.push(`-H ${shellQuote(`${key}: ${h.value}`)}`);
  }

  const explicitCookieHeader = explicitCookieValues.join("; ");
  const mergedCookie = mergeCookieHeaderValue(
    explicitCookieHeader,
    resolved.cookies,
  );
  if (mergedCookie.length > 0) {
    if (explicitCookieHeader.length > 0) {
      parts.push(`-H ${shellQuote(`Cookie: ${mergedCookie}`)}`);
    } else {
      parts.push(`-b ${shellQuote(mergedCookie)}`);
    }
  }

  const canHaveBody = resolved.method !== "GET" && resolved.method !== "HEAD";

  // Default Content-Type for raw body if not explicitly provided
  if (
    canHaveBody &&
    resolved.body.mode === "raw" &&
    resolved.body.raw.length > 0 &&
    !explicitHeaderNames.has("content-type")
  ) {
    const ct = RAW_LANGUAGE_CONTENT_TYPES[resolved.body.rawLanguage];
    if (ct) {
      parts.push(`-H ${shellQuote(`Content-Type: ${ct}`)}`);
    }
  }

  // Body flags
  if (canHaveBody) {
    if (resolved.body.mode === "raw" && resolved.body.raw.length > 0) {
      parts.push(`--data-raw ${shellQuote(resolved.body.raw)}`);
    } else if (resolved.body.mode === "urlencoded") {
      for (const row of resolved.body.urlencoded) {
        if (row.enabled && (row.key.length > 0 || row.value.length > 0)) {
          parts.push(`--data-urlencode ${shellQuote(`${row.key}=${row.value}`)}`);
        }
      }
    } else if (resolved.body.mode === "formdata") {
      for (const row of resolved.body.formdata) {
        if (!row.enabled || !row.key.trim()) continue;
        if (row.type === "file") {
          const target = row.file?.name || row.fileName || row.value || "file";
          parts.push(`-F ${shellQuote(`${row.key}=@${target}`)}`);
        } else {
          parts.push(`-F ${shellQuote(`${row.key}=${row.value}`)}`);
        }
      }
    }
  }

  if (
    typeof resolved.settings.timeoutMs === "number" &&
    Number.isFinite(resolved.settings.timeoutMs) &&
    resolved.settings.timeoutMs > 0 &&
    resolved.settings.timeoutMs !== 30000
  ) {
    const seconds = Number((resolved.settings.timeoutMs / 1000).toFixed(3));
    parts.push(`--max-time ${seconds}`);
  }

  const finalUrl = buildExportUrl(draft, resolved, variables);
  parts.push(shellQuote(finalUrl));

  const command = (() => {
    if (parts.length <= 4 && parts.join(" ").length <= 100) {
      return parts.join(" ");
    }
    return `${parts[0]} ${parts[1]} \\\n  ${parts.slice(2).join(" \\\n  ")}`;
  })();
  return authNote && !command.startsWith("#") ? `${authNote}\n${command}` : command;
}
