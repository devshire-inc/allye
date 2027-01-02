import type { ThrottlerStorage } from "@nestjs/throttler";

interface Window {
  hits: number;
  expiresAt: number;
}

/**
 * In-memory counters of the global rate limit. Every request counts for `ttl` milliseconds, a refused one too, so a
 * client that keeps trying stays refused. The default storage of @nestjs/throttler 6 differs: it blocks for a whole
 * new window, lets a client that never stops trying through again after it, and the end of one block also cancels the
 * expiry of the hits of every other client.
 */
export class RollingWindowThrottlerStorage implements ThrottlerStorage {
  private readonly windows = new Map<string, Window>();

  async increment(key: string, ttl: number, limit: number) {
    const now = Date.now();
    const window = this.windows.get(key) ?? { hits: 0, expiresAt: now + ttl };
    this.windows.set(key, window);
    if (window.expiresAt - now < 1000) window.expiresAt = now + ttl;
    window.hits += 1;
    setTimeout(() => {
      window.hits -= 1;
      if (window.hits === 0) this.windows.delete(key);
    }, ttl).unref();
    // Whole seconds, for the X-RateLimit-Reset and Retry-After headers
    const timeToExpire = Math.floor((window.expiresAt - now) / 1000);
    return { totalHits: window.hits, timeToExpire, isBlocked: window.hits > limit, timeToBlockExpire: timeToExpire };
  }
}
