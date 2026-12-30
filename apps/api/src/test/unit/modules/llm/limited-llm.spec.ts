/** ALY-37.5 — LimitedLlmPort (AC-10, AC-21, D-38 single retry). */
import { LimitedLlmPort, abortableSleep } from "../../../../modules/llm/infrastructure/limited-llm.port";
import { RateLimiter } from "../../../../modules/llm/infrastructure/rate-limiter";
import { DailySpendCap, TenantQuota } from "../../../../modules/llm/infrastructure/tenant-quota";
import { LlmError, type LlmJsonResult } from "../../../../modules/llm/ports/llm.port";

const result = (costUsd: number | null = null): LlmJsonResult => ({
  data: { ok: true },
  usage: { inputTokens: 1, outputTokens: 1 },
  costUsd,
  requestedModel: "m",
  servedModel: "m",
  servedProvider: null,
  finishReason: "stop",
  durationMs: 1,
});
const prompt = { user: "u" };
const base = {
  schema: { jsonSchema: {}, name: "s" },
  timeoutMs: 10_000,
  maxOutputTokens: 100,
};

function build(
  over: {
    maxConcurrent?: number;
    maxQueue?: number;
    maxPerTenant?: number;
    cap?: number;
    now?: () => number;
    random?: () => number;
    holdBoundMs?: number;
    realSleep?: boolean;
    limiter?: RateLimiter;
  } = {},
) {
  const limiter =
    over.limiter ??
    new RateLimiter(
      {
        maxConcurrent: over.maxConcurrent ?? 2,
        maxQueue: over.maxQueue ?? 2,
        retryAfterMs: 1000,
      },
      over.now,
    );
  const quota = new TenantQuota({ maxPerTenant: over.maxPerTenant ?? 10 });
  const inner = { generateJson: jest.fn() };
  const alerts = { record: jest.fn() };
  const sleep = jest.fn().mockResolvedValue(undefined);
  const port = new LimitedLlmPort(inner, {
    limiter,
    quota,
    cap: new DailySpendCap(over.cap ?? 0, over.now),
    alerts,
    retryAfterMs: 1000,
    holdBoundMs: over.holdBoundMs,
    now: over.now,
    random: over.random ?? (() => 0.5),
    ...(over.realSleep ? {} : { sleep }),
  });
  return { port, inner, limiter, quota, alerts, sleep };
}
// Dangling-call hygiene: every deliberately pending adapter call is settled and
// every un-awaited call is drained after each test (no open handles).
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

const tick = async (n = 5) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

