/** ALY-37.5 — embedding decorators (AC-10, AC-15). */
import {
  LimitedEmbeddingPort,
  RetryingEmbeddingPort,
} from "../../../../modules/llm/infrastructure/retrying-embedding.port";
import { RateLimiter } from "../../../../modules/llm/infrastructure/rate-limiter";
import { TenantQuota } from "../../../../modules/llm/infrastructure/tenant-quota";
import { EmbeddingError, type EmbeddingResult } from "../../../../modules/llm/ports/embedding.port";

const ok: EmbeddingResult = { vector: [0.1], model: "m", dimensions: 1 };
// Dangling-call hygiene: pending adapter calls are settled and un-awaited
// calls drained after each test (no open handles).
const settlers: Array<() => void> = [];
const tracked: Array<Promise<unknown>> = [];
const hang = <T,>(v: T) => new Promise<T>((res) => void settlers.push(() => res(v)));
const track = <T,>(p: Promise<T>): Promise<T> => {
  tracked.push(p.catch(() => undefined));
  return p;
};
afterEach(async () => {
  jest.useRealTimers();
  for (let i = 0; i < 25 && settlers.length > 0; i++) {
    settlers.splice(0).forEach((f) => f());
    await new Promise((r) => setImmediate(r));
  }
  await Promise.all(tracked.splice(0));
});

const mkInner = () => ({
  embedDocument: jest.fn(),
  embedQuery: jest.fn(),
  embedDocuments: jest.fn(),
});

