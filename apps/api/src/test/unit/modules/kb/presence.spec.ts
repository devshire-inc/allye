import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { HttpException } from "@nestjs/common";
import { KbInFlightCounter } from "../../../../modules/kb/limits/kb-in-flight.js";
import { KB_LIMIT_ENV, KbLimitsConfig } from "../../../../modules/kb/limits/kb-limits-config.js";
import { KbRateLimiter } from "../../../../modules/kb/limits/kb-rate-limiter.js";
import { KbPresenceService } from "../../../../modules/kb/presence/presence.service.js";
import { KB_PRESENCE_LIMITS, KB_PRESENCE_TTL_MS, KbPresenceStore } from "../../../../modules/kb/presence/presence-store.js";
import type { KbPrincipal } from "../../../../modules/kb/policy/kb-policy.types.js";

const T0 = Date.parse("2026-10-12T10:00:00.000Z");

function makeStore(limits: Partial<typeof KB_PRESENCE_LIMITS> = {}) {
  // `now` drives the monotonic source; `wallSkew` moves only the wall clock (an NTP or manual step).
  const clock = { now: T0, wallSkew: 0 };
  const store = new KbPresenceStore();
  store.monotonic = () => clock.now;
  store.clock = () => clock.now + clock.wallSkew;
  store.limits = { ...KB_PRESENCE_LIMITS, ...limits };
  return { store, clock };
}
const ids = (editors: Array<{ user_id: string }>) => editors.map((e) => e.user_id);

