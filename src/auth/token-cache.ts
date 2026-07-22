import { chmod, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { ICachePlugin } from "@azure/msal-node";
import { FilePersistence, PersistenceCachePlugin } from "@azure/msal-node-extensions";
import { createLogger } from "../utils/logger.js";

const logger = createLogger("token-cache");

/**
 * Per-persona MSAL cache file. Ported from ms-mcp's `token-cache.ts` — same
 * FilePersistence + 0600-permission pattern, but callers of this module MUST
 * pass a path under this service's OWN cache directory
 * (`~/.drive-relay-mcp/token-cache-<persona>.json`), never ms-mcp's, per the
 * Fable review (concurrent writers to the same MSAL cache file corrupt it).
 */
export async function createCachePlugin(cachePath: string): Promise<ICachePlugin> {
  const cacheDir = dirname(cachePath);
  await mkdir(cacheDir, { recursive: true });

  const persistence = await FilePersistence.create(cachePath);
  const plugin = new PersistenceCachePlugin(persistence);

  try {
    await chmod(cachePath, 0o600);
    logger.info({ cacheDir }, "Token cache plugin created with secure permissions");
  } catch (error) {
    logger.warn({ cacheDir, error }, "Failed to set restrictive permissions on token cache file");
  }

  return plugin;
}
