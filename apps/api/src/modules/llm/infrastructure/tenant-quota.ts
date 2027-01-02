/**
 * Per-tenant fairness guard for the LLM gateway (ALY-37 AC-10), PROCESS-LOCAL (per instance) and in memory. The daily
 * budget is in ai-budget.ts.
 */
import { LimiterError, type LimiterHandle } from "./rate-limiter.js";

/**
 * Shared bucket for calls that carry no tenant id. Fail CLOSED: missing data
 * is never an exemption, so context-less calls are capped as one pseudo tenant. If system jobs ever need an exemption it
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