describe("KbPresenceStore (AC-17, D-24)", () => {
  it("lists the other editors without the caller, most recent first", () => {
    const { store, clock } = makeStore();
    store.beat("t1", "p1", "ana");
    clock.now += 5_000;
    store.beat("t1", "p1", "bob");
    clock.now += 5_000;
    expect(ids(store.beat("t1", "p1", "cy"))).toEqual(["bob", "ana"]);
    expect(ids(store.beat("t1", "p1", "ana"))).toEqual(["cy", "bob"]);
    expect(store.beat("t1", "p1", "ana")[0].last_seen_at).toBe(new Date(T0 + 10_000).toISOString());
  });

  it("expires an entry after the TTL (45 s) with the injected clock, and sweeps it from memory", () => {
    const { store, clock } = makeStore();
    store.beat("t1", "p1", "ana");
    clock.now += KB_PRESENCE_TTL_MS - 1;
    expect(ids(store.beat("t1", "p1", "bob"))).toEqual(["ana"]);
    clock.now += 1;
    expect(ids(store.beat("t1", "p1", "bob"))).toEqual([]);
    expect(store.size).toBe(1);
    clock.now += 10 * KB_PRESENCE_TTL_MS;
    store.sweep();
    expect(store.size).toBe(0);
  });

  it("a heartbeat refreshes the TTL", () => {
    const { store, clock } = makeStore();
    store.beat("t1", "p1", "ana");
    for (let i = 0; i < 5; i += 1) {
      clock.now += 30_000;
      store.beat("t1", "p1", "ana");
    }
    expect(ids(store.beat("t1", "p1", "bob"))).toEqual(["ana"]);
  });

  it("rate limit: a beat sooner than the minimum interval does not refresh the entry", () => {
    const { store, clock } = makeStore();
    store.beat("t1", "p1", "ana");
    clock.now += 1_000;
    store.beat("t1", "p1", "ana");
    expect(store.beat("t1", "p1", "bob")[0].last_seen_at).toBe(new Date(T0).toISOString());
    clock.now += 1_000;
    store.beat("t1", "p1", "ana");
    expect(store.beat("t1", "p1", "bob")[0].last_seen_at).toBe(new Date(T0 + 2_000).toISOString());
    expect(store.size).toBe(2);
  });

  it("never leaks across tenants or pages, even with the same ids", () => {
    const { store } = makeStore();
    store.beat("t1", "p1", "ana");
    store.beat("t2", "p1", "mallory");
    store.beat("t1", "p2", "eve");
    expect(ids(store.beat("t1", "p1", "bob"))).toEqual(["ana"]);
    expect(ids(store.beat("t2", "p1", "bob"))).toEqual(["mallory"]);
    expect(ids(store.beat("t2", "p9", "bob"))).toEqual([]);
    // the same user id in two tenants is two distinct entries
    store.beat("t2", "p1", "ana");
    expect(ids(store.beat("t1", "p1", "zed"))).toEqual(["ana", "bob"]);
  });

  it("caps per user: a user on more pages than the cap loses its own oldest entry only", () => {
    const { store, clock } = makeStore({ perUser: 3 });
    store.beat("t1", "other", "bob");
    for (const p of ["p1", "p2", "p3", "p4"]) {
      clock.now += 1_000;
      store.beat("t1", p, "ana");
    }
    expect(store.size).toBe(4); // bob + ana x3
    expect(ids(store.beat("t1", "p1", "cy"))).toEqual([]); // p1 (oldest) was evicted
    expect(ids(store.beat("t1", "p4", "cy"))).toEqual(["ana"]);
    expect(ids(store.beat("t1", "other", "cy"))).toEqual(["bob"]);
  });

  it("caps per page: the least recently refreshed editor is evicted, deterministically", () => {
    const run = () => {
      const { store, clock } = makeStore({ perPage: 3 });
      for (const u of ["u1", "u2", "u3"]) {
        store.beat("t1", "p1", u);
        clock.now += 1_000;
      }
      store.beat("t1", "p1", "u1"); // refresh u1: u2 is now the oldest
      clock.now += 1_000;
      store.beat("t1", "p1", "u4");
      return ids(store.beat("t1", "p1", "u1")).sort(); // u1 is a member: it does not add an entry
    };
    expect(run()).toEqual(["u3", "u4"]);
    expect(run()).toEqual(run());
  });

  it("caps per tenant and globally; memory never exceeds the hard cap and indexes are emptied", () => {
    const { store, clock } = makeStore({ perTenant: 5, global: 8, perUser: 100, perPage: 100 });
    for (let i = 0; i < 50; i += 1) {
      clock.now += 1_000;
      store.beat("tA", `p${i % 7}`, `u${i}`);
      expect(store.size).toBeLessThanOrEqual(5);
    }
    for (let i = 0; i < 50; i += 1) {
      clock.now += 1_000;
      store.beat(`t${i % 4}`, "p", `u${i}`);
      expect(store.size).toBeLessThanOrEqual(8);
    }
    clock.now += 10 * KB_PRESENCE_TTL_MS;
    store.sweep();
    expect(store.size).toBe(0);
    // after a full sweep nothing of the indexes remains
    const internals = store as unknown as Record<string, Map<string, unknown>>;
    expect([internals.byUser.size, internals.byPage.size, internals.byTenant.size]).toEqual([0, 0, 0]);
  });

  it("a wall clock step changes last_seen_at only: the TTL, the sweep and the order follow the monotonic source", () => {
    const { store, clock } = makeStore();
    store.beat("t1", "p1", "ana");
    clock.wallSkew = -3_600_000; // the wall clock jumps an hour back
    clock.now += 10_000;
    const seen = store.beat("t1", "p1", "bob");
    expect(ids(seen)).toEqual(["ana"]);
    expect(seen[0].last_seen_at).toBe(new Date(T0).toISOString());
    clock.now += KB_PRESENCE_TTL_MS - 10_000;
    expect(ids(store.beat("t1", "p1", "bob"))).toEqual([]); // ana expired on the monotonic clock
    expect(store.size).toBe(1);
  });

  it("a refresh reorders the sweep: A refreshed stays, B stale behind it expires (A created first)", () => {
    const { store, clock } = makeStore();
    store.beat("t1", "p1", "A");
    clock.now += 10_000;
    store.beat("t1", "p1", "B");
    clock.now += 30_000;
    store.beat("t1", "p1", "A"); // A is refreshed at +40 s, B was seen at +10 s
    clock.now += 20_000; // +60 s: B (age 50 s) is expired, A (age 20 s) is not
    expect(ids(store.beat("t1", "p1", "viewer"))).toEqual(["A"]);
    expect(store.size).toBe(2); // A and viewer; B swept from the front
    clock.now += 30_000;
    expect(ids(store.beat("t1", "p1", "viewer"))).toEqual([]); // A expired now
  });

  it("per-user cap evicts by refresh order, not creation order", () => {
    const { store, clock } = makeStore({ perUser: 2 });
    store.beat("t1", "p1", "ana");
    clock.now += 3_000;
    store.beat("t1", "p2", "ana");
    clock.now += 3_000;
    store.beat("t1", "p1", "ana"); // p1 refreshed: p2 is now the oldest
    clock.now += 3_000;
    store.beat("t1", "p3", "ana"); // evicts p2, not p1
    expect(ids(store.beat("t1", "p1", "v"))).toEqual(["ana"]);
    expect(ids(store.beat("t1", "p2", "v"))).toEqual([]);
    expect(ids(store.beat("t1", "p3", "v"))).toEqual(["ana"]);
  });

  it("a source that goes backwards never returns an expired entry and the entry is swept once the front expires", () => {
    const { store, clock } = makeStore();
    store.beat("t1", "p1", "ana");
    clock.now -= 2 * KB_PRESENCE_TTL_MS; // defensive: monotonic should never do this
    expect(() => store.beat("t1", "p1", "bob")).not.toThrow();
    expect(ids(store.beat("t1", "p1", "cy"))).toEqual(["bob"]); // ana is a TTL ahead: stale, not shown
    expect(store.size).toBeLessThanOrEqual(2);
    clock.now += 4 * KB_PRESENCE_TTL_MS;
    store.sweep();
    expect(store.size).toBe(0);
  });
});

