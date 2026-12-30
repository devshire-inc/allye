/**
 * ALY-40 AC-07 / BR-06 / D-07: fixed-window limiter for signed upload URLs, 30 per minute per user and
 * 300 per minute per tenant.
 *
 * Approximate by design (D-07): the state is in memory, in fixed windows.
 *
 * Only allowed attempts consume budget: a rejected attempt changes no counter, so one user hammering
 * the endpoint cannot burn the tenant budget of the others.
 *
 * Memory is bounded to maxKeys windows. All windows have the same length and are re-inserted at the
 * tail when they restart, so insertion order is expiry order: at the cap the oldest insertion is
 * evicted (an evicted key simply starts a fresh window).
 */
export const SIGNING_WINDOW_MS = 60_000;
export const SIGNING_USER_LIMIT = 30;
export const SIGNING_TENANT_LIMIT = 300;
export const MAX_RATE_LIMIT_KEYS = 10_000;

interface Window {
  count: number;
  resetAt: number;
}

export class SigningRateLimiter {
  private readonly windows = new Map<string, Window>();

  constructor(
    private readonly userLimit = SIGNING_USER_LIMIT,
    private readonly tenantLimit = SIGNING_TENANT_LIMIT,
    private readonly windowMs = SIGNING_WINDOW_MS,
    private readonly maxKeys = MAX_RATE_LIMIT_KEYS,
  ) {}

  /** Number of tracked windows (exposed for tests of the memory bound). */
  get size(): number {
    return this.windows.size;
  }

  /** True and consumes one unit of both budgets when allowed; false (nothing consumed) otherwise. */
  consume(tenantId: string, userId: string, now: number = Date.now()): boolean {
    const tenantKey = `t:${tenantId}`;
    const userKey = `u:${tenantId}:${userId}`;
    const tenant = this.live(tenantKey, now);
    const user = this.live(userKey, now);
    if ((tenant && tenant.count >= this.tenantLimit) || (user && user.count >= this.userLimit)) return false;

    this.bump(tenantKey, tenant, now);
    this.bump(userKey, user, now);
    return true;
  }

  private live(key: string, now: number): Window | undefined {
    const current = this.windows.get(key);
    if (current && current.resetAt <= now) {
      this.windows.delete(key);
      return undefined;
    }
    return current;
  }

  private bump(key: string, current: Window | undefined, now: number): void {
    if (current) {
      current.count += 1;
      return;
    }
    if (this.windows.size >= this.maxKeys) {
      this.windows.delete(this.windows.keys().next().value as string);
    }
    this.windows.set(key, { count: 1, resetAt: now + this.windowMs });
  }
}

/**
 * ALY-238.5 AC-21 / BR-13: fixed-window cap on signed upload URLs per tenant per hour. Same D-07
 * approximations as above. Memory is bounded to maxKeys tenant windows; at the cap the oldest
 * insertion is evicted.
 */
export const SIGNING_HOURLY_WINDOW_MS = 3_600_000;
export const SIGNING_TENANT_HOURLY_LIMIT = 100;

export class TenantHourlyLimiter {
  private readonly windows = new Map<string, Window>();

  constructor(
    private readonly limit = SIGNING_TENANT_HOURLY_LIMIT,
    private readonly windowMs = SIGNING_HOURLY_WINDOW_MS,
    private readonly maxKeys = MAX_RATE_LIMIT_KEYS,
  ) {}

  get size(): number {
    return this.windows.size;
  }

  /** True and consumes one unit when allowed; false (nothing consumed) otherwise. */
  consume(tenantId: string, now: number = Date.now()): boolean {
    const current = this.windows.get(tenantId);
    if (current && current.resetAt > now) {
      if (current.count >= this.limit) return false;
      current.count += 1;
      return true;
    }
    this.windows.delete(tenantId);
    if (this.windows.size >= this.maxKeys) {
      this.windows.delete(this.windows.keys().next().value as string);
    }
    this.windows.set(tenantId, { count: 1, resetAt: now + this.windowMs });
    return true;
  }
}
