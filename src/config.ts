import { z } from "zod";

const ConfigSchema = z.object({
  port: z.number().default(8110),
  logLevel: z.string().default("info"),
  gateway: z.object({
    issuer: z.string(),
    jwtMode: z.enum(["off", "shadow", "enforce"]).default("enforce"),
    audience: z.string().default("pommer-drive-relay-mcp"),
    authToken: z.string().optional(),
    bootAuthToken: z.string().optional(),
  }),
  azure: z.object({
    tenantId: z.string().min(1, "AZURE_TENANT_ID is required"),
    clientId: z.string().min(1, "AZURE_CLIENT_ID is required"),
  }),
  personaScopesPath: z.string().default("config/persona-scopes.json"),
  sharedUploadsRoot: z.string().default("/home/admin/hermes-shared-uploads"),
  tokenCacheDir: z.string(),
  cleanupSweep: z.object({
    ttlHours: z.number().default(24),
    intervalMs: z.number().default(60 * 60 * 1000),
  }),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return ConfigSchema.parse({
    port: env.PORT ? Number(env.PORT) : undefined,
    logLevel: env.LOG_LEVEL,
    gateway: {
      issuer: env.GATEWAY_ISSUER ?? "",
      jwtMode: env.GATEWAY_JWT_MODE,
      audience: env.GATEWAY_AUDIENCE,
      authToken: env.AUTH_TOKEN,
      bootAuthToken: env.BOOT_AUTH_TOKEN,
    },
    azure: {
      tenantId: env.AZURE_TENANT_ID ?? "",
      clientId: env.AZURE_CLIENT_ID ?? "",
    },
    personaScopesPath: env.PERSONA_SCOPES_PATH,
    sharedUploadsRoot: env.SHARED_UPLOADS_ROOT,
    tokenCacheDir: env.TOKEN_CACHE_DIR ?? `${process.env.HOME}/.drive-relay-mcp`,
    cleanupSweep: {
      ttlHours: env.CLEANUP_TTL_HOURS ? Number(env.CLEANUP_TTL_HOURS) : undefined,
      intervalMs: env.CLEANUP_INTERVAL_MS ? Number(env.CLEANUP_INTERVAL_MS) : undefined,
    },
  });
}
