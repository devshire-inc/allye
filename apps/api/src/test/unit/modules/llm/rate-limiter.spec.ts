/** ALY-37.5 — neutral limiter (AC-10). Fake timers, no network. */
import {
  LimiterError,
  RateLimitedHttpException,
  RateLimiter,
} from "../../../../modules/llm/infrastructure/rate-limiter";

const cfg = { maxConcurrent: 2, maxQueue: 2, retryAfterMs: 1500 };

describe("RateLimiter", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  it("grants slots up to maxConcurrent immediately", async () => {
    const l = new RateLimiter(cfg);
    await l.acquire("k");
    await l.acquire("k");
    expect(l.inFlight("k")).toBe(2);
  });

  it("waits for a slot and proceeds when one is released", async () => {
    const l = new RateLimiter(cfg);
    const a = await l.acquire("k");
    await l.acquire("k");
    let got = false;
    const p = l.acquire("k", { deadlineAt: Date.now() + 5000 }).then((h) => {
      got = true;
      return h;
    });
    await settle();
    expect(got).toBe(false);
    expect(l.queued("k")).toBe(1);
    a.release();
    const h = await p;
    expect(got).toBe(true);
    expect(l.inFlight("k")).toBe(2);
    expect(l.queued("k")).toBe(0);
    h.release();
  });

  it("rejects with Timeout when the deadline expires while waiting and frees the queue place", async () => {
    const l = new RateLimiter(cfg);
    await l.acquire("k");
    await l.acquire("k");
    const p = l.acquire("k", { deadlineAt: Date.now() + 1000 });
    const assertion = expect(p).rejects.toMatchObject({ kind: "Timeout", reason: "deadline" });
    await settle();
    expect(l.queued("k")).toBe(1);
    jest.advanceTimersByTime(1000);
    await assertion;
    expect(l.queued("k")).toBe(0);
    expect(l.inFlight("k")).toBe(2);
  });

  it("rejects immediately as Timeout when the deadline already passed", async () => {
    const l = new RateLimiter(cfg);
    await expect(l.acquire("k", { deadlineAt: Date.now() - 1 })).rejects.toMatchObject({
      kind: "Timeout",
    });
    expect(l.inFlight("k")).toBe(0);
  });

  it("abort frees the queue place and rejects Aborted", async () => {
    const l = new RateLimiter(cfg);
    await l.acquire("k");
    await l.acquire("k");
    const ac = new AbortController();
    const p = l.acquire("k", { signal: ac.signal });
    const assertion = expect(p).rejects.toMatchObject({ kind: "Aborted" });
    await settle();
    expect(l.queued("k")).toBe(1);
    ac.abort();
    await assertion;
    expect(l.queued("k")).toBe(0);
  });

  it("rejects an already aborted signal without touching state", async () => {
    const l = new RateLimiter(cfg);
    const ac = new AbortController();
    ac.abort();
    await expect(l.acquire("k", { signal: ac.signal })).rejects.toMatchObject({ kind: "Aborted" });
    expect(l.inFlight("k")).toBe(0);
  });

  it("rejects immediately beyond the queue bound with RateLimited + retryAfterMs", async () => {
    const l = new RateLimiter(cfg);
    await l.acquire("k");
    await l.acquire("k");
    void l.acquire("k").catch(() => undefined);
    void l.acquire("k").catch(() => undefined);
    await settle();
    expect(l.queued("k")).toBe(2);
    const err = await l.acquire("k").catch((e) => e);
    expect(err).toBeInstanceOf(LimiterError);
    expect(err).toMatchObject({ kind: "RateLimited", reason: "queue_full", retryAfterMs: 1500 });
    expect(l.queued("k")).toBe(2);
  });

  it("serves waiters in FIFO order and release is idempotent (no leak, no double free)", async () => {
    const l = new RateLimiter({ ...cfg, maxConcurrent: 1 });
    const a = await l.acquire("k");
    const order: number[] = [];
    const p1 = l.acquire("k").then((h) => (order.push(1), h));
    const p2 = l.acquire("k").then((h) => (order.push(2), h));
    a.release();
    a.release();
    const h1 = await p1;
    expect(l.inFlight("k")).toBe(1);
    h1.release();
    const h2 = await p2;
    h2.release();
    expect(order).toEqual([1, 2]);
    expect(l.inFlight("k")).toBe(0);
  });

  it("keeps independent state per key", async () => {
    const l = new RateLimiter({ ...cfg, maxConcurrent: 1 });
    await l.acquire("a");
    await l.acquire("b");
    expect(l.inFlight("a")).toBe(1);
    expect(l.inFlight("b")).toBe(1);
  });

  it.each([[NaN], [Infinity], [-Infinity]])(
    "treats a non-finite deadlineAt (%s) as no deadline: waits instead of timing out",
    async (deadlineAt) => {
      const l = new RateLimiter({ ...cfg, maxConcurrent: 1 });
      const a = await l.acquire("k");
      const p = l.acquire("k", { deadlineAt });
      let state = "pending";
      void p.then(
        () => (state = "granted"),
        () => (state = "rejected"),
      );
      await settle();
      jest.advanceTimersByTime(10_000);
      await settle();
      expect(state).toBe("pending");
      expect(l.queued("k")).toBe(1);
      a.release();
      (await p).release();
      expect(state).toBe("granted");
    },
  );

  describe("no leaked timers or abort listeners (A1)", () => {
    const spyListeners = (ac: AbortController) => {
      const add = jest.spyOn(ac.signal, "addEventListener");
      const rem = jest.spyOn(ac.signal, "removeEventListener");
      return { add, rem };
    };

    it("after a grant from the queue", async () => {
      const l = new RateLimiter({ ...cfg, maxConcurrent: 1 });
      const ac = new AbortController();
      const { add, rem } = spyListeners(ac);
      const a = await l.acquire("k");
      const p = l.acquire("k", { signal: ac.signal, deadlineAt: Date.now() + 5000 });
      await settle();
      expect(jest.getTimerCount()).toBe(1);
      a.release();
      (await p).release();
      expect(jest.getTimerCount()).toBe(0);
      expect(rem).toHaveBeenCalledTimes(add.mock.calls.length);
    });

    it("after an abort", async () => {
      const l = new RateLimiter({ ...cfg, maxConcurrent: 1 });
      const ac = new AbortController();
      const { add, rem } = spyListeners(ac);
      await l.acquire("k");
      const p = l.acquire("k", { signal: ac.signal, deadlineAt: Date.now() + 5000 });
      const assertion = expect(p).rejects.toMatchObject({ kind: "Aborted" });
      await settle();
      ac.abort();
      await assertion;
      expect(jest.getTimerCount()).toBe(0);
      expect(rem).toHaveBeenCalledTimes(add.mock.calls.length);
    });

    it("after a deadline expiry", async () => {
      const l = new RateLimiter({ ...cfg, maxConcurrent: 1 });
      const ac = new AbortController();
      const { add, rem } = spyListeners(ac);
      await l.acquire("k");
      const p = l.acquire("k", { signal: ac.signal, deadlineAt: Date.now() + 1000 });
      const assertion = expect(p).rejects.toMatchObject({ kind: "Timeout" });
      await settle();
      jest.advanceTimersByTime(1000);
      await assertion;
      expect(jest.getTimerCount()).toBe(0);
      expect(rem).toHaveBeenCalledTimes(add.mock.calls.length);
    });
  });

  it("RateLimitedHttpException is a 429 carrying Retry-After in whole seconds", () => {
    const e = new RateLimitedHttpException(1500);
    expect(e.getStatus()).toBe(429);
    expect((e as unknown as { status: number }).status).toBe(429);
    expect(e.headers["Retry-After"]).toBe("2");
    expect(new RateLimitedHttpException(undefined).retryAfterSeconds).toBe(1);
  });

  it.each(["en-US", "es-ES", "pt-BR"])(
    "llm.rate_limited has a translation in %s",
    (locale) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const d = require(`../../../../i18n/locales/${locale}.json`);
      expect(typeof d.llm?.rate_limited).toBe("string");
      expect(d.llm.rate_limited.length).toBeGreaterThan(5);
    },
  );

  it("rejects at the exact deadline (>=) but waits when the deadline is one ms ahead", async () => {
    const l = new RateLimiter({ ...cfg, maxConcurrent: 1 });
    await expect(l.acquire("k", { deadlineAt: Date.now() })).rejects.toMatchObject({
      kind: "Timeout",
    });
    const a = await l.acquire("k");
    const p = l.acquire("k", { deadlineAt: Date.now() + 1 });
    await settle();
    expect(l.queued("k")).toBe(1);
    a.release();
    (await p).release();
  });

  it("grants three waiters strictly in arrival order", async () => {
    const l = new RateLimiter({ ...cfg, maxConcurrent: 1, maxQueue: 5 });
    const first = await l.acquire("k");
    const order: number[] = [];
    const ps = [1, 2, 3].map((n) =>
      l.acquire("k").then((h) => {
        order.push(n);
        return h;
      }),
    );
    first.release();
    for (const p of ps) (await p).release();
    expect(order).toEqual([1, 2, 3]);
  });

  it.each([
    [1, 1],
    [0, 1],
    [-50, 1],
    [NaN, 1],
    [1500, 2],
    [5_000_000, 3600],
  ])("Retry-After for %s ms is clamped to %s s", (ms, secs) => {
    const e = new RateLimitedHttpException(ms);
    expect(e.retryAfterSeconds).toBe(secs);
    expect(e.headers["Retry-After"]).toBe(String(secs));
  });
});
