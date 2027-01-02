/** ALY-377 BR-05, BR-06, AC-14: what the budget does around its SQL, which is proven on PostgreSQL. */
import { LoggerService } from "../../../../common/logging/logger.service";
import {
  AiBudget,
  AiBudgetReachedError,
  AiBudgetUnavailableError,
  TenantEmbeddingCapHttpException,
  estimateTokens,
} from "../../../../modules/llm/infrastructure/ai-budget";
import type { AiBudgetConfig } from "../../../../modules/llm/llm.config";

const LIMITS = { free: 100, freeNew: 50, freeTotal: 1000, perPerson: 400 };
const DAY = new Date("2026-03-01T00:00:00Z");
const answer = (over: Record<string, unknown> = {}) => [{ day: DAY, free: true, wanted: ["A", "free"], ready: true, full: [], added: { A: 10, free: 10 }, ...over }];

function build(mode: AiBudgetConfig["mode"] = "enforce", limits: AiBudgetConfig["limits"] = LIMITS) {
  const prisma = { $queryRaw: jest.fn(async (..._args: unknown[]): Promise<unknown> => answer()), $executeRaw: jest.fn(async () => 1) };
  return { prisma, budget: new AiBudget(prisma as never, { mode, limits }) };
}

describe("AiBudget", () => {
  let logs: Array<[string, unknown]>;
  const named = (event: string) => logs.filter(([name]) => name === event).map(([, data]) => data);
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date("2026-03-01T05:00:00Z") });
    logs = [];
    for (const level of ["logWarn", "logError"] as const) {
      jest.spyOn(LoggerService, level).mockImplementation((...args: unknown[]) => void logs.push([args[0] as string, (args[1] as { data: unknown }).data]));
    }
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("estimates UTF-8 bytes / 3, rounded up", () => {
    expect([estimateTokens([]), estimateTokens(["abc"]), estimateTokens(["abcd"]), estimateTokens(["é€", "日本"])]).toEqual([0, 1, 2, 4]);
  });

  it("makes the rows on the first call of a day and removes old ones, then counts", async () => {
    const { budget, prisma } = build();
    prisma.$queryRaw.mockResolvedValueOnce(answer({ ready: false, added: {} }));
    await budget.reserve("A", 10);
    expect([prisma.$queryRaw.mock.calls.length, prisma.$executeRaw.mock.calls.length]).toEqual([2, 2]);
  });

  it("refuses with the next 00:00 UTC, and logs each scope once a day", async () => {
    const { budget, prisma } = build();
    prisma.$queryRaw.mockResolvedValue(answer({ full: ["A"], added: {} }));
    for (let i = 0; i < 2; i += 1) {
      const error = await budget.reserve("A", 10).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AiBudgetReachedError);
      expect((error as AiBudgetReachedError).resetsAt.toISOString()).toBe("2026-03-02T00:00:00.000Z");
    }
    expect(named("ai_budget.reached")).toEqual([{ event: "ai_budget.reached", scope: "organization", mode: "enforce", tenantId: "A" }]);
  });

  it("counting only: goes on and logs what it would have refused", async () => {
    const { budget, prisma } = build("count");
    prisma.$queryRaw.mockResolvedValue(answer({ full: ["free"] }));
    await expect(budget.reserve("A", 10)).resolves.toBeDefined();
    expect(named("ai_budget.reached")).toMatchObject([{ scope: "free", mode: "count" }]);
  });

  it("alerts once at 50% before 06:00, at 80% and at 100% of the common budget", async () => {
    const { budget, prisma } = build();
    const use = async (used: number) => {
      prisma.$queryRaw.mockResolvedValueOnce(answer({ added: { A: 1, free: used } }));
      await budget.reserve("A", 10);
    };
    for (const used of [499, 505, 515, 801, 811]) await use(used);
    expect(named("ai_budget.free_pool")).toMatchObject([{ percent: 50 }, { percent: 80 }]);
    prisma.$queryRaw.mockResolvedValueOnce(answer({ full: ["free"], added: {} }));
    await expect(budget.reserve("A", 300)).rejects.toBeInstanceOf(AiBudgetReachedError);
    expect(named("ai_budget.free_pool")).toMatchObject([{ percent: 50 }, { percent: 80 }, { percent: 100 }]);
  });

  it("half the common budget after 06:00 is no alert", async () => {
    jest.setSystemTime(new Date("2026-03-01T06:00:00Z"));
    const { budget, prisma } = build();
    prisma.$queryRaw.mockResolvedValueOnce(answer({ added: { A: 1, free: 505 } }));
    await budget.reserve("A", 10);
    expect(named("ai_budget.free_pool")).toEqual([]);
  });

  describe("when the database does not answer", () => {
    const down = (prisma: ReturnType<typeof build>["prisma"]) => prisma.$queryRaw.mockRejectedValue(new Error("down"));

    it("a paying organization goes on, a free, an unknown and a missing one are refused, with one alert a minute", async () => {
      const { budget, prisma } = build();
      prisma.$queryRaw.mockResolvedValueOnce(answer({ free: false, wanted: ["P"], added: { P: 10 } }));
      await budget.reserve("P", 10);
      await budget.reserve("A", 10);
      down(prisma);
      await expect(budget.reserve("P", 10)).resolves.toBeDefined();
      for (const tenant of ["A", "unknown", undefined]) await expect(budget.reserve(tenant, 10)).rejects.toBeInstanceOf(AiBudgetUnavailableError);
      expect(named("ai_budget.unavailable")).toHaveLength(1);
      jest.advanceTimersByTime(60_000);
      await budget.reserve("P", 10);
      expect(named("ai_budget.unavailable")).toHaveLength(2);
    });

    it("counting only: everybody goes on", async () => {
      const { budget, prisma } = build("count");
      down(prisma);
      await expect(budget.reserve("A", 10)).resolves.toBeDefined();
    });

    it("no answer within a second counts as none", async () => {
      const { budget, prisma } = build();
      prisma.$queryRaw.mockReturnValue(new Promise(() => undefined));
      const refused = expect(budget.reserve("A", 10)).rejects.toBeInstanceOf(AiBudgetUnavailableError);
      await jest.advanceTimersByTimeAsync(1000);
      await refused;
    });

    it("a correction that fails throws nothing", async () => {
      const { budget, prisma } = build();
      const reservation = await budget.reserve("A", 10);
      down(prisma);
      await expect(reservation.settle(20)).resolves.toBeUndefined();
      expect(named("ai_budget.unavailable")).toHaveLength(1);
    });
  });

  it("the answer for a person is 429 AI_BUDGET_REACHED with the time of the reset and Retry-After", () => {
    const error = new TenantEmbeddingCapHttpException(new Date("2026-03-02T00:00:00Z"));
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toMatchObject({ code: "AI_BUDGET_REACHED", details: { resetsAt: "2026-03-02T00:00:00.000Z" } });
    expect(error.headers).toEqual({ "Retry-After": String(19 * 3600) });
  });
});
