/**
 * Per-tenant fairness and spend guards for the LLM gateway (ALY-37 AC-10,
 * AC-21). Both are PROCESS-LOCAL (per instance) and in memory.
 */
import { LimiterError, type LimiterHandle } from "./rate-limiter.js";

/**
 * Shared bucket for calls that carry no tenant id. Fail CLOSED: missing data
 * is never an exemption, so context-less calls are capped (quota) and charged
 * (spend cap) as one pseudo tenant. If system jobs ever need an exemption it
 * must be an explicit opt-in on the call, not the absence of an id.
 */
export const UNTENANTED = "__untenanted__";

function bucket(tenantId: string | undefined): string {
  return tenantId ? tenantId : UNTENANTED;
}

export interface TenantQuotaConfig {
  /** Max slots (in flight + queued) one tenant may occupy per key. */
  maxPerTenant: number;
}

/**
 * Simple per-tenant cap ahead of the limiter: a tenant may hold at most
 * `maxPerTenant` of the shared capacity (in flight + waiting) per key; the
 * excess is rejected immediately as RateLimited, so a flood from one tenant
 * can never fill the whole queue and starve the others. It is a share of the
 * TOTAL capacity, not a fair-share scheduler: two active tenants at 0.5 can
 * together fill it. Calls with no tenant id share the UNTENANTED bucket.
 */
export class TenantQuota {
  private readonly held = new Map<string, number>();

  constructor(private readonly config: TenantQuotaConfig) {}

  /**
   * Derive the per-tenant cap from the limiter capacity and a 0<share<=1:
   * max(1, ceil(capacity * share)), so a lone tenant is never below 1 and the
   * default 32 + 64 at 0.5 gives 48.
   */
  static maxPerTenant(capacity: number, share: number): number {
    return Math.max(1, Math.ceil(capacity * share));
  }

  /** Introspection: number of live (key, tenant) buckets; zero when idle. */
  get trackedBuckets(): number {
    return this.held.size;
  }

  holding(key: string, tenantId: string | undefined): number {
    return this.held.get(`${key}\u0000${bucket(tenantId)}`) ?? 0;
  }

  enter(key: string, tenantId: string | undefined, retryAfterMs: number): LimiterHandle {
    const k = `${key}\u0000${bucket(tenantId)}`;
    const n = this.held.get(k) ?? 0;
    if (n >= this.config.maxPerTenant) {
      throw new LimiterError("RateLimited", "tenant_quota", retryAfterMs);
    }
    this.held.set(k, n + 1);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        const cur = (this.held.get(k) ?? 0) - 1;
        if (cur <= 0) this.held.delete(k);
        else this.held.set(k, cur);
      },
    };
  }
}

/**
 * Per-tenant daily spend cap in USD, reset at the UTC day change. Soft cap:
 * checked before a call and charged after it, so calls already in flight can
 * overshoot by their own cost. A null/non-finite cost (direct Gemini does not
 * report one) counts nothing, so the cap is only meaningful for OpenRouter.
 * A cap <= 0 disables the guard. Context-less calls share the UNTENANTED
 * bucket. Success-only and in memory: it resets on restart.
 */
export class DailySpendCap {
  private day = "";
  private readonly spent = new Map<string, number>();

  constructor(
    private readonly capUsd: number,
    private readonly now: () => number = Date.now,
  ) {}

  get enabled(): boolean {
    return this.capUsd > 0;
  }

  private roll(): void {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.spent.clear();
    }
  }

  isExceeded(tenantId: string | undefined): boolean {
    if (!this.enabled) return false;
    this.roll();
    return (this.spent.get(bucket(tenantId)) ?? 0) >= this.capUsd;
  }

  /** Amount recorded today for a tenant (the caller must pass a real tenant id). */
  usage(tenantId: string): number {
    this.roll();
    return this.spent.get(bucket(tenantId)) ?? 0;
  }

  record(tenantId: string | undefined, costUsd: number | null | undefined): void {
    if (!this.enabled) return;
    if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd <= 0) return;
    this.roll();
    const b = bucket(tenantId);
    this.spent.set(b, (this.spent.get(b) ?? 0) + costUsd);
  }
}
