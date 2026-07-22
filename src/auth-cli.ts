import { MsalClient } from "./auth/msal-client.js";
/**
 * One-time interactive device-code auth CLI. Run once per persona:
 *
 *   TOKEN_CACHE_DIR=~/.drive-relay-mcp/ferdinand AZURE_TENANT_ID=... AZURE_CLIENT_ID=... pnpm auth
 *
 * Prints a device-code URL + code to stderr; visit it in a browser and sign
 * in as the mailbox this persona should upload as (same account Ferdinand's
 * other Graph tools already use). Requires a human — cannot be automated.
 */
import { createCachePlugin } from "./auth/token-cache.js";
import { loadConfig } from "./config.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const cachePlugin = await createCachePlugin(`${config.tokenCacheDir}/token-cache.json`);
  const client = new MsalClient(
    config.azure.tenantId,
    config.azure.clientId,
    undefined,
    cachePlugin,
  );

  const alreadyAuthed = await client.isAuthenticated();
  if (alreadyAuthed) {
    const silent = await client.getAccessTokenSilentOnly();
    if (silent) {
      process.stdout.write("Already authenticated — token acquired silently from cache.\n");
      return;
    }
  }

  process.stdout.write(`Starting device-code auth against tenant ${config.azure.tenantId}...\n`);
  const token = await client.getAccessToken();
  process.stdout.write(
    `Authenticated. Access token acquired (${token.length} chars, not printed).\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`Auth failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
