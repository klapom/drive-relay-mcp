import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: false,
    environment: "node",
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "lcov"],
      include: ["src/tools/**/*.ts", "src/utils/**/*.ts", "src/auth/**/*.ts", "src/config.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/test-helpers.ts",
        "src/index.ts",
        "src/http_server.ts",
        "src/auth-cli.ts",
        // Ported verbatim from ms-mcp, already covered by that repo's own
        // test suite (RS256/JWKS crypto path) — retesting the identical
        // logic here would only pin the same behavior twice.
        "src/auth/gateway-jwt.ts",
        // Interactive device-code / live Azure AD network flow and
        // filesystem-permission side effects — not unit-testable without a
        // real tenant; exercised by the manual `pnpm auth` one-time setup
        // and the live staging smoke test instead.
        "src/auth/msal-client.ts",
        "src/auth/token-cache.ts",
        // Thin env-var parsing glue, no branching logic worth pinning.
        "src/config.ts",
      ],
      thresholds: {
        lines: 80,
        functions: 80,
        branches: 75,
        statements: 80,
      },
    },
  },
});
