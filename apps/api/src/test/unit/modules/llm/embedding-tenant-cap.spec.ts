/** ALY-223.5 — per-tenant daily embeddings cap in LimitedEmbeddingPort (BR-03, AC-05, AC-06). */
import { HttpException } from "@nestjs/common";
import {
  LimitedEmbeddingPort,
  RetryingEmbeddingPort,
} from "../../../../modules/llm/infrastructure/retrying-embedding.port";
import { RateLimiter } from "../../../../modules/llm/infrastructure/rate-limiter";
import { DailySpendCap, TenantQuota } from "../../../../modules/llm/infrastructure/tenant-quota";
import { EmbeddingError, type EmbeddingResult } from "../../../../modules/llm/ports/embedding.port";

const ok: EmbeddingResult = { vector: [0.1], model: "m", dimensions: 1 };
const DAY0 = Date.UTC(2026, 0, 10, 12, 0, 0);
const CAP = 100; // tokens; 400 chars = 100 tokens

const mkInner = () => ({
  embedDocument: jest.fn().mockResolvedValue(ok),
  embedQuery: jest.fn().mockResolvedValue(ok),
  embedDocuments: jest.fn().mockResolvedValue([ok]),
});

function build(mode: "log" | "enforce", clock = { t: DAY0 }) {
  const inner = mkInner();
  const logger = { warn: jest.fn() };
  const now = () => clock.t;
  const port = new LimitedEmbeddingPort(inner, {
    limiter: new RateLimiter({ maxConcurrent: 5, maxQueue: 5, retryAfterMs: 900 }),
    quota: new TenantQuota({ maxPerTenant: 5 }),
    retryAfterMs: 900,
    now,
    tenantCap: { cap: new DailySpendCap(CAP, now), capTokens: CAP, mode, logger },
  });
  return { port, inner, logger, clock };
}

const big = "x".repeat(400); // exactly CAP tokens

