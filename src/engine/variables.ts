import type { Environment, RequestDraft } from "../types/models";
import { cloneRequestDraft } from "../types/models";

const VAR_REGEX = /\{\{\s*([a-zA-Z0-9_.$-]+)\s*\}\}/g;
const MAX_INTERPOLATION_DEPTH = 10;

export function buildVariableMap(
  env: Environment | null | undefined,
): Record<string, string> {
  const map: Record<string, string> = {};
  if (!env) return map;
  for (const v of env.variables) {
    const key = v.key.trim();
    if (v.enabled && key.length > 0) {
      map[key] = v.value;
    }
  }
  return map;
}

function resolveWithCycleGuard(
  input: string,
  variables: Record<string, string>,
  resolving: Set<string>,
  depth: number,
): string {
  if (!input || input.indexOf("{{") === -1 || depth > MAX_INTERPOLATION_DEPTH) {
    return input;
  }
  const re = new RegExp(VAR_REGEX.source, "g");
  return input.replace(re, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(variables, name)) {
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
    const expanded = resolveWithCycleGuard(val, variables, resolving, depth + 1);
    resolving.delete(name);
    return expanded;
  });
}

export function interpolateString(
  input: string,
  variables: Record<string, string>,
): string {
  if (!input || input.indexOf("{{") === -1) return input;
  return resolveWithCycleGuard(input, variables, new Set<string>(), 0);
}

export function findUnresolvedVariables(
  input: string,
  variables: Record<string, string>,
): string[] {
  const missing: string[] = [];
  if (!input || input.indexOf("{{") === -1) return missing;

  const expanded = interpolateString(input, variables);
  if (expanded.indexOf("{{") === -1) return missing;

  const re = new RegExp(VAR_REGEX.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(expanded)) !== null) {
    const name = m[1];
    if (
      !Object.prototype.hasOwnProperty.call(variables, name) &&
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
  cloned.auth = {
    ...cloned.auth,
    bearerToken: interpolateString(cloned.auth.bearerToken, variables),
    basicUsername: interpolateString(cloned.auth.basicUsername, variables),
    basicPassword: interpolateString(cloned.auth.basicPassword, variables),
    apiKeyName: interpolateString(cloned.auth.apiKeyName, variables),
    apiKeyValue: interpolateString(cloned.auth.apiKeyValue, variables),
  };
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
