import { UnauthorizedException } from "@nestjs/common";
import { KB_LIMIT_NAME_LIST } from "../../../../../modules/kb/kb.contract.js";
import { KB_LIMIT_ENV, KbLimitsConfig } from "../../../../../modules/kb/limits/kb-limits-config.js";
import {
  InMemoryKbRateStore,
  KB_RATE_LIMIT_NAMES,
  KB_RATE_WEIGHTS,
  KbRateLimiter,
  KbRateStore,
  RATE_WINDOW_MS,
} from "../../../../../modules/kb/limits/kb-rate-limiter.js";
import type { KbRateBucket, KbRateDecision, KbRateEntry } from "../../../../../modules/kb/limits/kb-rate-limiter.js";

const T0 = Date.parse("2026-10-12T10:00:00.000Z");
const cfg = (env: Record<string, string>) => new KbLimitsConfig({ get: (n: string) => env[n] } as never);
const caller = (user = "u1", tenant = "t1") => ({ tenantId: tenant, userId: user });
const refusal = async (p: Promise<unknown>) => (await p.then(() => null, (e) => e)) as { getStatus(): number; getResponse(): any; headers?: Record<string, string> } | null;

describe("InMemoryKbRateStore: sliding window", () => {
  const entry = (key: string, limit: number): KbRateEntry => ({ key, limit });

  it("allows exactly `limit` units per window and refuses the next with a retry hint inside the window", async () => {
    let now = T0;
    const store = new InMemoryKbRateStore(() => now);
    for (let i = 0; i < 5; i += 1) expect(await store.consume([entry("k", 5)], 1, RATE_WINDOW_MS)).toEqual({ ok: true });
    const refused = await store.consume([entry("k", 5)], 1, RATE_WINDOW_MS);
    expect(refused).toMatchObject({ ok: false, entry: "k" });
    const wait = (refused as Extract<KbRateDecision, { ok: false }>).retryAfterMs;
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(RATE_WINDOW_MS);
    now += wait + 1;
    expect(await store.consume([entry("k", 5)], 1, RATE_WINDOW_MS)).toEqual({ ok: true });
  });

  it("slides: units spent early leave first, so a steady trickle is never refused", async () => {
    let now = T0;
    const store = new InMemoryKbRateStore(() => now);
    // 1 unit every 20 s with a limit of 3 per minute: always within the budget
    for (let i = 0; i < 40; i += 1) {
      expect(await store.consume([entry("k", 3)], 1, RATE_WINDOW_MS)).toEqual({ ok: true });
      now += 20_000;
    }
    // a burst of 3 at once is fine, the 4th within the same minute is not
    now += RATE_WINDOW_MS;
    for (let i = 0; i < 3; i += 1) expect((await store.consume([entry("k", 3)], 1, RATE_WINDOW_MS)).ok).toBe(true);
    expect((await store.consume([entry("k", 3)], 1, RATE_WINDOW_MS)).ok).toBe(false);
  });

  it("weights: a call of weight 3 against 2 remaining units is refused and records nothing", async () => {
    const store = new InMemoryKbRateStore(() => T0);
    expect((await store.consume([entry("k", 5)], 3, RATE_WINDOW_MS)).ok).toBe(true);
    expect((await store.consume([entry("k", 5)], 3, RATE_WINDOW_MS)).ok).toBe(false);
    // the refused call left the 2 remaining units alone
    expect((await store.consume([entry("k", 5)], 2, RATE_WINDOW_MS)).ok).toBe(true);
    expect((await store.consume([entry("k", 5)], 1, RATE_WINDOW_MS)).ok).toBe(false);
  });

  it("a weight above the limit can never be accepted", async () => {
    const store = new InMemoryKbRateStore(() => T0);
    expect((await store.consume([entry("k", 2)], 3, RATE_WINDOW_MS)).ok).toBe(false);
  });

  it("checks every entry atomically: one refused entry records nothing on the others", async () => {
    const store = new InMemoryKbRateStore(() => T0);
    expect((await store.consume([entry("user", 10), entry("tenant", 1)], 1, RATE_WINDOW_MS)).ok).toBe(true);
    const refused = await store.consume([entry("user", 10), entry("tenant", 1)], 1, RATE_WINDOW_MS);
    expect(refused).toMatchObject({ ok: false, entry: "tenant" });
    // `user` was charged once only
    for (let i = 0; i < 9; i += 1) expect((await store.consume([entry("user", 10)], 1, RATE_WINDOW_MS)).ok).toBe(true);
    expect((await store.consume([entry("user", 10)], 1, RATE_WINDOW_MS)).ok).toBe(false);
  });

  it("memory is bounded: idle keys are pruned and the map never exceeds maxKeys", async () => {
    let now = T0;
    const store = new InMemoryKbRateStore(() => now, 100);
    for (let i = 0; i < 100; i += 1) await store.consume([entry(`idle-${i}`, 5)], 1, RATE_WINDOW_MS);
    expect(store.size).toBe(100);
    now += 2 * RATE_WINDOW_MS; // every window expired
    await store.consume([entry("fresh", 5)], 1, RATE_WINDOW_MS);
    expect(store.size).toBe(1);
    // a flood of live keys cannot push the map past its bound
    for (let i = 0; i < 1_000; i += 1) await store.consume([entry(`live-${i}`, 5)], 1, RATE_WINDOW_MS);
    expect(store.size).toBeLessThanOrEqual(100);
  });

  it("per key state is at most 12 counters however many units are spent", async () => {
    let now = T0;
    const store = new InMemoryKbRateStore(() => now);
    for (let i = 0; i < 5_000; i += 1) {
      await store.consume([entry("k", 1_000_000)], 1, RATE_WINDOW_MS);
      now += 200;
    }
    const counter = (store as unknown as { counters: Map<string, { slots: unknown[] }> }).counters.get("k")!;
    expect(counter.slots.length).toBeLessThanOrEqual(12);
  });
});

