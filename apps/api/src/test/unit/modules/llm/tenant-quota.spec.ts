/** ALY-37.5 — per-tenant quota (AC-10). */
import { TenantQuota } from "../../../../modules/llm/infrastructure/tenant-quota";
import { LimiterError } from "../../../../modules/llm/infrastructure/rate-limiter";

describe("TenantQuota", () => {
  it("caps one tenant while another keeps its share", () => {
    const q = new TenantQuota({ maxPerTenant: 2 });
    q.enter("k", "A", 1000);
    q.enter("k", "A", 1000);
    expect(() => q.enter("k", "A", 1000)).toThrow(LimiterError);
    try {
      q.enter("k", "A", 777);
    } catch (e) {
      expect(e).toMatchObject({ kind: "RateLimited", reason: "tenant_quota", retryAfterMs: 777 });
    }
    expect(() => q.enter("k", "B", 1000)).not.toThrow();
  });

  it("drops the bucket entry when its count reaches zero", () => {
    const q = new TenantQuota({ maxPerTenant: 3 });
    const a = q.enter("k", "A", 1);
    const b = q.enter("k", "A", 1);
    const c = q.enter("k", undefined, 1);
    expect(q.trackedBuckets).toBe(2);
    a.release();
    b.release();
    expect(q.trackedBuckets).toBe(1);
    c.release();
    expect(q.trackedBuckets).toBe(0);
  });

  it("frees the place on release (idempotent)", () => {
    const q = new TenantQuota({ maxPerTenant: 1 });
    const h = q.enter("k", "A", 1);
    h.release();
    h.release();
    expect(q.holding("k", "A")).toBe(0);
    expect(() => q.enter("k", "A", 1)).not.toThrow();
  });

  it("fails closed: calls without a tenant id share ONE capped bucket", () => {
    const q = new TenantQuota({ maxPerTenant: 2 });
    q.enter("k", undefined, 1);
    q.enter("k", "", 1);
    expect(() => q.enter("k", undefined, 1)).toThrow(LimiterError);
    expect(() => q.enter("k", "A", 1)).not.toThrow();
  });

  it("scopes per key", () => {
    const q = new TenantQuota({ maxPerTenant: 1 });
    q.enter("llm", "A", 1);
    expect(() => q.enter("embedding", "A", 1)).not.toThrow();
  });

  it("a double release of one handle does not free another holder's place", () => {
    const q = new TenantQuota({ maxPerTenant: 2 });
    const h1 = q.enter("k", "A", 1);
    q.enter("k", "A", 1);
    h1.release();
    h1.release();
    expect(q.holding("k", "A")).toBe(1);
    q.enter("k", "A", 1);
    expect(() => q.enter("k", "A", 1)).toThrow(LimiterError);
  });

  it("derives a per-tenant cap from capacity and share (min 1)", () => {
    expect(TenantQuota.maxPerTenant(96, 0.5)).toBe(48);
    expect(TenantQuota.maxPerTenant(1, 0.1)).toBe(1);
    expect(TenantQuota.maxPerTenant(5, 0.5)).toBe(3); // ceil, not floor
    expect(TenantQuota.maxPerTenant(3, 0.5)).toBe(2);
  });
});
