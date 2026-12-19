import type { RequestDraft } from "../types/models";
import { createBlankRequestDraft } from "../types/models";
import { interpolateDraft } from "./variables";

/**
 * Parses a cURL command string into a RequestDraft.
 * Stub implementation — full shell-tokenizer & flag parser owned by `engine-builder`.
 */
export function parseCurlCommand(input: string): RequestDraft {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("cURL command is empty");
  }
  const urlMatch = trimmed.match(/https?:\/\/[^\s'"]+/);
  return createBlankRequestDraft({
    name: urlMatch ? urlMatch[0] : "Imported cURL",
    method: "GET",
    url: urlMatch ? urlMatch[0] : "",
  });
}

/**
 * Generates an executable cURL command from a RequestDraft.
 * Stub implementation — full flag generation owned by `engine-builder`.
 */
export function generateCurlCommand(
  draft: RequestDraft,
  variables?: Record<string, string>,
): string {
  const resolved = variables ? interpolateDraft(draft, variables) : draft;
  const parts = [`curl -X ${resolved.method}`];
  for (const h of resolved.headers) {
    if (h.enabled && h.key.trim()) {
      parts.push(`-H '${h.key}: ${h.value}'`);
    }
  }
  parts.push(`'${resolved.url}'`);
  return parts.join(" ");
}