describe("LimitedLlmPort", () => {
  it("passes results through untouched and returns the slot", async () => {
    const { port, inner, limiter } = build();
    const r = result(0.01);
    inner.generateJson.mockResolvedValue(r);
    await expect(port.generateJson("conflict_resolution", prompt, base)).resolves.toBe(r);
    expect(limiter.inFlight("llm")).toBe(0);
  });

  it("forwards the remaining deadline as timeoutMs (fake clock: exactly the caller's bound)", async () => {
    // frozen fake clock: no time passes between the deadline and the forwarded remainder, whatever the runner
    jest.useFakeTimers();
    const { port, inner } = build();
    inner.generateJson.mockResolvedValue(result());
    await port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 4000 });
    expect(inner.generateJson.mock.calls[0][2].timeoutMs).toBe(4000);
  });

  it("releases the slot on error and on abort (in-flight returns to 0)", async () => {
    const { port, inner, limiter } = build();
    inner.generateJson.mockRejectedValue(new LlmError("InvalidOutput", { reason: "not_json" }));
    await expect(port.generateJson("conflict_resolution", prompt, base)).rejects.toMatchObject({
      kind: "InvalidOutput",
    });
    expect(limiter.inFlight("llm")).toBe(0);
    inner.generateJson.mockRejectedValue(new LlmError("Aborted"));
    await expect(port.generateJson("conflict_resolution", prompt, base)).rejects.toMatchObject({
      kind: "Aborted",
    });
    expect(limiter.inFlight("llm")).toBe(0);
  });

  it("maps queue overflow to LlmError RateLimited with retryAfterMs", async () => {
    const { port, inner } = build({ maxConcurrent: 1, maxQueue: 0 });
    let finish!: (r: LlmJsonResult) => void;
    inner.generateJson.mockImplementationOnce(() => new Promise((res) => (finish = res)));
    const first = port.generateJson("conflict_resolution", prompt, base);
    await Promise.resolve();
    await Promise.resolve();
    const err = await port.generateJson("conflict_resolution", prompt, base).catch((e) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect(err).toMatchObject({ kind: "RateLimited", retryAfterMs: 1000 });
    finish(result());
    await first;
  });

  it("a flood from tenant A is capped by the quota and does not starve tenant B", async () => {
    const { port, inner, limiter } = build({ maxConcurrent: 1, maxQueue: 3, maxPerTenant: 2 });
    const pending: Array<(r: LlmJsonResult) => void> = [];
    inner.generateJson.mockImplementation(() => new Promise((res) => pending.push(res)));
    const ctx = (tenantId: string) => ({ ...base, context: { tenantId } });
    const a1 = port.generateJson("conflict_resolution", prompt, ctx("A"));
    const a2 = port.generateJson("conflict_resolution", prompt, ctx("A"));
    const a3 = await port.generateJson("conflict_resolution", prompt, ctx("A")).catch((e) => e);
    expect(a3).toMatchObject({ kind: "RateLimited", retryAfterMs: 1000 });
    const b = port.generateJson("conflict_resolution", prompt, ctx("B"));
    await Promise.resolve();
    await Promise.resolve();
    expect(limiter.queued("llm")).toBe(2); // a2 + b, B was admitted
    while (pending.length < 3) {
      pending.shift()?.(result());
      await new Promise((r) => setImmediate(r));
      if (limiter.inFlight("llm") === 0 && limiter.queued("llm") === 0) break;
    }
    await Promise.all([a1, a2, b]);
    expect(limiter.inFlight("llm")).toBe(0);
  });

  it("releases the tenant quota place after the call", async () => {
    const { port, inner } = build({ maxPerTenant: 1 });
    inner.generateJson.mockResolvedValue(result());
    const o = { ...base, context: { tenantId: "A" } };
    await port.generateJson("conflict_resolution", prompt, o);
    await expect(port.generateJson("conflict_resolution", prompt, o)).resolves.toBeDefined();
  });

  describe("daily spend cap (AC-21)", () => {
    it("fails fast with QuotaExceeded daily_cap and alerts once exceeded, then resets at UTC midnight", async () => {
      let t = Date.parse("2026-03-01T12:00:00Z");
      const { port, inner, alerts } = build({ cap: 1, now: () => t });
      inner.generateJson.mockResolvedValue(result(1.2));
      const o = { ...base, context: { tenantId: "A" } };
      await port.generateJson("conflict_resolution", prompt, o);
      const err = await port.generateJson("conflict_resolution", prompt, o).catch((e) => e);
      expect(err).toBeInstanceOf(LlmError);
      expect(err).toMatchObject({ kind: "QuotaExceeded" });
      expect(err.opts.reason).toBe("daily_cap");
      expect(inner.generateJson).toHaveBeenCalledTimes(1);
      expect(alerts.record).toHaveBeenCalledWith("quota_exceeded");
      // another tenant is unaffected
      await port.generateJson("conflict_resolution", prompt, { ...base, context: { tenantId: "B" } });
      t = Date.parse("2026-03-02T00:00:01Z");
      await expect(port.generateJson("conflict_resolution", prompt, o)).resolves.toBeDefined();
    });

    it("counts nothing when costUsd is null (direct Gemini)", async () => {
      const { port, inner } = build({ cap: 0.0001 });
      inner.generateJson.mockResolvedValue(result(null));
      const o = { ...base, context: { tenantId: "A" } };
      for (let i = 0; i < 3; i++) await port.generateJson("conflict_resolution", prompt, o);
      expect(inner.generateJson).toHaveBeenCalledTimes(3);
    });
  });

  describe("single retry (D-38)", () => {
    it.each([
      ["UpstreamError 503", () => new LlmError("UpstreamError", { httpStatus: 503 })],
      ["Timeout", () => new LlmError("Timeout")],
    ])("retries once on %s then succeeds, releasing every slot", async (_n, mk) => {
      const { port, inner, limiter, sleep } = build();
      inner.generateJson.mockRejectedValueOnce(mk()).mockResolvedValueOnce(result());
      await expect(port.generateJson("conflict_resolution", prompt, base)).resolves.toBeDefined();
      expect(inner.generateJson).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledTimes(1);
      expect(limiter.inFlight("llm")).toBe(0);
    });

    it("retries at most once and surfaces the second error", async () => {
      const { port, inner } = build();
      inner.generateJson.mockRejectedValue(new LlmError("UpstreamError", { httpStatus: 502 }));
      await expect(port.generateJson("conflict_resolution", prompt, base)).rejects.toMatchObject({
        kind: "UpstreamError",
      });
      expect(inner.generateJson).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["InvalidOutput", new LlmError("InvalidOutput", { reason: "not_json" })],
      ["QuotaExceeded", new LlmError("QuotaExceeded", { httpStatus: 402 })],
      ["NoEndpoints", new LlmError("NoEndpoints")],
      ["ServedModelMismatch", new LlmError("ServedModelMismatch")],
      ["Aborted", new LlmError("Aborted")],
      ["RateLimited", new LlmError("RateLimited", { httpStatus: 429 })],
      ["UpstreamError 400", new LlmError("UpstreamError", { httpStatus: 400 })],
      ["UpstreamError error_body", new LlmError("UpstreamError", { reason: "error_body" })],
    ])("does not retry %s", async (_n, err) => {
      const { port, inner } = build();
      inner.generateJson.mockRejectedValue(err);
      await expect(port.generateJson("conflict_resolution", prompt, base)).rejects.toBe(err);
      expect(inner.generateJson).toHaveBeenCalledTimes(1);
    });

    it("does not retry when too little of the deadline remains", async () => {
      const { port, inner } = build();
      inner.generateJson.mockRejectedValue(new LlmError("Timeout"));
      await expect(
        port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 300 }),
      ).rejects.toMatchObject({ kind: "Timeout" });
      expect(inner.generateJson).toHaveBeenCalledTimes(1);
    });
  });

  describe("unbounded and malformed timeoutMs (B1)", () => {
    it("timeoutMs 0 means no timeout: the call reaches the provider with 0 untouched", async () => {
      const { port, inner } = build();
      inner.generateJson.mockResolvedValue(result());
      await expect(
        port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 0 }),
      ).resolves.toBeDefined();
      expect(inner.generateJson.mock.calls[0][2].timeoutMs).toBe(0);
    });

    it.each([[NaN], [Infinity], [-1]])(
      "timeoutMs %s does not produce a Timeout and is forwarded as given",
      async (timeoutMs) => {
        const { port, inner } = build();
        inner.generateJson.mockResolvedValue(result());
        await expect(
          port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs }),
        ).resolves.toBeDefined();
        expect(Object.is(inner.generateJson.mock.calls[0][2].timeoutMs, timeoutMs)).toBe(true);
      },
    );

    it("a queued unbounded waiter waits for a slot and is served in FIFO order", async () => {
      const { port, inner, limiter } = build({ maxConcurrent: 1, maxQueue: 5 });
      const order: string[] = [];
      const gates: Array<(r: LlmJsonResult) => void> = [];
      inner.generateJson.mockImplementation(
        (_t: unknown, p: { user: string }) =>
          new Promise<LlmJsonResult>((res) => {
            order.push(p.user);
            gates.push(res);
          }),
      );
      const o = { ...base, timeoutMs: 0 };
      const calls = ["a", "b", "c"].map((u) =>
        port.generateJson("conflict_resolution", { user: u }, o),
      );
      await tick();
      expect(order).toEqual(["a"]);
      expect(limiter.queued("llm")).toBe(2);
      gates.shift()!(result());
      await tick();
      expect(order).toEqual(["a", "b"]);
      gates.shift()!(result());
      await tick();
      expect(order).toEqual(["a", "b", "c"]);
      gates.shift()!(result());
      await Promise.all(calls);
      expect(limiter.inFlight("llm")).toBe(0);
    });

    it("an unbounded call may still be retried once (documented default bound)", async () => {
      const { port, inner } = build();
      inner.generateJson
        .mockRejectedValueOnce(new LlmError("UpstreamError", { httpStatus: 503 }))
        .mockResolvedValueOnce(result());
      await port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 0 });
      expect(inner.generateJson).toHaveBeenCalledTimes(2);
      expect(inner.generateJson.mock.calls[1][2].timeoutMs).toBe(0);
    });
  });

  describe("fail closed without a tenant id", () => {
    it("context-less calls share one capped quota bucket", async () => {
      const { port, inner } = build({ maxConcurrent: 5, maxQueue: 5, maxPerTenant: 2 });
      inner.generateJson.mockImplementation(() => hang(result()));
      track(port.generateJson("conflict_resolution", prompt, base));
      track(port.generateJson("conflict_resolution", prompt, base));
      await tick();
      const err = await port.generateJson("conflict_resolution", prompt, base).catch((e) => e);
      expect(err).toMatchObject({ kind: "RateLimited", retryAfterMs: 1000 });
      expect(err.opts.reason).toBe("tenant_quota");
    });

    it("the daily cap applies to context-less calls", async () => {
      const { port, inner } = build({ cap: 1 });
      inner.generateJson.mockResolvedValue(result(1.5));
      await port.generateJson("conflict_resolution", prompt, base);
      await expect(
        port.generateJson("conflict_resolution", prompt, base),
      ).rejects.toMatchObject({ kind: "QuotaExceeded" });
    });
  });

  describe("guard proofs", () => {
    it("queue overflow carries reason queue_full and releases the tenant place (B2.1)", async () => {
      const { port, inner, quota } = build({ maxConcurrent: 1, maxQueue: 0 });
      inner.generateJson.mockImplementationOnce(() => hang(result()));
      track(port.generateJson("conflict_resolution", prompt, base));
      await tick();
      const o = { ...base, context: { tenantId: "T" } };
      const err = await port.generateJson("conflict_resolution", prompt, o).catch((e) => e);
      expect(err.opts.reason).toBe("queue_full");
      expect(quota.holding("llm", "T")).toBe(0);
    });

    it("a deadline Timeout while queued releases the tenant place (B2.1)", async () => {
      jest.useFakeTimers();
      try {
        const { port, inner, quota } = build({ maxConcurrent: 1, maxQueue: 2 });
        inner.generateJson.mockImplementationOnce(() => hang(result()));
        track(port.generateJson("conflict_resolution", prompt, base));
        await tick();
        const o = { ...base, timeoutMs: 1000, context: { tenantId: "T" } };
        const p = port.generateJson("conflict_resolution", prompt, o);
        const assertion = expect(p).rejects.toMatchObject({ kind: "Timeout" });
        await tick();
        expect(quota.holding("llm", "T")).toBe(1);
        await jest.advanceTimersByTimeAsync(1000);
        await assertion;
        expect(quota.holding("llm", "T")).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it("forwards the REMAINING deadline after queueing (B2.2)", async () => {
      jest.useFakeTimers();
      try {
        const { port, inner } = build({ maxConcurrent: 1, maxQueue: 2 });
        let release!: (r: LlmJsonResult) => void;
        inner.generateJson.mockImplementationOnce(
          () => new Promise<LlmJsonResult>((r) => (release = r)),
        );
        inner.generateJson.mockResolvedValueOnce(result());
        const first = port.generateJson("conflict_resolution", prompt, base);
        await tick();
        const second = port.generateJson("conflict_resolution", prompt, {
          ...base,
          timeoutMs: 5000,
        });
        await tick();
        await jest.advanceTimersByTimeAsync(2000);
        release(result());
        await first;
        await second;
        const forwarded = inner.generateJson.mock.calls[1][2].timeoutMs;
        expect(forwarded).toBeLessThanOrEqual(3000);
        expect(forwarded).toBeGreaterThan(2900);
      } finally {
        jest.useRealTimers();
      }
    });

    it("a synchronous throw from the adapter releases quota and slot (B2.4)", async () => {
      const { port, inner, quota, limiter } = build();
      inner.generateJson.mockImplementation(() => {
        throw new Error("sync boom");
      });
      const o = { ...base, context: { tenantId: "T" } };
      await expect(port.generateJson("conflict_resolution", prompt, o)).rejects.toThrow("sync boom");
      expect(quota.holding("llm", "T")).toBe(0);
      expect(limiter.inFlight("llm")).toBe(0);
    });

    it("an abort between acquire and the adapter call skips the adapter and releases (B2.4)", async () => {
      const ac = new AbortController();
      const stub = {
        inFlight: 0,
        acquire: jest.fn(async () => {
          stub.inFlight++;
          ac.abort();
          return { release: () => void stub.inFlight-- };
        }),
      };
      const { port, inner, quota } = build({ limiter: stub as unknown as RateLimiter });
      const o = { ...base, signal: ac.signal, context: { tenantId: "T" } };
      await expect(port.generateJson("conflict_resolution", prompt, o)).rejects.toMatchObject({
        kind: "Aborted",
      });
      expect(inner.generateJson).not.toHaveBeenCalled();
      expect(stub.inFlight).toBe(0);
      expect(quota.holding("llm", "T")).toBe(0);
    });

    it("retry boundary: 499 ms remaining does not retry, 500 ms does (B2.4)", async () => {
      jest.useFakeTimers();
      try {
        await boundary();
      } finally {
        jest.useRealTimers();
      }
    });

    const boundary = async () => {
      const a = build({ random: () => 0 });
      a.inner.generateJson.mockRejectedValue(new LlmError("Timeout"));
      await expect(
        a.port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 499 }),
      ).rejects.toMatchObject({ kind: "Timeout" });
      expect(a.inner.generateJson).toHaveBeenCalledTimes(1);

      const b = build({ random: () => 0 });
      b.inner.generateJson.mockRejectedValue(new LlmError("Timeout"));
      await expect(
        b.port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 500 }),
      ).rejects.toMatchObject({ kind: "Timeout" });
      expect(b.inner.generateJson).toHaveBeenCalledTimes(2);
    };

    it("the backoff stays below 200 ms and counts against the deadline (B2.4)", async () => {
      jest.useFakeTimers();
      try {
        await backoff();
      } finally {
        jest.useRealTimers();
      }
    });

    const backoff = async () => {
      const a = build({ random: () => 0.999 });
      a.inner.generateJson
        .mockRejectedValueOnce(new LlmError("Timeout"))
        .mockResolvedValueOnce(result());
      await a.port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 5000 });
      expect(a.sleep.mock.calls[0][0]).toBeLessThan(200);
      expect(a.sleep.mock.calls[0][0]).toBeGreaterThan(0);

      // 600 ms bound: 600 - 199 = 401 < 500, so the backoff makes the retry not fit.
      const b = build({ random: () => 0.999 });
      b.inner.generateJson.mockRejectedValue(new LlmError("Timeout"));
      await expect(
        b.port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 600 }),
      ).rejects.toMatchObject({ kind: "Timeout" });
      expect(b.inner.generateJson).toHaveBeenCalledTimes(1);
    };

    it("an abort during the backoff sleep maps to Aborted and frees everything (B2.4)", async () => {
      const { port, inner, quota, limiter } = build({ realSleep: true, random: () => 0.9 });
      const ac = new AbortController();
      inner.generateJson.mockImplementation(async () => {
        setTimeout(() => ac.abort(), 5);
        throw new LlmError("Timeout");
      });
      const o = { ...base, signal: ac.signal, context: { tenantId: "T" } };
      await expect(port.generateJson("conflict_resolution", prompt, o)).rejects.toMatchObject({
        kind: "Aborted",
      });
      expect(inner.generateJson).toHaveBeenCalledTimes(1);
      expect(quota.holding("llm", "T")).toBe(0);
      expect(limiter.inFlight("llm")).toBe(0);
    });
  });

  describe("daily cap alert is rate-limited (A5)", () => {
    it("alerts at most once per tenant per 60 s and counts the suppressed ones", async () => {
      let t = Date.parse("2026-03-01T12:00:00Z");
      const { port, inner, alerts } = build({ cap: 1, now: () => t });
      inner.generateJson.mockResolvedValue(result(2));
      const a = { ...base, context: { tenantId: "A" } };
      const b = { ...base, context: { tenantId: "B" } };
      await port.generateJson("conflict_resolution", prompt, a);
      await port.generateJson("conflict_resolution", prompt, b);
      for (let i = 0; i < 5; i++) {
        await port.generateJson("conflict_resolution", prompt, a).catch(() => undefined);
      }
      await port.generateJson("conflict_resolution", prompt, b).catch(() => undefined);
      expect(alerts.record).toHaveBeenCalledTimes(2); // once for A, once for B
      expect(port.suppressedCapAlerts).toBe(4);
      t += 61_000;
      await port.generateJson("conflict_resolution", prompt, a).catch(() => undefined);
      expect(alerts.record).toHaveBeenCalledTimes(3);
    });
  });

  describe("hold bound for unbounded calls", () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());
    const unb = { ...base, timeoutMs: 0 };

    it("aborts an unbounded call whose adapter never settles, freeing slot and quota", async () => {
      const { port, inner, limiter, quota } = build({ holdBoundMs: 5000 });
      let seen: AbortSignal | undefined;
      inner.generateJson.mockImplementation((_t: unknown, _p: unknown, o: { signal?: AbortSignal }) => {
        seen = o.signal;
        return hang(result());
      });
      const o = { ...unb, context: { tenantId: "T" } };
      const p = port.generateJson("conflict_resolution", prompt, o);
      const assertion = expect(p).rejects.toMatchObject({ kind: "Timeout" });
      await tick();
      expect(limiter.inFlight("llm")).toBe(1);
      expect(quota.holding("llm", "T")).toBe(1);
      await jest.advanceTimersByTimeAsync(5000);
      await assertion;
      const err = await p.catch((e) => e);
      expect(err.opts.reason).toBe("hold_bound");
      expect(seen?.aborted).toBe(true);
      expect(limiter.inFlight("llm")).toBe(0);
      expect(quota.holding("llm", "T")).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
      expect(inner.generateJson).toHaveBeenCalledTimes(1); // hold_bound is not retried
    });

    it("forwards timeoutMs unchanged and lets the adapter see the caller's abort", async () => {
      const { port, inner } = build({ holdBoundMs: 5000 });
      const ac = new AbortController();
      let seen: AbortSignal | undefined;
      inner.generateJson.mockImplementation(
        (_t: unknown, _p: unknown, o: { signal?: AbortSignal }) => {
          seen = o.signal;
          return new Promise((_r, rej) =>
            o.signal?.addEventListener("abort", () => rej(new LlmError("Aborted"))),
          );
        },
      );
      const p = port.generateJson("conflict_resolution", prompt, { ...unb, signal: ac.signal });
      const assertion = expect(p).rejects.toMatchObject({ kind: "Aborted" });
      await tick();
      expect(inner.generateJson.mock.calls[0][2].timeoutMs).toBe(0);
      ac.abort();
      await assertion;
      expect(seen?.aborted).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    });

    it("a queued unbounded waiter times out at the hold bound", async () => {
      const { port, inner, limiter } = build({ maxConcurrent: 1, maxQueue: 3, holdBoundMs: 5000 });
      inner.generateJson.mockImplementationOnce(() => hang(result()));
      track(port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 600_000 }));
      await tick();
      const w = port.generateJson("conflict_resolution", prompt, unb);
      const caught = w.catch((e) => e);
      await tick();
      expect(limiter.queued("llm")).toBe(1);
      await jest.advanceTimersByTimeAsync(5000);
      const err = await caught;
      expect(err).toMatchObject({ kind: "Timeout" });
      expect(err.opts.reason).toBe("hold_bound");
      expect(limiter.queued("llm")).toBe(0);
    });

    it("a retried unbounded call gets a fresh hold-bounded queue wait", async () => {
      const { port, inner } = build({ maxConcurrent: 2, maxQueue: 3, holdBoundMs: 5000, random: () => 0 });
      const gates: Array<{ res: (r: LlmJsonResult) => void; rej: (e: unknown) => void }> = [];
      inner.generateJson.mockImplementation(
        () => new Promise<LlmJsonResult>((res, rej) => gates.push({ res, rej })),
      );
      // blockers hold both slots; the unbounded call queues, gets a slot, fails 503 at t=4000
      const blockerA = port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 600_000 });
      await tick();
      const p = port.generateJson("conflict_resolution", prompt, unb);
      await tick();
      await jest.advanceTimersByTimeAsync(4000);
      const blockerB = port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 600_000 });
      await tick();
      gates[1].rej(new LlmError("UpstreamError", { httpStatus: 503 })); // p's first attempt
      await tick();
      // p retries at t=4000 and must queue behind blockerB with a deadline of 4000+5000
      await jest.advanceTimersByTimeAsync(2000); // t=6000 > the ORIGINAL start+5000
      gates[0].res(result()); // blockerA frees a slot
      await tick();
      expect(gates).toHaveLength(4);
      gates[3].res(result());
      await expect(p).resolves.toBeDefined();
      gates[2].res(result());
      await blockerA;
      await blockerB;
    });

    it("a caller with an explicit timeoutMs is not affected by the hold bound", async () => {
      const { port, inner } = build({ holdBoundMs: 1000 });
      let done!: (r: LlmJsonResult) => void;
      inner.generateJson.mockImplementation(() => new Promise<LlmJsonResult>((r) => (done = r)));
      const p = port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 60_000 });
      await tick();
      await jest.advanceTimersByTimeAsync(30_000);
      expect(inner.generateJson.mock.calls[0][2].signal).toBeUndefined();
      done(result());
      await expect(p).resolves.toBeDefined();
    });

    it("an unbounded call that finishes in time leaves no timer or listener", async () => {
      const { port, inner } = build({ holdBoundMs: 5000 });
      inner.generateJson.mockResolvedValue(result());
      const ac = new AbortController();
      const add = jest.spyOn(ac.signal, "addEventListener");
      const rem = jest.spyOn(ac.signal, "removeEventListener");
      await port.generateJson("conflict_resolution", prompt, { ...unb, signal: ac.signal });
      expect(jest.getTimerCount()).toBe(0);
      expect(rem).toHaveBeenCalledTimes(add.mock.calls.length);
    });
  });

  describe("documented untenanted bucket", () => {
    it("untenanted callers share one quota; a tenanted caller has its own bucket", async () => {
      const { port, inner, limiter } = build({ maxConcurrent: 1, maxQueue: 4, maxPerTenant: 2 });
      inner.generateJson.mockImplementation(() => hang(result()));
      track(port.generateJson("conflict_resolution", prompt, base));
      track(port.generateJson("conflict_resolution", prompt, base));
      await tick();
      await expect(
        port.generateJson("conflict_resolution", prompt, base),
      ).rejects.toMatchObject({ kind: "RateLimited" });
      track(port.generateJson("conflict_resolution", prompt, { ...base, context: { tenantId: "T" } }));
      await tick();
      expect(limiter.queued("llm")).toBe(2); // one untenanted + T, T not starved
    });
  });

  describe("hold bound details (round 3)", () => {
    beforeEach(() => jest.useFakeTimers());
    const unb = { ...base, timeoutMs: 0 };

    it.each([[NaN], [Infinity], [-5]])(
      "timeoutMs %s is unbounded: the hold bound still applies",
      async (timeoutMs) => {
        const { port, inner, limiter } = build({ holdBoundMs: 3000 });
        inner.generateJson.mockImplementation(() => hang(result()));
        const p = port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs });
        const caught = p.catch((e) => e);
        await tick();
        await jest.advanceTimersByTimeAsync(3000);
        const err = await caught;
        expect(err).toMatchObject({ kind: "Timeout" });
        expect(err.opts.reason).toBe("hold_bound");
        expect(limiter.inFlight("llm")).toBe(0);
      },
    );

    it("an adapter that rejects synchronously inside the abort listener cannot beat hold_bound", async () => {
      const { port, inner } = build({ holdBoundMs: 3000 });
      inner.generateJson.mockImplementation(
        (_t: unknown, _p: unknown, o: { signal: AbortSignal }) =>
          new Promise((_res, rej) =>
            o.signal.addEventListener("abort", () => rej(new LlmError("Aborted"))),
          ),
      );
      const caught = port.generateJson("conflict_resolution", prompt, unb).catch((e) => e);
      await tick();
      await jest.advanceTimersByTimeAsync(3000);
      const err = await caught;
      expect(err).toMatchObject({ kind: "Timeout" });
      expect(err.opts.reason).toBe("hold_bound");
      expect(inner.generateJson).toHaveBeenCalledTimes(1);
    });

    it("an adapter that answers 503 on abort is NOT retried after the hold bound", async () => {
      const { port, inner, limiter } = build({ holdBoundMs: 3000 });
      inner.generateJson.mockImplementation(
        (_t: unknown, _p: unknown, o: { signal: AbortSignal }) =>
          new Promise((_res, rej) =>
            o.signal.addEventListener("abort", () =>
              rej(new LlmError("UpstreamError", { httpStatus: 503 })),
            ),
          ),
      );
      const caught = port.generateJson("conflict_resolution", prompt, unb).catch((e) => e);
      await tick();
      await jest.advanceTimersByTimeAsync(3000);
      await tick();
      const err = await caught;
      expect(err.opts.reason).toBe("hold_bound");
      expect(inner.generateJson).toHaveBeenCalledTimes(1);
      expect(limiter.inFlight("llm")).toBe(0);
    });
  });

  describe("post-queue clamp (round 3)", () => {
    it("a slot granted after the deadline but before the waiter timer fired forwards timeoutMs 1, never 0/negative", async () => {
      jest.useFakeTimers();
      const { port, inner } = build({ maxConcurrent: 1, maxQueue: 2 });
      inner.generateJson.mockImplementation(() => hang(result()));
      const first = track(port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 600_000 }));
      await tick();
      const second = track(port.generateJson("conflict_resolution", prompt, { ...base, timeoutMs: 1000 }));
      await tick();
      jest.setSystemTime(Date.now() + 2000); // past the deadline, timer not fired
      settlers.splice(0, 1)[0](); // first call finishes -> waiter granted
      await first;
      await tick();
      expect(inner.generateJson).toHaveBeenCalledTimes(2);
      expect(inner.generateJson.mock.calls[1][2].timeoutMs).toBe(1);
      settlers.splice(0).forEach((f) => f());
      await second;
    });
  });

  describe("real sleep and backoff (round 3)", () => {
    it("releases the slot BEFORE sleeping and aborts the real sleep", async () => {
      const { port, inner, limiter } = build({ realSleep: true, random: () => 0.9 });
      const ac = new AbortController();
      let heldWhileSleeping = -1;
      inner.generateJson.mockImplementation(async () => {
        setTimeout(() => (heldWhileSleeping = limiter.inFlight("llm")), 2);
        setTimeout(() => ac.abort(), 8);
        throw new LlmError("UpstreamError", { httpStatus: 503 });
      });
      await expect(
        port.generateJson("conflict_resolution", prompt, { ...base, signal: ac.signal }),
      ).rejects.toMatchObject({ kind: "Aborted" });
      expect(heldWhileSleeping).toBe(0);
      expect(inner.generateJson).toHaveBeenCalledTimes(1);
    });

    it("abortableSleep resolves after the delay and cleans its timer and listener", async () => {
      jest.useFakeTimers();
      const ac = new AbortController();
      const add = jest.spyOn(ac.signal, "addEventListener");
      const rem = jest.spyOn(ac.signal, "removeEventListener");
      const p = abortableSleep(100, ac.signal);
      await jest.advanceTimersByTimeAsync(100);
      await expect(p).resolves.toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
      expect(rem).toHaveBeenCalledTimes(add.mock.calls.length);
    });

    it("abortableSleep rejects Aborted on abort (and when pre-aborted) and clears its timer", async () => {
      jest.useFakeTimers();
      const ac = new AbortController();
      const p = abortableSleep(10_000, ac.signal);
      const assertion = expect(p).rejects.toMatchObject({ kind: "Aborted" });
      ac.abort();
      await assertion;
      expect(jest.getTimerCount()).toBe(0);
      await expect(abortableSleep(10, ac.signal)).rejects.toMatchObject({ kind: "Aborted" });
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});
