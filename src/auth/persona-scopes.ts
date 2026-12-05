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
import { DrivePolicy, parseDrivePath, parsePrefix } from "./drive-path-policy.js";

export interface PersonaScope {
  uploads: boolean;
  /**
   * H19a-F1b. When set, an upload whose destination (`folder_path` + file name) lies
   * outside these OneDrive path prefixes is refused (an empty list allows nothing).
   * Unset = no allow-list (today's behaviour).
   */
  driveAllow?: string[];
  /** H19a-F1b. OneDrive path prefixes an upload may never target. */
  driveDeny?: string[];
}

const PersonaScopeSchema = z.object({
  uploads: z.boolean(),
  driveAllow: z.array(z.string()).optional(),
  driveDeny: z.array(z.string()).optional(),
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

  assertDrivePrefixesValid(result.data, path);
  loadedScopes = result.data;
  return result.data;
}

/** Boot-time fail-closed: a malformed prefix (`..`, empty, backslash …) aborts the load. */
function assertDrivePrefixesValid(scopes: PersonaScopesMap, path: string): void {
  for (const [persona, scope] of Object.entries(scopes)) {
    for (const [field, prefixes] of [
      ["driveAllow", scope.driveAllow],
      ["driveDeny", scope.driveDeny],
    ] as const) {
      for (const prefix of prefixes ?? []) {
        try {
          parsePrefix(prefix);
        } catch {
          throw new Error(
            `persona-scopes file at '${path}': persona '${persona}' has an invalid ${field} prefix ${JSON.stringify(prefix)}`,
          );
        }
      }
    }
  }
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

const policyCache = new WeakMap<PersonaScope, DrivePolicy>();

/**
 * Whether `personaKey` may upload to `destinationPath` (drive-relative, e.g.
 * `/99_Forth/Belege/2027/x.pdf`). No `driveAllow`/`driveDeny` on the scope = allowed
 * (unchanged behaviour). Fail-closed: an unknown persona, no table loaded, an
 * unparsable destination or a malformed prefix all deny.
 */
export function isUploadPathAllowed(personaKey: string | null, destinationPath: string): boolean {
  if (personaKey === null || loadedScopes === null) return false;
  const scope = loadedScopes[personaKey];
  if (scope === undefined) return false;
  if (scope.driveAllow === undefined && scope.driveDeny === undefined) return true;

  let policy = policyCache.get(scope);
  if (policy === undefined) {
    try {
      policy = new DrivePolicy({ driveAllow: scope.driveAllow, driveDeny: scope.driveDeny });
    } catch {
      return false;
    }
    policyCache.set(scope, policy);
  }
  if (!policy.restricts) return true;
  // The destination is spliced into a Graph URL: judge every decoded reading of it.
  const variants = parseDrivePath(destinationPath, true);
  return variants !== null && policy.canAccessItem(variants);
}
