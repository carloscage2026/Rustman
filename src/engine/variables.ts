import type { EnvVariable, Environment, RequestDraft } from "../types/models";
import { cloneRequestDraft } from "../types/models";

const VAR_REGEX = /\{\{\s*([a-zA-Z0-9_.$-]+)\s*\}\}/g;
const MAX_INTERPOLATION_DEPTH = 10;

// ---------------------------------------------------------------------------
// Built-in Postman Dynamic Variables ({{$guid}}, {{$timestamp}}, etc.)
// ---------------------------------------------------------------------------

const FIRST_NAMES = [
  "Alice",
  "Bob",
  "Carol",
  "David",
  "Emma",
  "Frank",
  "Grace",
  "Henry",
  "Iris",
  "Jack",
  "Liam",
  "Maya",
  "Noah",
  "Olivia",
  "Quinn",
  "Sophia",
] as const;

const LAST_NAMES = [
  "Smith",
  "Johnson",
  "Williams",
  "Brown",
  "Jones",
  "Garcia",
  "Miller",
  "Davis",
  "Rodriguez",
  "Martinez",
  "Hernandez",
  "Lopez",
  "Wilson",
  "Anderson",
  "Taylor",
  "Moore",
] as const;

const RANDOM_WORDS = [
  "alpha",
  "beacon",
  "cloud",
  "delta",
  "ember",
  "falcon",
  "grove",
  "harbor",
  "iris",
  "jasper",
  "kernel",
  "lantern",
  "meadow",
  "nebula",
  "orbit",
  "pulse",
  "quartz",
  "ripple",
  "spark",
  "timber",
] as const;

const RANDOM_COLORS = [
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "pink",
  "rose",
] as const;

function randomIntBetween(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function pickRandom<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

function generateUuidV4(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // Fallback below
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function generateAlphaNumeric(length = 1): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let out = "";
  for (let i = 0; i < length; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

function generateHex(length: number): string {
  const chars = "0123456789abcdef";
  let out = "";
  for (let i = 0; i < length; i++) {
    out += chars.charAt(Math.floor(Math.random() * 16));
  }
  return out;
}

function generateIpv4(): string {
  return `${randomIntBetween(1, 223)}.${randomIntBetween(0, 255)}.${randomIntBetween(0, 255)}.${randomIntBetween(1, 254)}`;
}

function generateIpv6(): string {
  const parts: string[] = [];
  for (let i = 0; i < 8; i++) {
    parts.push(generateHex(4));
  }
  return parts.join(":");
}

const DYNAMIC_VARIABLE_RESOLVERS: Record<string, () => string> = {
  $guid: generateUuidV4,
  $randomUUID: generateUuidV4,
  $timestamp: () => String(Math.floor(Date.now() / 1000)),
  $isoTimestamp: () => new Date().toISOString(),
  $randomInt: () => String(randomIntBetween(0, 1000)),
  $randomBoolean: () => (Math.random() < 0.5 ? "true" : "false"),
  $randomAlphaNumeric: () => generateAlphaNumeric(1),
  $randomHexColor: () => `#${generateHex(6)}`,
  $randomColor: () => pickRandom(RANDOM_COLORS),
  $randomFirstName: () => pickRandom(FIRST_NAMES),
  $randomLastName: () => pickRandom(LAST_NAMES),
  $randomFullName: () => `${pickRandom(FIRST_NAMES)} ${pickRandom(LAST_NAMES)}`,
  $randomUserName: () =>
    `${pickRandom(FIRST_NAMES).toLowerCase()}.${pickRandom(LAST_NAMES).toLowerCase()}${randomIntBetween(1, 99)}`,
  $randomEmail: () =>
    `${pickRandom(FIRST_NAMES).toLowerCase()}.${pickRandom(LAST_NAMES).toLowerCase()}${randomIntBetween(1, 999)}@example.com`,
  $randomWord: () => pickRandom(RANDOM_WORDS),
  $randomIP: generateIpv4,
  $randomIPV6: generateIpv6,
  $randomUrl: () => `https://${pickRandom(RANDOM_WORDS)}.example.com/${pickRandom(RANDOM_WORDS)}`,
  $randomDateRecent: () =>
    new Date(Date.now() - randomIntBetween(0, 7 * 24 * 3600 * 1000)).toISOString(),
};

export function isDynamicVariable(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(DYNAMIC_VARIABLE_RESOLVERS, name);
}

export function resolveDynamicVariable(name: string): string | undefined {
  if (!isDynamicVariable(name)) return undefined;
  return DYNAMIC_VARIABLE_RESOLVERS[name]();
}

export function buildEnvVariableMap(
  variables: EnvVariable[] | null | undefined,
): Record<string, string> {
  const map: Record<string, string> = {};
  if (!variables) return map;
  for (const v of variables) {
    const key = v.key.trim();
    if (v.enabled && key.length > 0) {
      map[key] = v.value;
    }
  }
  return map;
}

export function buildVariableMap(
  env: Environment | null | undefined,
): Record<string, string> {
  return buildEnvVariableMap(env?.variables);
}

export interface VariableScopeLayers {
  globals?: Record<string, string> | EnvVariable[] | null;
  collection?: Record<string, string> | EnvVariable[] | null;
  environment?: Record<string, string> | Environment | EnvVariable[] | null;
  local?: Record<string, string> | null;
}

function coerceScopeRecord(
  layer: Record<string, string> | Environment | EnvVariable[] | null | undefined,
): Record<string, string> {
  if (!layer) return {};
  if (Array.isArray(layer)) return buildEnvVariableMap(layer);
  if (
    typeof layer === "object" &&
    "variables" in layer &&
    Array.isArray((layer as Environment).variables)
  ) {
    return buildVariableMap(layer as Environment);
  }
  return layer as Record<string, string>;
}

/**
 * Merges variable scopes using Postman precedence:
 * local > environment > collection > globals.
 */
export function buildLayeredVariableMap(
  layers: VariableScopeLayers,
): Record<string, string> {
  return {
    ...coerceScopeRecord(layers.globals),
    ...coerceScopeRecord(layers.collection),
    ...coerceScopeRecord(layers.environment),
    ...(layers.local ?? {}),
  };
}

function resolveWithCycleGuard(
  input: string,
  variables: Record<string, string>,
  resolving: Set<string>,
  depth: number,
  options?: { resolveDynamic?: boolean },
): string {
  if (!input || input.indexOf("{{") === -1 || depth > MAX_INTERPOLATION_DEPTH) {
    return input;
  }
  const allowDynamic = options?.resolveDynamic !== false;
  const re = new RegExp(VAR_REGEX.source, "g");
  return input.replace(re, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(variables, name)) {
      if (allowDynamic) {
        const dynamicVal = resolveDynamicVariable(name);
        if (dynamicVal !== undefined) return dynamicVal;
      }
      return match;
    }
    if (resolving.has(name)) {
      return match;
    }
    const val = variables[name];
    if (val.indexOf("{{") === -1) {
      return val;
    }
    resolving.add(name);
    const expanded = resolveWithCycleGuard(
      val,
      variables,
      resolving,
      depth + 1,
      options,
    );
    resolving.delete(name);
    return expanded;
  });
}

export function interpolateString(
  input: string,
  variables: Record<string, string>,
  options?: { resolveDynamic?: boolean },
): string {
  if (!input || input.indexOf("{{") === -1) return input;
  return resolveWithCycleGuard(input, variables, new Set<string>(), 0, options);
}

export function findUnresolvedVariables(
  input: string,
  variables: Record<string, string>,
): string[] {
  const missing: string[] = [];
  if (!input || input.indexOf("{{") === -1) return missing;

  const expanded = interpolateString(input, variables, { resolveDynamic: false });
  if (expanded.indexOf("{{") === -1) return missing;

  const re = new RegExp(VAR_REGEX.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(expanded)) !== null) {
    const name = m[1];
    if (
      !Object.prototype.hasOwnProperty.call(variables, name) &&
      !isDynamicVariable(name) &&
      !missing.includes(name)
    ) {
      missing.push(name);
    }
  }
  return missing;
}

