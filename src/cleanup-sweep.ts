import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "./utils/logger.js";

const logger = createLogger("cleanup-sweep");

/**
 * Deletes top-level regular files older than `ttlHours` inside each persona
 * subdirectory of `sharedUploadsRoot`. Never recurses — no subdirectory is
 * ever created by design (see `safe-path.ts`), so anything nested is left
 * alone rather than guessed at. Sweeps failed/abandoned uploads (a file the
 * caller never retried, or a source kept via `keep_source: true` and never
 * cleaned up) — the disk backing `/home/admin/hermes-shared-uploads` is
 * already close to full, so this is a required background task, not optional
 * hygiene.
 */
export async function sweepExpiredUploads(
  sharedUploadsRoot: string,
  ttlHours: number,
): Promise<number> {
  const ttlMs = ttlHours * 60 * 60 * 1000;
  const now = Date.now();
  let deleted = 0;

  let personaDirs: string[];
  try {
    personaDirs = await readdir(sharedUploadsRoot);
  } catch (error) {
    logger.warn({ error, sharedUploadsRoot }, "could not list shared-uploads root, skipping sweep");
    return 0;
  }

  for (const personaKey of personaDirs) {
    const personaDir = join(sharedUploadsRoot, personaKey);
    let entries: string[];
    try {
      entries = await readdir(personaDir);
    } catch {
      continue;
    }

    for (const entry of entries) {
      const entryPath = join(personaDir, entry);
      try {
        const st = await stat(entryPath);
        if (!st.isFile()) continue; // never recurse into unexpected subdirs
        if (now - st.mtimeMs > ttlMs) {
          await rm(entryPath, { force: true });
          deleted += 1;
          logger.info({ personaKey, entry, ageMs: now - st.mtimeMs }, "swept expired upload");
        }
      } catch (error) {
        logger.warn({ personaKey, entry, error }, "failed to sweep entry, leaving in place");
      }
    }
  }

  return deleted;
}

export function startCleanupSweep(
  sharedUploadsRoot: string,
  ttlHours: number,
  intervalMs: number,
): NodeJS.Timeout {
  sweepExpiredUploads(sharedUploadsRoot, ttlHours).catch((error) =>
    logger.warn({ error }, "initial cleanup sweep failed"),
  );
  return setInterval(() => {
    sweepExpiredUploads(sharedUploadsRoot, ttlHours).catch((error) =>
      logger.warn({ error }, "scheduled cleanup sweep failed"),
    );
  }, intervalMs);
}
