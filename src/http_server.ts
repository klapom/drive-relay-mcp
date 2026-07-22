import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import { z } from "zod";
import { GatewayJwtVerifier } from "./auth/gateway-jwt.js";
import { createAuthMiddleware, isBearerAuthorized } from "./auth/http-auth-middleware.js";
import { MsalClient } from "./auth/msal-client.js";
import { loadPersonaScopesFromFile } from "./auth/persona-scopes.js";
import { getCallerIdentity } from "./auth/request-identity.js";
import { createCachePlugin } from "./auth/token-cache.js";
import { startCleanupSweep } from "./cleanup-sweep.js";
import { loadConfig } from "./config.js";
import { handleUploadLocalFile } from "./tools/upload-local-file.js";
import { createLogger } from "./utils/logger.js";

const logger = createLogger("http_server");
const VERSION = "0.1.0";
const GRAPH_BASE_URL = "https://graph.microsoft.com/v1.0";

async function main(): Promise<void> {
  const config = loadConfig();
  loadPersonaScopesFromFile(config.personaScopesPath);

  startCleanupSweep(
    config.sharedUploadsRoot,
    config.cleanupSweep.ttlHours,
    config.cleanupSweep.intervalMs,
  );

  // Separate MSAL account per persona is out of scope for v0.1 — this
  // service uploads on behalf of a single delegated identity (the same
  // mailbox Ferdinand's other Graph tools already act as), cached under
  // this service's OWN token-cache directory (never ms-mcp's — see
  // token-cache.ts docstring).
  const cachePlugin = await createCachePlugin(`${config.tokenCacheDir}/token-cache.json`);
  const msalClient = new MsalClient(
    config.azure.tenantId,
    config.azure.clientId,
    undefined,
    cachePlugin,
  );

  const jwtVerifier =
    config.gateway.jwtMode === "off" || !config.gateway.issuer
      ? undefined
      : new GatewayJwtVerifier({
          issuer: config.gateway.issuer,
          audience: config.gateway.audience,
        });

  const authMiddleware = createAuthMiddleware({
    mode: config.gateway.jwtMode,
    authToken: config.gateway.authToken,
    bootAuthToken: config.gateway.bootAuthToken,
    verifier: jwtVerifier,
    logger,
  });

  const isAuthorized = (req: express.Request): boolean => {
    if (!config.gateway.authToken && !config.gateway.bootAuthToken) return true;
    return isBearerAuthorized(req.headers.authorization, [
      config.gateway.authToken,
      config.gateway.bootAuthToken,
    ]);
  };

  const app = express();
  app.use(express.json());

  const sessions = new Map<string, StreamableHTTPServerTransport>();

  app.get("/health", (_req, res) => {
    res.json({ status: "ok", sessions: sessions.size });
  });

  const createTransport = async (): Promise<StreamableHTTPServerTransport> => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, transport);
        logger.info({ sessionId: id }, "MCP session opened");
      },
    });
    transport.onclose = () => {
      const id = transport.sessionId;
      if (id) {
        sessions.delete(id);
        logger.info({ sessionId: id }, "MCP session closed");
      }
    };

    const server = new McpServer({ name: "drive-relay-mcp", version: VERSION });
    server.tool(
      "upload_local_file",
      "Upload a file that already exists on this persona's local shared-uploads directory to OneDrive, without round-tripping its bytes through a tool-call argument. Requires confirm=true to actually upload — without it, returns a preview.",
      {
        file_name: z
          .string()
          .describe("Filename only (no path) inside this persona's shared-uploads directory."),
        folder_path: z.string().describe("Destination OneDrive folder path, e.g. /Belege/2026_07."),
        target_file_name: z
          .string()
          .optional()
          .describe("Rename on upload; defaults to file_name."),
        confirm: z.boolean().describe("Must be true to actually upload."),
        idempotency_key: z.string().optional(),
        keep_source: z
          .boolean()
          .optional()
          .describe("Keep the local file after a successful upload (default: delete it)."),
        graph_user_id: z.string().optional(),
        target_persona_key: z
          .string()
          .optional()
          .describe("Operator identity only: which persona's directory to read from."),
      },
      async (params) =>
        handleUploadLocalFile(params, {
          sharedUploadsRoot: config.sharedUploadsRoot,
          graphBaseUrl: GRAPH_BASE_URL,
          getAccessToken: () => msalClient.getAccessToken(),
        }),
    );

    await server.connect(transport);
    return transport;
  };

  app.all("/mcp", authMiddleware, async (req, res) => {
    if (config.gateway.jwtMode !== "enforce" && !isAuthorized(req)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    if (req.method === "DELETE") {
      if (sessionId) {
        const t = sessions.get(sessionId);
        if (t) {
          await t.close();
          sessions.delete(sessionId);
        }
      }
      res.status(200).end();
      return;
    }

    const existing = sessionId ? sessions.get(sessionId) : undefined;
    const transport = existing ?? (await createTransport());
    const identity = getCallerIdentity();
    if (identity) {
      logger.debug({ sessionId, personaKey: identity.personaKey }, "mcp request");
    }
    await transport.handleRequest(req, res, req.body);
  });

  const httpServer = createServer(app);
  httpServer.listen(config.port, "0.0.0.0", () => {
    logger.info(
      { port: config.port, jwtMode: config.gateway.jwtMode },
      "drive-relay-mcp listening",
    );
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, "shutting down");
    httpServer.close(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((error) => {
  logger.error({ error }, "fatal startup error");
  process.exit(1);
});