export function interpolateDraft(
  draft: RequestDraft,
  variables: Record<string, string>,
): RequestDraft {
  const cloned = cloneRequestDraft(draft);
  cloned.url = interpolateString(cloned.url, variables);
  if (cloned.pathVariables) {
    cloned.pathVariables = cloned.pathVariables.map((p) => ({
      ...p,
      value: interpolateString(p.value, variables),
    }));
  }
  cloned.params = cloned.params.map((p) => ({
    ...p,
    key: interpolateString(p.key, variables),
    value: interpolateString(p.value, variables),
  }));
  cloned.headers = cloned.headers.map((h) => ({
    ...h,
    key: interpolateString(h.key, variables),
    value: interpolateString(h.value, variables),
  }));
  cloned.cookies = (cloned.cookies ?? []).map((c) => ({
    ...c,
    key: interpolateString(c.key, variables),
    value: interpolateString(c.value, variables),
  }));
  cloned.auth = {
    ...cloned.auth,
    bearerToken: interpolateString(cloned.auth.bearerToken, variables),
    basicUsername: interpolateString(cloned.auth.basicUsername, variables),
    basicPassword: interpolateString(cloned.auth.basicPassword, variables),
    apiKeyName: interpolateString(cloned.auth.apiKeyName, variables),
    apiKeyValue: interpolateString(cloned.auth.apiKeyValue, variables),
  };
  for (const key of ["digest", "oauth1", "oauth2", "awsv4", "hawk", "jwt"] as const) {
    const settings = cloned.auth[key] as Record<string, unknown> | undefined;
    if (!settings) continue;
    const resolved: Record<string, unknown> = {};
    for (const [field, value] of Object.entries(settings)) {
      resolved[field] = typeof value === "string" ? interpolateString(value, variables) : value;
    }
    (cloned.auth as unknown as Record<string, unknown>)[key] = resolved;
  }
  cloned.body = {
    ...cloned.body,
    raw: interpolateString(cloned.body.raw, variables),
    urlencoded: cloned.body.urlencoded.map((r) => ({
      ...r,
      key: interpolateString(r.key, variables),
      value: interpolateString(r.value, variables),
    })),
    formdata: cloned.body.formdata.map((r) => ({
      ...r,
      key: interpolateString(r.key, variables),
      value:
        r.type === "text" ? interpolateString(r.value, variables) : r.value,
      fileName:
        r.fileName !== undefined
          ? interpolateString(r.fileName, variables)
          : undefined,
    })),
  };
  return cloned;
}
