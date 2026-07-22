/**
 * Stdio entrypoint — present for parity with the other MCP repos' scaffold
 * convention, but this service is deployed exclusively behind mcp-gateway
 * over HTTP (`http_server.ts`); stdio mode has no persona-JWT identity to
 * bind, so `upload_local_file` always resolves `requireAuthorizedPersona()`
 * as unauthorized here. Kept minimal on purpose.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createLogger } from "./utils/logger.js";

const logger = createLogger("index");
const VERSION = "0.1.0";

async function main(): Promise<void> {
  const server = new McpServer({ name: "drive-relay-mcp", version: VERSION });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("drive-relay-mcp stdio transport connected");
}

main().catch((error) => {
  logger.error({ error }, "fatal startup error");
  process.exit(1);
});