describe("presence never gates a save (AC-17)", () => {
  const SRC = join(__dirname, "..", "..", "..", "..");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? files(full) : full.endsWith(".ts") ? [full] : [];
    });

  // Any module specifier that reaches into the presence folder: file, folder index, or without .js.
  const REACHES_PRESENCE = /from\s+["'][^"']*presence\/[^"']*["']|from\s+["'][^"']*presence["']|from\s+["'][^"']*\/presence\/index(\.js)?["']/;

  it("the scan pattern flags index imports, imports without .js and the service file", () => {
    for (const sample of [
      'import { X } from "../presence/index.js";',
      'import { X } from "../presence/presence-store";',
      'import { X } from "../presence/presence.service.js";',
      'import { X } from "./presence";',
    ]) {
      expect(REACHES_PRESENCE.test(sample)).toBe(true);
    }
    expect(REACHES_PRESENCE.test('import { X } from "../pages/save-hooks.js";')).toBe(false);
  });

  it("no source outside modules/kb/presence imports the presence store or service (only kb.module.ts registers them)", () => {
    const offenders = files(SRC)
      .filter((f) => !f.includes(`${join("src", "test")}`) && !f.includes(`${join("kb", "presence")}`))
      .filter((f) => !f.endsWith(join("kb", "kb.module.ts")))
      .filter((f) => REACHES_PRESENCE.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
});

describe("KbPresenceService (AC-17)", () => {
  const principal = (over: Partial<KbPrincipal> = {}): KbPrincipal => ({
    userId: "ana", tenantId: "t1", teamIds: [], permissions: new Set(), active: true, ...over,
  });
  const notFound = Object.assign(new HttpException({ code: "KB_NOT_FOUND", message: "x" }, 404), {});
  let write: boolean;
  let deletedAt: Date | null;
  let resolver: { resolveReadable: jest.Mock };
  let store: KbPresenceStore;
  let service: KbPresenceService;

  const call = (p: KbPrincipal, ref: unknown) =>
    service.heartbeat({ tenantId: p.tenantId, userId: p.userId }, async () => p, ref);

  beforeEach(() => {
    write = true;
    deletedAt = null;
    resolver = {
      resolveReadable: jest.fn(async (p: KbPrincipal, ref: unknown) => {
        if (ref !== "page-1") throw notFound;
        return { page: { id: "page-1", deletedAt }, capabilities: { read: true, write }, tenantId: p.tenantId };
      }),
    };
    store = new KbPresenceStore();
    service = new KbPresenceService(resolver as never, store);
  });

  it("heartbeats spend the shared per-user sessionOps rate (429 session_ops_per_minute) after the write check", async () => {
    const limits = new KbLimitsConfig({ get: (n: string) => (n === KB_LIMIT_ENV.sessionOpsPerMinute ? "2" : undefined) } as never);
    service = new KbPresenceService(resolver as never, store, new KbRateLimiter(undefined, limits));
    await call(principal(), "page-1");
    await call(principal(), "page-1");
    const e = await call(principal(), "page-1").catch((x) => x);
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse().details).toMatchObject({ limit: "session_ops_per_minute" });
    // a reader never spends it
    write = false;
    const forbidden = await call(principal({ userId: "reader" }), "page-1").catch((x) => x);
    expect(forbidden.getResponse().code).toBe("KB_FORBIDDEN");
  });

  it("returns page_id, the other editors and ttl_seconds (contract shape), actor from the principal", async () => {
    await call(principal({ userId: "bob" }), "page-1");
    const res = await call(principal(), "page-1");
    expect(Object.keys(res).sort()).toEqual(["editors", "page_id", "ttl_seconds"]);
    expect(res).toMatchObject({ page_id: "page-1", ttl_seconds: 45 });
    expect(res.editors).toEqual([{ user_id: "bob", last_seen_at: expect.any(String) }]);
  });

  it("requires write: a reader gets KB_FORBIDDEN and is stored nowhere; unknown page is KB_NOT_FOUND", async () => {
    write = false;
    await expect(call(principal(), "page-1")).rejects.toMatchObject({ status: 403 });
    expect(store.size).toBe(0);
    await expect(call(principal(), "nope")).rejects.toMatchObject({ status: 404 });
  });

  it("a trashed page is KB_NOT_FOUND and stores nothing", async () => {
    deletedAt = new Date();
    await expect(call(principal(), "page-1")).rejects.toMatchObject({ status: 404 });
    expect(store.size).toBe(0);
  });

  it("bounds the calls of one user in flight (429 concurrent_writes) and releases the slot", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    resolver.resolveReadable.mockImplementation(async () => {
      await gate;
      return { page: { id: "page-1", deletedAt: null }, capabilities: { read: true, write: true } };
    });
    const a = call(principal(), "page-1");
    const b = call(principal(), "page-1");
    await expect(call(principal(), "page-1")).rejects.toMatchObject({ status: 429 });
    release();
    await Promise.all([a, b]);
    await expect(call(principal(), "page-1")).resolves.toBeDefined();
  });
});

