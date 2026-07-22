/**
 * Per-persona upload scope, trimmed from ms-mcp's `persona-scopes.ts` (same
 * fail-closed shape, minimal schema — this service exposes exactly one
 * capability, so the scope collapses to a single boolean flag).
 *
 * Fail-closed everywhere: an unknown persona key, a `null` key, or a
 * not-yet-loaded scope table all resolve to `false` (deny).
 */

import { readFileSync } from "node:fs";
import { z } from "zod";

export interface PersonaScope {
  uploads: boolean;
}

const PersonaScopeSchema = z.object({
  uploads: z.boolean(),
});

const PersonaScopesFileSchema = z.record(z.string(), PersonaScopeSchema);

export type PersonaScopesMap = Record<string, PersonaScope>;

let loadedScopes: PersonaScopesMap | null = null;

export function loadPersonaScopesFromFile(path: string): PersonaScopesMap {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`persona-scopes file could not be read at '${path}': ${reason}`);
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`persona-scopes file at '${path}' is not valid JSON: ${reason}`);
  }

  const result = PersonaScopesFileSchema.safeParse(json);
  if (!result.success) {
    throw new Error(
      `persona-scopes file at '${path}' has an invalid shape: ${result.error.message}`,
    );
  }

  loadedScopes = result.data;
  return result.data;
}

/** Test/DI hook: install a scope table without touching the filesystem. */
export function setLoadedPersonaScopes(scopes: PersonaScopesMap): void {
  loadedScopes = scopes;
}

/** Test hook: revert to the fail-closed "nothing loaded" state. */
export function resetLoadedPersonaScopes(): void {
  loadedScopes = null;
}

/** Whether `personaKey` may call `upload_local_file`. Fail-closed on every edge. */
export function canUpload(personaKey: string | null): boolean {
  if (personaKey === null) return false;
  if (loadedScopes === null) return false;
  return loadedScopes[personaKey]?.uploads === true;
}