describe("InMemoryKbRateStore: pruning and eviction", () => {
  const entry = (key: string, limit = 5): KbRateEntry => ({ key, limit });

  it("scans for expired keys at most once per slot, not per call", async () => {
    let now = T0;
    const store = new InMemoryKbRateStore(() => now, 1_000);
    const prune = jest.spyOn(store as unknown as { prune: (n: number) => void }, "prune");
    for (let i = 0; i < 500; i += 1) await store.consume([entry(`k-${i}`)], 1, RATE_WINDOW_MS);
    expect(prune.mock.calls.length).toBeLessThanOrEqual(1); // same instant: one slot, one scan
    now += 6_000; // next slot
    await store.consume([entry("again")], 1, RATE_WINDOW_MS);
    await store.consume([entry("again")], 1, RATE_WINDOW_MS);
    expect(prune.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("evicts the least recently used key in O(1) when full, counts it and keeps the bound", async () => {
    const store = new InMemoryKbRateStore(() => T0, 5);
    for (let i = 0; i < 5; i += 1) await store.consume([entry(`k-${i}`)], 1, RATE_WINDOW_MS);
    expect(store.evictions).toBe(0);
    await store.consume([entry("k-0")], 1, RATE_WINDOW_MS); // touch k-0: now most recent
    await store.consume([entry("k-new")], 1, RATE_WINDOW_MS); // evicts k-1, the least recent
    expect(store.size).toBe(5);
    expect(store.evictions).toBe(1);
    const keys = [...(store as unknown as { counters: Map<string, unknown> }).counters.keys()];
    expect(keys).toContain("k-0");
    expect(keys).not.toContain("k-1");
  });

  it("logs evictions at most once per minute, counts only", async () => {
    const { LoggerService } = await import("../../../../../common/logging/logger.service.js");
    const warn = jest.spyOn(LoggerService, "logWarn").mockImplementation(() => undefined);
    let now = T0;
    const store = new InMemoryKbRateStore(() => now, 2);
    for (let i = 0; i < 50; i += 1) await store.consume([entry(`k-${i}`)], 1, RATE_WINDOW_MS);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toMatchObject({ data: { code: "KB_RATE_STORE_EVICTIONS" } });
    now += 61_000;
    for (let i = 0; i < 5; i += 1) await store.consume([entry(`z-${i}`)], 1, RATE_WINDOW_MS);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe("KbRateLimiter source typing (A3)", () => {
  it("accepts only a KbSourceName (a free string is a compile error)", async () => {
    const limiter = new KbRateLimiter();
    await limiter.consume(caller("typed"), "saves", { source: "human" });
    // @ts-expect-error a free string is not a source
    await limiter.consume(caller("typed"), "saves", { source: "mig" });
  });
});

describe("KbRateLimiter", () => {
  function setup(env: Record<string, string> = {}) {
    const clock = { now: T0 };
    const limiter = new KbRateLimiter(new InMemoryKbRateStore(() => clock.now), cfg(env));
    return { limiter, clock };
  }

  it("names the bucket in the error: 429 KB_LIMIT_EXCEEDED, registered limit name, whole-second Retry-After", async () => {
    const { limiter } = setup({ [KB_LIMIT_ENV.movesPerMinute]: "1" });
    await limiter.consume(caller(), "moves");
    const e = (await refusal(limiter.consume(caller(), "moves")))!;
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse()).toMatchObject({ code: "KB_LIMIT_EXCEEDED", details: { limit: "moves_per_minute" } });
    expect(e.headers!["Retry-After"]).toMatch(/^\d+$/);
    expect(Number(e.headers!["Retry-After"])).toBeLessThanOrEqual(60);
  });

  it("every bucket answers a registered limit name", () => {
    for (const name of Object.values(KB_RATE_LIMIT_NAMES)) expect(KB_LIMIT_NAME_LIST).toContain(name);
  });

  it("keys by authenticated user and tenant: users and tenants have separate budgets", async () => {
    const { limiter } = setup({ [KB_LIMIT_ENV.createsPerMinute]: "1", [KB_LIMIT_ENV.tenantRateFactor]: "100" });
    await limiter.consume(caller("a", "t1"), "creates");
    expect(await refusal(limiter.consume(caller("a", "t1"), "creates"))).not.toBeNull();
    await limiter.consume(caller("b", "t1"), "creates"); // same tenant, other user
    await limiter.consume(caller("a", "t2"), "creates"); // same user id in another tenant
  });

  it("the tenant budget caps the sum of its users and says so", async () => {
    const { limiter } = setup({ [KB_LIMIT_ENV.createsPerMinute]: "5", [KB_LIMIT_ENV.tenantRateFactor]: "2" });
    for (const user of ["a", "b"]) for (let i = 0; i < 5; i += 1) await limiter.consume(caller(user), "creates");
    const e = (await refusal(limiter.consume(caller("c"), "creates")))!;
    expect(e.getResponse().details).toMatchObject({ limit: "creates_per_minute", scope: "tenant" });
  });

  it("the migration source is exempt: nothing is recorded, nothing refused", async () => {
    const { limiter } = setup({ [KB_LIMIT_ENV.savesPerMinute]: "1" });
    for (let i = 0; i < 100; i += 1) await limiter.consume(caller(), "saves", { source: "migration" });
    await limiter.consume(caller(), "saves", { source: "human" });
  });

  it("agent and human calls of the same user spend the same budget (an agent acts as the user)", async () => {
    const { limiter } = setup({ [KB_LIMIT_ENV.savesPerMinute]: "4" });
    await limiter.consume(caller(), "saves", { source: "human" });
    await limiter.consume(caller(), "saves", { source: "agent" });
    await limiter.consume(caller(), "saves", { source: "human" });
    await limiter.consume(caller(), "saves", { source: "agent" });
    expect(await refusal(limiter.consume(caller(), "saves", { source: "agent" }))).not.toBeNull();
  });

  it("a caller without tenant or user id is a 401, never a shared key", async () => {
    const { limiter } = setup();
    await expect(limiter.consume({ tenantId: "t1" }, "saves")).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(limiter.consume({ userId: "u" }, "saves")).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(limiter.consume({ tenantId: "", userId: "u" }, "saves")).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it("a fixed retryAfterSeconds overrides the computed one", async () => {
    const { limiter } = setup({ [KB_LIMIT_ENV.uploadsPerMinute]: "1" });
    await limiter.consume(caller(), "uploads", { retryAfterSeconds: 10 });
    const e = (await refusal(limiter.consume(caller(), "uploads", { retryAfterSeconds: 10 })))!;
    expect(e.headers).toEqual({ "Retry-After": "10" });
  });

  it("rejects a non positive or fractional weight (programming error)", async () => {
    const { limiter } = setup();
    await expect(limiter.consume(caller(), "saves", { weight: 0 })).rejects.toThrow();
    await expect(limiter.consume(caller(), "saves", { weight: 1.5 })).rejects.toThrow();
  });

  it("the store is a port: a shared implementation plugs in without touching the limiter", async () => {
    const seen: Array<{ keys: string[]; weight: number; windowMs: number }> = [];
    class SharedStore extends KbRateStore {
      async consume(entries: readonly KbRateEntry[], weight: number, windowMs: number): Promise<KbRateDecision> {
        seen.push({ keys: entries.map((e) => e.key), weight, windowMs });
        return { ok: false, retryAfterMs: 2_500, entry: entries[0].key };
      }
    }
    const limiter = new KbRateLimiter(new SharedStore(), cfg({}));
    const bucket: KbRateBucket = "restores";
    const e = (await refusal(limiter.consume(caller("u9", "t9"), bucket, { weight: 4 })))!;
    expect(seen).toEqual([{ keys: ["kb:user:t9:u9:restores", "kb:tenant:t9:restores"], weight: 4, windowMs: RATE_WINDOW_MS }]);
    expect(e.headers).toEqual({ "Retry-After": "3" });
  });

  it("a purge weighs 4 in the deletes bucket (twice a delete): at the minimum of 4 one purge fits and nothing more (ALY-158 BR-10)", async () => {
    expect(KB_RATE_WEIGHTS.purge).toBe(4);
    expect(KB_RATE_WEIGHTS.purge).toBe(2 * KB_RATE_WEIGHTS.trashDelete);
    const { limiter, clock } = setup({ [KB_LIMIT_ENV.deletesPerMinute]: "4" });
    await limiter.consume(caller(), "deletes", { weight: KB_RATE_WEIGHTS.purge });
    const e = (await refusal(limiter.consume(caller(), "deletes", { weight: KB_RATE_WEIGHTS.trashDelete })))!;
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse().details).toMatchObject({ limit: "deletes_per_minute" });
    expect(Number(e.headers!["Retry-After"])).toBeGreaterThanOrEqual(1);
    clock.now += RATE_WINDOW_MS + 1;
    await limiter.consume(caller(), "deletes", { weight: KB_RATE_WEIGHTS.purge });
  });

  it("defaults: the upload rate is the D-19 30 per minute", async () => {
    const { limiter } = setup();
    for (let i = 0; i < 30; i += 1) await limiter.consume(caller(), "uploads");
    const e = (await refusal(limiter.consume(caller(), "uploads")))!;
    expect(e.getResponse().details.limit).toBe("uploads_per_minute");
  });
});
