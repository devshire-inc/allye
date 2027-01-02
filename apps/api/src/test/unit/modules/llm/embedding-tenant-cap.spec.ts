/** ALY-377 AC-10, AC-13: the daily AI budget in LimitedEmbeddingPort. */
import { AiBudgetReachedError, AiBudgetUnavailableError, TenantEmbeddingCapHttpException } from "../../../../modules/llm/infrastructure/ai-budget";
import { LimitedEmbeddingPort, RetryingEmbeddingPort } from "../../../../modules/llm/infrastructure/retrying-embedding.port";
import { RateLimiter } from "../../../../modules/llm/infrastructure/rate-limiter";
import { TenantQuota } from "../../../../modules/llm/infrastructure/tenant-quota";
import { EmbeddingError, type EmbeddingResult } from "../../../../modules/llm/ports/embedding.port";

const ok: EmbeddingResult = { vector: [0.1], model: "m", dimensions: 1 };

function build() {
  const inner = {
    embedDocument: jest.fn().mockResolvedValue(ok),
    embedQuery: jest.fn().mockResolvedValue(ok),
    embedDocuments: jest.fn().mockResolvedValue([ok]),
  };
  const limiter = new RateLimiter({ maxConcurrent: 5, maxQueue: 5, retryAfterMs: 900 });
  const quota = new TenantQuota({ maxPerTenant: 5 });
  const budget = { reserve: jest.fn(async (_tenant: string | undefined, _tokens: number) => ({ settle: jest.fn(async () => undefined) })) };
  const limited = new LimitedEmbeddingPort(inner, { limiter, quota, retryAfterMs: 900, budget });
  const sleep = jest.fn().mockResolvedValue(undefined);
  return { inner, limiter, quota, budget, sleep, port: new RetryingEmbeddingPort(limited, { boundMs: 8000, sleep }) };
}
const A = { context: { tenantId: "A" } };
const resetsAt = new Date(Date.now() + 3_600_000);

describe("LimitedEmbeddingPort AI budget", () => {
  it("reserves UTF-8 bytes / 3 of all texts, for the organization or for none", async () => {
    const { port, budget } = build();
    await port.embedDocument("éé", A);
    await port.embedQuery("abcdef", A);
    await port.embedDocuments(["abc", "defg"], A);
    await port.embedDocument("abc");
    expect(budget.reserve.mock.calls).toEqual([["A", 2], ["A", 2], ["A", 3], [undefined, 1]]);
  });

  it("reserves before each attempt", async () => {
    const { port, budget, inner } = build();
    inner.embedDocument.mockRejectedValueOnce(new EmbeddingError("Unavailable"));
    await port.embedDocument("abc", A);
    expect([budget.reserve.mock.calls.length, inner.embedDocument.mock.calls.length]).toEqual([2, 2]);
    expect(budget.reserve.mock.invocationCallOrder[0]).toBeLessThan(inner.embedDocument.mock.invocationCallOrder[0]);
  });

  it("no room, a person waits: the 429, without a call or a retry", async () => {
    const { port, budget, inner, limiter, quota } = build();
    budget.reserve.mockRejectedValue(new AiBudgetReachedError(resetsAt));
    for (const call of [port.embedDocument("a", A), port.embedQuery("a", A), port.embedDocuments(["a"], A)]) {
      const error = await call.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TenantEmbeddingCapHttpException);
      expect((error as TenantEmbeddingCapHttpException).getResponse()).toMatchObject({ code: "AI_BUDGET_REACHED", details: { resetsAt: resetsAt.toISOString() } });
    }
    expect(budget.reserve).toHaveBeenCalledTimes(3);
    for (const method of Object.values(inner)) expect(method).not.toHaveBeenCalled();
    expect([limiter.inFlight("embedding"), quota.trackedBuckets]).toEqual([0, 0]);
  });

  it("no room, background work: deferred until the reset, not retried now", async () => {
    const { port, budget, inner, sleep } = build();
    budget.reserve.mockRejectedValue(new AiBudgetReachedError(resetsAt));
    const error = (await port.embedDocument("a", { context: { tenantId: "A", background: true } }).catch((e: unknown) => e)) as EmbeddingError;
    expect(error).toMatchObject({ kind: "RateLimited", opts: { reason: "tenant_daily_cap" } });
    expect(error.retryAfterMs).toBeGreaterThan(3_500_000);
    expect([inner.embedDocument.mock.calls.length, sleep.mock.calls.length]).toEqual([0, 0]);
  });

  it("budget not readable: unavailable, not retried", async () => {
    const { port, budget, inner } = build();
    budget.reserve.mockRejectedValue(new AiBudgetUnavailableError());
    await expect(port.embedDocument("a", A)).rejects.toMatchObject({ kind: "Unavailable", opts: { reason: "tenant_daily_cap" } });
    expect([budget.reserve.mock.calls.length, inner.embedDocument.mock.calls.length]).toEqual([1, 0]);
  });

  it("budget not readable, background work: deferred for a minute, so a page uses no attempt", async () => {
    const { port, budget, inner, sleep } = build();
    budget.reserve.mockRejectedValue(new AiBudgetUnavailableError());
    const call = port.embedDocument("a", { context: { tenantId: "A", background: true } });
    await expect(call).rejects.toMatchObject({ kind: "RateLimited", retryAfterMs: 60_000, opts: { reason: "tenant_daily_cap" } });
    expect([budget.reserve.mock.calls.length, inner.embedDocument.mock.calls.length, sleep.mock.calls.length]).toEqual([1, 0, 0]);
  });

  it("a call given up while it waited for a slot reserves nothing", async () => {
    const { port, budget } = build();
    const given = new AbortController();
    given.abort();
    await expect(port.embedDocument("a", { ...A, signal: given.signal })).rejects.toMatchObject({ kind: "Aborted" });
    expect(budget.reserve).not.toHaveBeenCalled();
  });
});