describe("RetryingEmbeddingPort", () => {
  const build = (over: { random?: () => number; boundMs?: number } = {}) => {
    const inner = mkInner();
    const sleep = jest.fn().mockResolvedValue(undefined);
    const port = new RetryingEmbeddingPort(inner, {
      boundMs: over.boundMs ?? 8000,
      random: over.random ?? (() => 0.5),
      sleep,
    });
    return { port, inner, sleep };
  };

  it("returns the result without retrying on success", async () => {
    const { port, inner } = build();
    inner.embedQuery.mockResolvedValue(ok);
    await expect(port.embedQuery("t")).resolves.toBe(ok);
    expect(inner.embedQuery).toHaveBeenCalledTimes(1);
  });

  it.each(["embedDocument", "embedQuery", "embedDocuments"] as const)(
    "%s: retries at most twice (3 attempts) with jitter, then rethrows the underlying error",
    async (m) => {
      const { port, inner, sleep } = build({ random: () => 0.5 });
      const err = new EmbeddingError("Unavailable", { httpStatus: 503 });
      inner[m].mockRejectedValue(err);
      const call = m === "embedDocuments" ? port.embedDocuments(["a"]) : port[m]("a");
      await expect(call).rejects.toBe(err);
      expect(inner[m]).toHaveBeenCalledTimes(3);
      expect(sleep.mock.calls.map((c) => c[0])).toEqual([125, 250]); // 0.5 * min(cap, 250*2^n)
    },
  );

  it("succeeds on a later attempt", async () => {
    const { port, inner } = build();
    inner.embedDocument
      .mockRejectedValueOnce(new EmbeddingError("Timeout"))
      .mockResolvedValueOnce(ok);
    await expect(port.embedDocument("t")).resolves.toBe(ok);
    expect(inner.embedDocument).toHaveBeenCalledTimes(2);
  });

  it.each(["InvalidVector", "NotConfigured", "Aborted"] as const)(
    "never retries %s",
    async (kind) => {
      const { port, inner } = build();
      const err = new EmbeddingError(kind);
      inner.embedDocument.mockRejectedValue(err);
      await expect(port.embedDocument("t")).rejects.toBe(err);
      expect(inner.embedDocument).toHaveBeenCalledTimes(1);
    },
  );

  it("does not retry non-EmbeddingError failures", async () => {
    const { port, inner } = build();
    const err = new Error("boom");
    inner.embedDocument.mockRejectedValue(err);
    await expect(port.embedDocument("t")).rejects.toBe(err);
    expect(inner.embedDocument).toHaveBeenCalledTimes(1);
  });

  it("does not retry once the caller's signal is aborted", async () => {
    const { port, inner } = build();
    const ac = new AbortController();
    inner.embedDocument.mockImplementation(async () => {
      ac.abort();
      throw new EmbeddingError("Unavailable");
    });
    await expect(port.embedDocument("t", { signal: ac.signal })).rejects.toMatchObject({
      kind: "Unavailable",
    });
    expect(inner.embedDocument).toHaveBeenCalledTimes(1);
  });

  it("honors Retry-After on RateLimited only when it fits in the bound", async () => {
    const { port, inner, sleep } = build({ random: () => 0 });
    inner.embedQuery
      .mockRejectedValueOnce(new EmbeddingError("RateLimited", { retryAfterMs: 1000 }))
      .mockResolvedValueOnce(ok);
    await port.embedQuery("t", { timeoutMs: 5000 });
    expect(sleep.mock.calls[0][0]).toBe(1000);

    const b = build();
    const err = new EmbeddingError("RateLimited", { retryAfterMs: 60_000 });
    b.inner.embedQuery.mockRejectedValue(err);
    await expect(b.port.embedQuery("t", { timeoutMs: 5000 })).rejects.toBe(err);
    expect(b.inner.embedQuery).toHaveBeenCalledTimes(1);
  });

  it("passes the remaining bound as timeoutMs (default 8 s, caller value wins)", async () => {
    const { port, inner } = build({ boundMs: 8000 });
    inner.embedQuery.mockResolvedValue(ok);
    await port.embedQuery("t");
    expect(inner.embedQuery.mock.calls[0][1].timeoutMs).toBeLessThanOrEqual(8000);
    await port.embedQuery("t", { timeoutMs: 2000 });
    expect(inner.embedQuery.mock.calls[1][1].timeoutMs).toBeLessThanOrEqual(2000);
  });

  describe("unbounded or malformed timeoutMs (B1)", () => {
    it.each([[0], [NaN], [-1], [Infinity]])(
      "timeoutMs %s falls back to the configured bound and is never an instant Timeout (fake clock: exactly the bound)",
      async (timeoutMs) => {
        // frozen fake clock: no time passes between the deadline and the forwarded remainder, whatever the runner
        jest.useFakeTimers();
        const { port, inner } = build({ boundMs: 8000 });
        inner.embedQuery.mockResolvedValue(ok);
        await expect(port.embedQuery("t", { timeoutMs })).resolves.toBe(ok);
        expect(inner.embedQuery.mock.calls[0][1].timeoutMs).toBe(8000);
      },
    );

    it("embedDocuments uses the larger batch bound when the caller sets none (A3, fake clock: exactly the bound)", async () => {
      jest.useFakeTimers();
      const inner = mkInner();
      const port = new RetryingEmbeddingPort(inner, { boundMs: 8000, batchBoundMs: 120_000 });
      inner.embedDocuments.mockResolvedValue([ok]);
      inner.embedDocument.mockResolvedValue(ok);
      await port.embedDocuments(["a"]);
      await port.embedDocument("a");
      expect(inner.embedDocuments.mock.calls[0][1].timeoutMs).toBe(120_000);
      expect(inner.embedDocument.mock.calls[0][1].timeoutMs).toBe(8000);
      await port.embedDocuments(["a"], { timeoutMs: 3000 });
      expect(inner.embedDocuments.mock.calls[1][1].timeoutMs).toBe(3000);
    });
  });

  describe("limiter overload is never retried", () => {
    it.each(["queue_full", "tenant_quota"] as const)(
      "reason %s is thrown once, untouched",
      async (reason) => {
        const { port, inner, sleep } = build();
        const err = new EmbeddingError("RateLimited", { retryAfterMs: 10, reason });
        inner.embedDocument.mockRejectedValue(err);
        await expect(port.embedDocument("t")).rejects.toBe(err);
        expect(inner.embedDocument).toHaveBeenCalledTimes(1);
        expect(sleep).not.toHaveBeenCalled();
      },
    );

    it("a saturated queue behind Retrying(Limited) hits the adapter exactly once", async () => {
      const inner = mkInner();
      const limiter = new RateLimiter({ maxConcurrent: 1, maxQueue: 0, retryAfterMs: 900 });
      const sleep = jest.fn().mockResolvedValue(undefined);
      const port = new RetryingEmbeddingPort(
        new LimitedEmbeddingPort(inner, {
          limiter,
          quota: new TenantQuota({ maxPerTenant: 5 }),
          retryAfterMs: 900,
        }),
        { boundMs: 8000, sleep },
      );
      let done!: (r: EmbeddingResult) => void;
      inner.embedDocument.mockImplementationOnce(() => new Promise((r) => (done = r)));
      const first = port.embedDocument("a");
      await Promise.resolve();
      await Promise.resolve();
      const err = await port.embedDocument("b").catch((e) => e);
      expect(err).toMatchObject({ kind: "RateLimited", retryAfterMs: 900 });
      expect(err.opts.reason).toBe("queue_full");
      expect(inner.embedDocument).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      done(ok);
      await first;
    });

    it("a provider RateLimited (httpStatus 429) is still retried within the bound", async () => {
      const { port, inner } = build({ random: () => 0 });
      inner.embedQuery
        .mockRejectedValueOnce(new EmbeddingError("RateLimited", { httpStatus: 429 }))
        .mockResolvedValueOnce(ok);
      await expect(port.embedQuery("t")).resolves.toBe(ok);
      expect(inner.embedQuery).toHaveBeenCalledTimes(2);
    });
  });

  describe("fail closed without a tenant id", () => {
    it("context-less embeds share one capped bucket", async () => {
      const inner = mkInner();
      const port = new LimitedEmbeddingPort(inner, {
        limiter: new RateLimiter({ maxConcurrent: 5, maxQueue: 5, retryAfterMs: 900 }),
        quota: new TenantQuota({ maxPerTenant: 1 }),
        retryAfterMs: 900,
      });
      inner.embedDocument.mockImplementationOnce(() => hang(ok));
      track(port.embedDocument("a"));
      await Promise.resolve();
      await Promise.resolve();
      await expect(port.embedDocument("b")).rejects.toMatchObject({
        kind: "RateLimited",
        opts: expect.objectContaining({ reason: "tenant_quota" }),
      });
    });
  });

  describe("limited path guards (B1, B2.1)", () => {
    it("an unbounded call is forwarded unchanged and waits without a deadline", async () => {
      const inner = mkInner();
      const limiter = new RateLimiter({ maxConcurrent: 1, maxQueue: 2, retryAfterMs: 900 });
      const port = new LimitedEmbeddingPort(inner, {
        limiter,
        quota: new TenantQuota({ maxPerTenant: 5 }),
        retryAfterMs: 900,
      });
      let done!: (r: EmbeddingResult) => void;
      inner.embedDocument.mockImplementationOnce(() => new Promise((r) => (done = r)));
      inner.embedDocument.mockResolvedValueOnce(ok);
      const first = port.embedDocument("a");
      await Promise.resolve();
      await Promise.resolve();
      const second = port.embedDocument("b", { timeoutMs: 0 });
      await Promise.resolve();
      await Promise.resolve();
      expect(limiter.queued("embedding")).toBe(1);
      done(ok);
      await first;
      await expect(second).resolves.toBe(ok);
      expect(inner.embedDocument.mock.calls[1][1].timeoutMs).toBe(0);
    });

    const tick = async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    };

    it("releases the tenant place after a queue overflow", async () => {
      const inner = mkInner();
      const quota = new TenantQuota({ maxPerTenant: 5 });
      const port = new LimitedEmbeddingPort(inner, {
        limiter: new RateLimiter({ maxConcurrent: 1, maxQueue: 1, retryAfterMs: 900 }),
        quota,
        retryAfterMs: 900,
      });
      inner.embedDocument.mockImplementation(() => hang(ok));
      track(port.embedDocument("a"));
      await tick();
      track(port.embedDocument("b"));
      await tick();
      const err = await port.embedDocument("c", { context: { tenantId: "T" } }).catch((e) => e);
      expect(err).toMatchObject({ kind: "RateLimited" });
      expect(quota.holding("embedding", "T")).toBe(0);
    });

    it("releases the tenant place after a deadline Timeout while queued", async () => {
      jest.useFakeTimers();
      try {
        const inner = mkInner();
        const quota = new TenantQuota({ maxPerTenant: 5 });
        const port = new LimitedEmbeddingPort(inner, {
          limiter: new RateLimiter({ maxConcurrent: 1, maxQueue: 1, retryAfterMs: 900 }),
          quota,
          retryAfterMs: 900,
        });
        inner.embedDocument.mockImplementation(() => hang(ok));
        track(port.embedDocument("a"));
        await tick();
        const waiting = port.embedDocument("b", { context: { tenantId: "T" }, timeoutMs: 500 });
        const t = expect(waiting).rejects.toMatchObject({ kind: "Timeout" });
        await tick();
        expect(quota.holding("embedding", "T")).toBe(1);
        await jest.advanceTimersByTimeAsync(500);
        await t;
        expect(quota.holding("embedding", "T")).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe("retries stay inside the bound (fake clock)", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it("stops retrying when the sleep would not fit in the remaining bound", async () => {
      const inner = mkInner();
      const port = new RetryingEmbeddingPort(inner, {
        boundMs: 8000,
        random: () => 0.999,
      });
      // each attempt consumes 100ms of the 300ms bound
      inner.embedDocument.mockImplementation(async () => {
        jest.setSystemTime(Date.now() + 100);
        throw new EmbeddingError("Unavailable");
      });
      const p = port.embedDocument("t", { timeoutMs: 300 });
      const assertion = expect(p).rejects.toMatchObject({ kind: "Unavailable" });
      await jest.advanceTimersByTimeAsync(5000);
      await assertion;
      expect(inner.embedDocument.mock.calls.length).toBeLessThan(3);
    });
  });
});

describe("LimitedEmbeddingPort", () => {
  const build = (maxConcurrent = 1, maxQueue = 0, maxPerTenant = 5) => {
    const inner = mkInner();
    const limiter = new RateLimiter({ maxConcurrent, maxQueue, retryAfterMs: 900 });
    const port = new LimitedEmbeddingPort(inner, {
      limiter,
      quota: new TenantQuota({ maxPerTenant }),
      retryAfterMs: 900,
    });
    return { port, inner, limiter };
  };

  it("preserves results and releases the slot on success and on error", async () => {
    const { port, inner, limiter } = build();
    inner.embedDocument.mockResolvedValue(ok);
    await expect(port.embedDocument("t")).resolves.toBe(ok);
    const err = new EmbeddingError("InvalidVector");
    inner.embedQuery.mockRejectedValue(err);
    await expect(port.embedQuery("t")).rejects.toBe(err);
    inner.embedDocuments.mockResolvedValue([ok]);
    await expect(port.embedDocuments(["t"])).resolves.toEqual([ok]);
    expect(limiter.inFlight("embedding")).toBe(0);
  });

  it("rejects beyond the queue bound with RateLimited + retryAfterMs", async () => {
    const { port, inner } = build(1, 0);
    let done!: (r: EmbeddingResult) => void;
    inner.embedDocument.mockImplementationOnce(() => new Promise((r) => (done = r)));
    const first = port.embedDocument("a");
    await Promise.resolve();
    await Promise.resolve();
    const err = await port.embedDocument("b").catch((e) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
    expect(err).toMatchObject({ kind: "RateLimited", retryAfterMs: 900 });
    done(ok);
    await first;
  });

  it("caps one tenant", async () => {
    const { port, inner } = build(5, 5, 1);
    let done!: (r: EmbeddingResult) => void;
    inner.embedDocument.mockImplementationOnce(() => new Promise((r) => (done = r)));
    const o = { context: { tenantId: "A" } };
    const first = port.embedDocument("a", o);
    await Promise.resolve();
    await Promise.resolve();
    await expect(port.embedDocument("b", o)).rejects.toMatchObject({ kind: "RateLimited" });
    inner.embedDocument.mockResolvedValue(ok);
    await expect(port.embedDocument("b", { context: { tenantId: "B" } })).resolves.toBe(ok);
    done(ok);
    await first;
  });

  it("frees the slot when the wait is aborted", async () => {
    const { port, inner, limiter } = build(1, 1);
    let done!: (r: EmbeddingResult) => void;
    inner.embedDocument.mockImplementationOnce(() => new Promise((r) => (done = r)));
    const first = port.embedDocument("a");
    await Promise.resolve();
    await Promise.resolve();
    const ac = new AbortController();
    const waiting = port.embedDocument("b", { signal: ac.signal });
    const assertion = expect(waiting).rejects.toMatchObject({ kind: "Aborted" });
    await Promise.resolve();
    ac.abort();
    await assertion;
    expect(limiter.queued("embedding")).toBe(0);
    done(ok);
    await first;
    expect(limiter.inFlight("embedding")).toBe(0);
  });

  it("maps a deadline expiry while waiting to Timeout", async () => {
    jest.useFakeTimers();
    try {
      const { port, inner } = build(1, 1);
      inner.embedDocument.mockImplementationOnce(() => hang(ok));
      track(port.embedDocument("a"));
      await Promise.resolve();
      await Promise.resolve();
      const waiting = port.embedDocument("b", { timeoutMs: 500 });
      const assertion = expect(waiting).rejects.toMatchObject({ kind: "Timeout" });
      await jest.advanceTimersByTimeAsync(500);
      await assertion;
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("round 3 guards", () => {
  const retrying = (over: { random?: () => number; boundMs?: number; sleep?: jest.Mock } = {}) => {
    const inner = mkInner();
    const sleep = over.sleep ?? jest.fn().mockResolvedValue(undefined);
    const port = new RetryingEmbeddingPort(inner, {
      boundMs: over.boundMs ?? 8000,
      random: over.random ?? (() => 0.5),
      sleep,
    });
    return { port, inner, sleep };
  };

  it("jitter stays strictly below the exponential ceiling (250, 500)", async () => {
    const { port, inner, sleep } = retrying({ random: () => 0.999 });
    inner.embedQuery.mockRejectedValue(new EmbeddingError("Unavailable"));
    await expect(port.embedQuery("t")).rejects.toMatchObject({ kind: "Unavailable" });
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([249, 499]);
  });

  it("sleep boundary: a delay equal to the remaining bound is not slept, one ms less is", async () => {
    jest.useFakeTimers();
    const a = retrying({ random: () => 0 });
    const err = new EmbeddingError("RateLimited", { retryAfterMs: 1000 });
    a.inner.embedQuery.mockRejectedValue(err);
    await expect(a.port.embedQuery("t", { timeoutMs: 1000 })).rejects.toBe(err);
    expect(a.inner.embedQuery).toHaveBeenCalledTimes(1);

    const b = retrying({ random: () => 0 });
    b.inner.embedQuery
      .mockRejectedValueOnce(new EmbeddingError("RateLimited", { retryAfterMs: 999 }))
      .mockResolvedValueOnce(ok);
    await expect(b.port.embedQuery("t", { timeoutMs: 1000 })).resolves.toBe(ok);
    expect(b.sleep.mock.calls[0][0]).toBe(999);
  });

  it("the retry after a sleep that overran the bound still gets timeoutMs 1, never <= 0", async () => {
    jest.useFakeTimers();
    const sleep = jest.fn(async () => {
      jest.setSystemTime(Date.now() + 10_000);
    });
    const { port, inner } = retrying({ random: () => 0, boundMs: 1000, sleep });
    inner.embedDocument
      .mockRejectedValueOnce(new EmbeddingError("Unavailable"))
      .mockResolvedValueOnce(ok);
    await port.embedDocument("t");
    expect(inner.embedDocument.mock.calls[1][1].timeoutMs).toBe(1);
  });

  it("an abort during the REAL backoff sleep is an EmbeddingError Aborted, with one adapter call", async () => {
    const inner = mkInner();
    const port = new RetryingEmbeddingPort(inner, { boundMs: 8000, random: () => 0.9 });
    const ac = new AbortController();
    inner.embedDocument.mockImplementation(async () => {
      setTimeout(() => ac.abort(), 5);
      throw new EmbeddingError("Unavailable");
    });
    const err = await port.embedDocument("t", { signal: ac.signal }).catch((e) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
    expect(err.kind).toBe("Aborted");
    expect(inner.embedDocument).toHaveBeenCalledTimes(1);
  });

  describe("LimitedEmbeddingPort guards", () => {
    const limited = (maxPerTenant = 2, maxConcurrent = 1, maxQueue = 2) => {
      const inner = mkInner();
      const quota = new TenantQuota({ maxPerTenant });
      const limiter = new RateLimiter({ maxConcurrent, maxQueue, retryAfterMs: 900 });
      const port = new LimitedEmbeddingPort(inner, { limiter, quota, retryAfterMs: 900 });
      return { port, inner, quota, limiter };
    };
    const ctx = { context: { tenantId: "T" } };

    it("releases the tenant place after success, rejection and a synchronous throw", async () => {
      const { port, inner, quota, limiter } = limited();
      inner.embedDocument.mockResolvedValueOnce(ok);
      await port.embedDocument("a", ctx);
      expect(quota.holding("embedding", "T")).toBe(0);
      inner.embedDocument.mockRejectedValueOnce(new EmbeddingError("Unavailable"));
      await expect(port.embedDocument("a", ctx)).rejects.toMatchObject({ kind: "Unavailable" });
      expect(quota.holding("embedding", "T")).toBe(0);
      inner.embedDocument.mockImplementationOnce(() => {
        throw new Error("sync");
      });
      await expect(port.embedDocument("a", ctx)).rejects.toThrow("sync");
      expect(quota.holding("embedding", "T")).toBe(0);
      expect(limiter.inFlight("embedding")).toBe(0);
    });

    it("keeps admitting a tenant after maxPerTenant completed calls", async () => {
      const { port, inner } = limited(2);
      inner.embedDocument.mockResolvedValue(ok);
      for (let i = 0; i < 5; i++) await expect(port.embedDocument("a", ctx)).resolves.toBe(ok);
    });

    it("skips the adapter when the caller aborted between acquire and the call", async () => {
      const ac = new AbortController();
      let inFlight = 0;
      const stub = {
        acquire: jest.fn(async () => {
          inFlight++;
          ac.abort();
          return { release: () => void inFlight-- };
        }),
      } as unknown as RateLimiter;
      const inner = mkInner();
      const quota = new TenantQuota({ maxPerTenant: 2 });
      const port = new LimitedEmbeddingPort(inner, { limiter: stub, quota, retryAfterMs: 900 });
      await expect(
        port.embedDocument("a", { ...ctx, signal: ac.signal }),
      ).rejects.toMatchObject({ kind: "Aborted" });
      expect(inner.embedDocument).not.toHaveBeenCalled();
      expect(inFlight).toBe(0);
      expect(quota.holding("embedding", "T")).toBe(0);
    });

    it("a slot granted after the deadline but before the waiter timer forwards timeoutMs 1", async () => {
      jest.useFakeTimers();
      const { port, inner } = limited(5, 1, 2);
      inner.embedDocument.mockImplementation(() => hang(ok));
      const first = track(port.embedDocument("a", { timeoutMs: 600_000 }));
      await Promise.resolve();
      await Promise.resolve();
      const second = track(port.embedDocument("b", { timeoutMs: 1000 }));
      await Promise.resolve();
      await Promise.resolve();
      jest.setSystemTime(Date.now() + 2000);
      settlers.splice(0, 1)[0]();
      await first;
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(inner.embedDocument.mock.calls[1][1].timeoutMs).toBe(1);
      settlers.splice(0).forEach((f) => f());
      await second;
    });
  });
});

