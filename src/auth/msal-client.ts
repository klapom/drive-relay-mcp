import {
  type AccountInfo,
  type AuthenticationResult,
  type DeviceCodeRequest,
  type ICachePlugin,
  PublicClientApplication,
} from "@azure/msal-node";
import { createLogger } from "../utils/logger.js";

const logger = createLogger("auth");

export class AuthTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthTokenError";
  }
}

/** Minimal scope set — this service only ever calls Files.ReadWrite (OneDrive upload). */
const DEFAULT_SCOPES = ["User.Read", "Files.ReadWrite"];

/**
 * MSAL client for Graph auth, ported from ms-mcp's `msal-client.ts` with the
 * scope list trimmed to what this single-purpose service actually needs.
 * Deliberately uses its OWN token cache file (see `token-cache.ts` /
 * `~/.drive-relay-mcp/`), never ms-mcp's — two independent processes writing
 * the same MSAL cache file would corrupt each other.
 */
export class MsalClient {
  readonly tenantId: string;
  readonly clientId: string;
  private pca: PublicClientApplication;
  private account: AccountInfo | null = null;
  private scopes: string[];

  constructor(tenantId: string, clientId: string, scopes?: string[], cachePlugin?: ICachePlugin) {
    this.tenantId = tenantId;
    this.clientId = clientId;
    this.scopes = scopes ?? DEFAULT_SCOPES;

    this.pca = new PublicClientApplication({
      auth: {
        clientId,
        authority: `https://login.microsoftonline.com/${tenantId}`,
      },
      ...(cachePlugin ? { cache: { cachePlugin } } : {}),
    });

    logger.info({ tenantId }, "MsalClient initialized");
  }

  async getAccessToken(): Promise<string> {
    const silent = await this.tryAcquireSilent();
    if (silent) return silent;
    const result = await this.acquireTokenByDeviceCode();
    return result.accessToken;
  }

  async getAccessTokenSilentOnly(): Promise<string | null> {
    return this.tryAcquireSilent();
  }

  private async acquireTokenByDeviceCode(): Promise<AuthenticationResult> {
    const request: DeviceCodeRequest = {
      scopes: this.scopes,
      deviceCodeCallback: (response) => {
        process.stderr.write(`\n${response.message}\n\n`);
        logger.info("Device code flow initiated");
      },
    };

    const result = await this.pca.acquireTokenByDeviceCode(request);
    if (!result) {
      throw new Error("Device code flow returned no result");
    }
    this.account = result.account;
    logger.info("Authentication successful");
    return result;
  }

  private async tryAcquireSilent(): Promise<string | null> {
    if (this.account) {
      try {
        const result = await this.pca.acquireTokenSilent({
          account: this.account,
          scopes: this.scopes,
        });
        if (result?.accessToken) return result.accessToken;
      } catch (error: unknown) {
        this.handleSilentError(error);
      }
    }

    const accounts = await this.pca.getTokenCache().getAllAccounts();
    if (accounts.length > 0) {
      this.account = accounts[0] ?? null;
      try {
        const result = await this.pca.acquireTokenSilent({
          account: this.account as AccountInfo,
          scopes: this.scopes,
        });
        if (result?.accessToken) return result.accessToken;
      } catch (error: unknown) {
        this.handleSilentError(error);
      }
    }

    return null;
  }

  private handleSilentError(error: unknown): void {
    const msg = error instanceof Error ? error.message : String(error);
    if (
      msg.includes("invalid_grant") ||
      msg.includes("AADSTS65001") ||
      msg.includes("AADSTS50076")
    ) {
      logger.warn("Token invalid — scopes may have changed or consent was revoked");
      throw new AuthTokenError("Authentication token is invalid. Re-authenticate: pnpm auth login");
    }
    logger.debug("Silent token acquisition failed");
  }

  async isAuthenticated(): Promise<boolean> {
    if (this.account) return true;
    const accounts = await this.pca.getTokenCache().getAllAccounts();
    if (accounts.length > 0) {
      this.account = accounts[0] ?? null;
      return true;
    }
    return false;
  }

  async logout(): Promise<void> {
    if (this.account) {
      const cache = this.pca.getTokenCache();
      await cache.removeAccount(this.account);
      this.account = null;
      logger.info("Logged out");
    }
  }
}
