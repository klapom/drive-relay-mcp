import { createLogger } from "./logger.js";

const log = createLogger("idempotency");

const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10 minutes

export interface CachedResult {
  result: unknown;
  timestamp: number;
}

export class IdempotencyCache {
  private cache: Map<string, CachedResult>;
  private readonly ttlMs: number;

  constructor(ttlMs?: number) {
    this.cache = new Map();
    this.ttlMs = ttlMs ?? DEFAULT_TTL_MS;
  }

  /**
   * Build a composite key from tool name, idempotency key, and persona key.
   * personaKey is REQUIRED (unlike ms-mcp's optional userId) — this service's
   * only identity axis is persona, so a missing scope would silently pool
   * every persona's idempotency keys into one namespace.
   */
  private buildKey(toolName: string, idempotencyKey: string, personaKey: string): string {
    return `${personaKey}:${toolName}:${idempotencyKey}`;
  }

  get(toolName: string, idempotencyKey: string, personaKey: string): unknown | undefined {
    this.cleanup();
    const key = this.buildKey(toolName, idempotencyKey, personaKey);
    const entry = this.cache.get(key);
    if (entry === undefined) {
      return undefined;
    }
    log.debug({ toolName, idempotencyKey }, "Idempotency cache hit");
    return entry.result;
  }

  set(toolName: string, idempotencyKey: string, result: unknown, personaKey: string): void {
    this.cleanup();
    const key = this.buildKey(toolName, idempotencyKey, personaKey);
    this.cache.set(key, { result, timestamp: Date.now() });
    log.debug({ toolName, idempotencyKey, cacheSize: this.cache.size }, "Idempotency cache set");
  }

  cleanup(): void {
    const now = Date.now();
    const expiredKeys: string[] = [];
    for (const [key, entry] of this.cache) {
      if (now - entry.timestamp > this.ttlMs) {
        expiredKeys.push(key);
      }
    }
    for (const key of expiredKeys) {
      this.cache.delete(key);
    }
  }

  get size(): number {
    return this.cache.size;
  }
}

export const idempotencyCache = new IdempotencyCache();