describe("KbPresenceService in-flight covers the principal load", () => {
  it("two slow principal loads fill the cap and the third call is 429 before any other read", async () => {
    const resolver = { resolveReadable: jest.fn(async () => ({ page: { id: "p", deletedAt: null }, capabilities: { read: true, write: true } })) };
    const service = new KbPresenceService(resolver as never, new KbPresenceStore());
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = async () => {
      await gate;
      return { userId: "ana", tenantId: "t1", teamIds: [], permissions: new Set<string>(), active: true } as KbPrincipal;
    };
    const caller = { tenantId: "t1", userId: "ana" };
    const a = service.heartbeat(caller, slow, "p");
    const b = service.heartbeat(caller, slow, "p");
    const load = jest.fn(slow);
    await expect(service.heartbeat(caller, load, "p")).rejects.toMatchObject({ status: 429 });
    expect(load).not.toHaveBeenCalled();
    release();
    await Promise.all([a, b]);
  });
});

describe("KbPresenceService caller ids", () => {
  it("empty or missing tenant and user ids are 401 before anything is read", async () => {
    const resolver = { resolveReadable: jest.fn() };
    const service = new KbPresenceService(resolver as never, new KbPresenceStore());
    const load = jest.fn();
    for (const caller of [{ tenantId: "", userId: "u" }, { tenantId: "t", userId: "" }, { tenantId: undefined, userId: "u" }]) {
      await expect(service.heartbeat(caller as never, load, "p")).rejects.toMatchObject({ status: 401 });
    }
    expect(load).not.toHaveBeenCalled();
    expect(resolver.resolveReadable).not.toHaveBeenCalled();
  });
});

describe("KbInFlightCounter", () => {
  it("releases the slot when the call throws and keeps no key afterwards", async () => {
    const c = new KbInFlightCounter();
    await expect(c.run("k", 1, () => new Error("full"), async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(c.size).toBe(0);
    await expect(c.run("k", 1, () => new Error("full"), async () => "ok")).resolves.toBe("ok");
  });
});