describe("LimitedEmbeddingPort tenant daily cap", () => {
  it("accumulates per tenant and isolates tenants (BR-03)", async () => {
    const { port, logger } = build("log");
    await port.embedDocument(big, { context: { tenantId: "A" } });
    await port.embedDocument("hi", { context: { tenantId: "B" } });
    await port.embedDocument("hi", { context: { tenantId: "A" } }); // A is over
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toContain("tenant=A");
  });

  it("log mode processes every request and logs tenant, usage and cap (AC-06)", async () => {
    const { port, inner, logger } = build("log");
    await port.embedQuery(big, { context: { tenantId: "A" } });
    await expect(port.embedQuery("again", { context: { tenantId: "A" } })).resolves.toBe(ok);
    expect(inner.embedQuery).toHaveBeenCalledTimes(2);
    const msg = logger.warn.mock.calls[0][0] as string;
    expect(msg).toContain("tenant=A");
    expect(msg).toContain("usage=100");
    expect(msg).toContain("cap=100");
  });

  it("estimates batch usage as characters / 4 across all texts", async () => {
    const { port, logger } = build("log");
    await port.embedDocuments(["x".repeat(200), "x".repeat(200)], { context: { tenantId: "A" } });
    await port.embedDocument("z", { context: { tenantId: "A" } });
    expect(logger.warn.mock.calls[0][0]).toContain("usage=100");
  });

  it("does not charge a failed call", async () => {
    const { port, inner, logger } = build("log");
    inner.embedDocument.mockRejectedValueOnce(new EmbeddingError("Unavailable"));
    await expect(port.embedDocument(big, { context: { tenantId: "A" } })).rejects.toBeInstanceOf(
      EmbeddingError,
    );
    await port.embedDocument("z", { context: { tenantId: "A" } });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("enforce: interactive caller gets 429 with the documented message, other tenants unaffected (AC-05)", async () => {
    const { port, inner } = build("enforce");
    await port.embedDocument(big, { context: { tenantId: "A" } });
    const err = await port
      .embedDocument("again", { context: { tenantId: "A" } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
    expect((err as HttpException).message).toBe(
      "Your organization reached its daily embeddings limit (100 tokens). It resets at 2026-01-11 00:00 UTC. Contact your admin to raise it.",
    );
    expect(inner.embedDocument).toHaveBeenCalledTimes(1);
    await expect(port.embedDocument("hi", { context: { tenantId: "B" } })).resolves.toBe(ok);
  });

  it("enforce: background caller is deferred with a non-retried RateLimited error (AC-05)", async () => {
    const { port, inner } = build("enforce");
    const ctx = { tenantId: "A", background: true };
    await port.embedDocuments([big], { context: ctx });
    const err = await port.embedDocuments(["y"], { context: ctx }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
    expect(err).toMatchObject({
      kind: "RateLimited",
      opts: expect.objectContaining({ reason: "tenant_daily_cap" }),
    });
    expect((err as EmbeddingError).retryAfterMs).toBe(12 * 3600 * 1000);
    expect(inner.embedDocuments).toHaveBeenCalledTimes(1);
  });

  it("the retry decorator does not retry a deferred call", async () => {
    // Real clock: the limiter's own deadline check uses Date.now.
    const { port, inner, clock } = build("enforce", { t: Date.now() });
    const retrying = new RetryingEmbeddingPort(port, {
      boundMs: 8000,
      now: () => clock.t,
      sleep: jest.fn().mockResolvedValue(undefined),
    });
    const ctx = { tenantId: "A", background: true };
    await retrying.embedDocuments([big], { context: ctx });
    await expect(retrying.embedDocuments(["y"], { context: ctx })).rejects.toMatchObject({
      kind: "RateLimited",
    });
    expect(inner.embedDocuments).toHaveBeenCalledTimes(1);
  });

  it("resets at the UTC day change using the injected clock", async () => {
    const { port, clock } = build("enforce");
    await port.embedDocument(big, { context: { tenantId: "A" } });
    await expect(port.embedDocument("a", { context: { tenantId: "A" } })).rejects.toBeInstanceOf(
      HttpException,
    );
    clock.t = Date.UTC(2026, 0, 11, 0, 0, 1);
    await expect(port.embedDocument("a", { context: { tenantId: "A" } })).resolves.toBe(ok);
  });

  it("enforce: missing tenant on an interactive call throws naming the caller", async () => {
    const { port, inner } = build("enforce");
    await expect(
      port.embedDocument("a", { context: { caller: "unit-caller" } as never }),
    ).rejects.toThrow(/tenantId.*unit-caller/);
    await expect(port.embedDocument("a")).rejects.toThrow(/tenantId/);
    expect(inner.embedDocument).not.toHaveBeenCalled();
  });

  it("enforce: missing tenant on a background call is processed and logged, not bucketed", async () => {
    const { port, inner, logger } = build("enforce");
    await expect(
      port.embedDocuments([big], { context: { background: true, caller: "backfill" } as never }),
    ).resolves.toEqual([ok]);
    await port.embedDocuments(["y"], { context: { background: true, caller: "backfill" } as never });
    expect(inner.embedDocuments).toHaveBeenCalledTimes(2);
    expect(logger.warn.mock.calls[0][0]).toContain("caller=backfill");
  });

  it("log mode: missing tenant never breaks the request and is logged", async () => {
    const { port, logger } = build("log");
    await expect(port.embedDocument("a")).resolves.toBe(ok);
    expect(logger.warn.mock.calls[0][0]).toContain("missing tenantId");
  });

  it("a cap of 0 disables the guard", async () => {
    const inner = mkInner();
    const port = new LimitedEmbeddingPort(inner, {
      limiter: new RateLimiter({ maxConcurrent: 5, maxQueue: 5, retryAfterMs: 900 }),
      quota: new TenantQuota({ maxPerTenant: 5 }),
      retryAfterMs: 900,
      tenantCap: { cap: new DailySpendCap(0), capTokens: 0, mode: "enforce", logger: { warn: jest.fn() } },
    });
    await port.embedDocument(big);
    await expect(port.embedDocument(big)).resolves.toBe(ok);
  });
});
