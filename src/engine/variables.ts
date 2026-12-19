import type { Environment, RequestDraft } from "../types/models";
import { cloneRequestDraft } from "../types/models";

const VAR_REGEX = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

export function buildVariableMap(
  env: Environment | null | undefined,
): Record<string, string> {
  const map: Record<string, string> = {};
  if (!env) return map;
  for (const v of env.variables) {
    if (v.enabled && v.key.trim().length > 0) {
      map[v.key.trim()] = v.value;
    }
  }
  return map;
}

export function interpolateString(
  input: string,
  variables: Record<string, string>,
): string {
  if (!input || input.indexOf("{{") === -1) return input;
  return input.replace(VAR_REGEX, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(variables, name) ? variables[name] : match,
  );
}

export function findUnresolvedVariables(
  input: string,
  variables: Record<string, string>,
): string[] {
  const missing: string[] = [];
  if (!input || input.indexOf("{{") === -1) return missing;
  let m: RegExpExecArray | null;
  const re = new RegExp(VAR_REGEX.source, "g");
  while ((m = re.exec(input)) !== null) {
    const name = m[1];
    if (!Object.prototype.hasOwnProperty.call(variables, name) && !missing.includes(name)) {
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
      value: interpolateString(r.value, variables),
    })),
  };
  return cloned;
}
