import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../../database/prisma.service.js';
import { AiBudget, AiBudgetReachedError } from '../../../../modules/llm/infrastructure/ai-budget.js';
import type { AiBudgetConfig, AiBudgetLimits } from '../../../../modules/llm/llm.config.js';
import { describeDb } from '../projects/projects-db.harness.js';

/**
 * ALY-377 AC-10 to AC-12, AC-18 on real PostgreSQL (ciOnly: skipped locally without OAUTH_DATABASE_URL). Two budgets on two
 * connections stand for two API instances. Run alone:
 * OAUTH_DATABASE_URL=<url> DATABASE_URL=<url> NODE_ENV=test bunx jest --runInBand --forceExit --testPathPatterns "ai-budget.db"
 */
const LIMITS: AiBudgetLimits = { free: 300, freeNew: 100, freeTotal: 2000, perPerson: 1000 };

// ciOnly
describeDb('the stored AI budget (ALY-377 BR-05)', () => {
  let first: PrismaService;
  let second: PrismaService;
  const plans: Record<'free' | 'paid', string> = { free: '', paid: '' };
  const tenants: string[] = [];
  const people: string[] = [];

  const budget = (over: Partial<AiBudgetLimits> = {}, mode: AiBudgetConfig['mode'] = 'enforce', prisma = first) => new AiBudget(prisma, { mode, limits: { ...LIMITS, ...over } });
  const refused = (work: Promise<unknown>) => expect(work).rejects.toBeInstanceOf(AiBudgetReachedError);

  async function organization(plan: 'free' | 'paid', ageDays = 30): Promise<string> {
    const { id } = await first.tenant.create({
      data: { name: 'T', type: 'individual', user_id: randomUUID(), plan_id: plans[plan], created_at: new Date(Date.now() - ageDays * 86_400_000) },
    });
    tenants.push(id);
    return id;
  }
  async function member(tenantId: string, status: 'active' | 'invited' | 'inactive') {
    const email = `${randomUUID()}@example.test`;
    const user = await first.user.create({ data: { email, name: 'P', type: 'enterprise' } });
    people.push(user.id);
    await first.tenantUser.create({ data: { tenant_id: tenantId, user_id: user.id, email, name: 'P', status } });
  }
  const used = async () =>
    Object.fromEntries(
      (await first.$queryRaw<Array<{ scope: string; tokens: bigint }>>`SELECT scope, tokens FROM public.ai_usage_daily WHERE day = (now() AT TIME ZONE 'utc')::date AND tokens > 0`).map((r) => [r.scope, Number(r.tokens)]),
    );

  beforeAll(async () => {
    first = new PrismaService();
    second = new PrismaService();
    await Promise.all([first.$connect(), second.$connect()]);
    for (const type of ['free', 'paid'] as const) plans[type] = (await first.plan.create({ data: { name: `budget-${type}-${randomUUID()}`, type } })).id;
  }, 60_000);
  beforeEach(() => first.$executeRaw`DELETE FROM public.ai_usage_daily`);
  afterAll(async () => {
    await first.$executeRaw`DELETE FROM public.ai_usage_daily`;
    await first.tenantUser.deleteMany({ where: { tenant_id: { in: tenants } } });
    await first.user.deleteMany({ where: { id: { in: people } } });
    await first.tenant.deleteMany({ where: { id: { in: tenants } } });
    await first.plan.deleteMany({ where: { id: { in: Object.values(plans) } } });
    await Promise.all([first.$disconnect(), second.$disconnect()]);
  });

  it('a free organization stops at its own budget, and a refused call counts nowhere; a paying one is served (AC-10)', async () => {
    const [free, paid] = [await organization('free'), await organization('paid')];
    await budget().reserve(free, 290);
    await refused(budget().reserve(free, 11));
    expect(await used()).toEqual({ [free]: 290, free: 290 });
    await budget().reserve(free, 10);
    await budget().reserve(paid, 1000);
    expect(await used()).toEqual({ [free]: 300, free: 300, [paid]: 1000 });
  });

  it('a paying organization has its budget for each active or invited person', async () => {
    const paid = await organization('paid');
    for (const status of ['active', 'invited', 'inactive'] as const) await member(paid, status);
    await budget().reserve(paid, 2000);
    await refused(budget().reserve(paid, 1));
  });

  it('the common budget used up: every free organization and a call without one are refused, a paying one is served (AC-11)', async () => {
    const [a, b, paid] = [await organization('free'), await organization('free'), await organization('paid')];
    await budget({ freeTotal: 250 }).reserve(a, 200);
    await budget({ freeTotal: 250 }).reserve(undefined, 50);
    for (const tenant of [a, b, undefined, randomUUID()]) await refused(budget({ freeTotal: 250 }).reserve(tenant, 1));
    await budget({ freeTotal: 250 }).reserve(paid, 500);
    expect(await used()).toEqual({ [a]: 200, free: 250, [paid]: 500 });
  });

  it('organizations younger than 7 days share a quarter of it, and an older one goes on (AC-18)', async () => {
    const limits = { freeTotal: 400 };
    const [young, younger, old] = [await organization('free', 6.9), await organization('free', 0), await organization('free', 7.1)];
    await budget(limits).reserve(young, 60);
    await refused(budget(limits).reserve(young, 41)); // its own 100
    await budget(limits).reserve(younger, 40);
    await refused(budget(limits).reserve(younger, 1));
    await budget(limits).reserve(old, 200);
    expect(await used()).toEqual({ [young]: 60, [younger]: 40, free_new: 100, [old]: 200, free: 300 });
  });

  it('two instances that start the day together add up and never pass a budget (AC-12)', async () => {
    const free = await Promise.all([organization('free'), organization('free', 1), organization('free')]);
    const instances = [budget({ freeTotal: 400 }), budget({ freeTotal: 400 }, 'enforce', second)];
    const calls = Array.from({ length: 120 }, (_, i) => instances[i % 2].reserve(free[i % 3], 7).then((r) => (i % 5 === 0 ? r.settle(7) : undefined)));
    const results = await Promise.allSettled(calls);
    const served = results.filter((r) => r.status === 'fulfilled').length;
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(AiBudgetReachedError);
    const now = await used();
    expect(now.free).toBe(served * 7);
    expect(now.free).toBe(free.reduce((sum, id) => sum + now[id], 0));
    // Nobody can take more: what is left is too small for one more call, or each organization is at its own budget
    expect(now.free).toBeGreaterThan(400 - 7);
    expect(now.free).toBeLessThanOrEqual(400);
    await refused(budget({ freeTotal: 400 }).reserve(free[0], 7)); // after a restart
  }, 30_000);

  it('the reported tokens replace the estimate, up or down, in every row of the call', async () => {
    const young = await organization('free', 1);
    await (await budget().reserve(young, 50)).settle(20);
    await (await budget().reserve(young, 10)).settle(35);
    expect(await used()).toEqual({ [young]: 55, free: 55, free_new: 55 });
  });

  it('counting only: never refuses, also without numbers', async () => {
    const free = await organization('free');
    await budget({ free: 1, freeTotal: 1 }, 'count').reserve(free, 500);
    await new AiBudget(first, { mode: 'count', limits: null }).reserve(free, 500);
    expect(await used()).toEqual({ [free]: 1000, free: 1000 });
  });

  it('the first call of a day removes rows older than 90 days', async () => {
    await first.$executeRaw`INSERT INTO public.ai_usage_daily (day, scope, tokens) SELECT (now() AT TIME ZONE 'utc')::date - age, 'free', 1 FROM unnest(ARRAY[1, 90, 91, 400]) AS age`;
    await budget().reserve(undefined, 1);
    for (let i = 0; i < 50 && (await first.aiUsageDaily.count()) > 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await first.aiUsageDaily.count()).toBe(3);
  });

  /** NFR-01 (at most 5 ms at the 95th percentile) is measured by hand: a shared test server would make a limit here fail by chance. */
  (process.env.AI_BUDGET_TIMING ? it : it.skip)('timing of 1000 reservations', async () => {
    const free = await organization('free');
    const one = budget({ free: 1e9, freeTotal: 1e9 });
    const times: number[] = [];
    for (let i = 0; i < 1000; i += 1) {
      const start = performance.now();
      await one.reserve(free, 1);
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    process.stdout.write(`reserve ms: p50 ${times[500].toFixed(2)} p95 ${times[950].toFixed(2)} max ${times[999].toFixed(2)}\n`);
  });
});
