import { randomUUID } from 'node:crypto';
import type { MailService } from '../../../../common/mail/mail.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PlanUsageRepository } from '../../../../common/plan-limits/plan-usage.repository.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { EntitlementRepository } from '../../../../modules/billing/entitlement.repository.js';
import { EntitlementService } from '../../../../modules/billing/entitlement.service.js';
import { statementSigner } from '../../../support/statement-signer.js';
import { cleanupHookSeeds, createHookSeedTracker, describeDb, seedUserTenantMembership } from '../../access/hook-credentials-db.harness.js';

/** ALY-380 BR-01, BR-07, AC-01, AC-03, AC-08, AC-19 on real PostgreSQL. Needs the disposable *_oauth_test database. */
// ciOnly
describeDb('applying a statement', () => {
  const prisma = new PrismaService();
  const { settings, statement } = statementSigner();
  const service = new EntitlementService(new EntitlementRepository(prisma), new PlanUsageRepository(), settings, { send: async () => ({ ok: true }) } as unknown as MailService);
  const tracker = createHookSeedTracker();
  const plans: Record<string, string> = {};
  const created: string[] = [];
  let org: string;
  let logError: jest.SpyInstance;

  const apply = (changes: Record<string, unknown> = {}) => service.apply(statement(org, changes));
  const row = () => prisma.organizationEntitlement.findUnique({ where: { tenant_id: org } });
  const planOf = async () => (await prisma.tenant.findUniqueOrThrow({ where: { id: org }, select: { plan: { select: { name: true } } } })).plan.name;
  const setPlan = (name: string) => prisma.tenant.update({ where: { id: org }, data: { plan_id: plans[name] } });
  const refusal = async (run: Promise<unknown>) => run.then(() => 'applied', (error) => [error.getStatus(), error.getResponse().code]);
  const ago = (seconds: number) => new Date((Math.floor(Date.now() / 1000) - seconds) * 1000);
  const pending = (seats: number, seconds: number) =>
    prisma.organizationEntitlement.update({ where: { tenant_id: org }, data: { pending_seats: seats, pending_seats_at: ago(seconds) } });

  beforeAll(async () => {
    await prisma.$connect();
    for (const [name, type] of [['Free', 'free'], ['Paid', 'paid'], [`operator ${randomUUID()}`, 'enterprise']] as const) {
      const found = await prisma.plan.findUnique({ where: { name } });
      const plan = found ?? (await prisma.plan.create({ data: { name, type } }));
      if (!found) created.push(plan.id);
      plans[type === 'enterprise' ? 'operator' : name] = plan.id;
    }
  });
  beforeEach(async () => {
    for (const level of ['logInfo', 'logWarn'] as const) jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
    logError = jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
    org = (await seedUserTenantMembership(prisma, tracker)).tenantId;
    await setPlan('Free');
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await cleanupHookSeeds(prisma, tracker);
    await prisma.plan.deleteMany({ where: { id: { in: created } } });
    await prisma.$disconnect();
  });

  it('AC-01: moves a free organization to Paid and keeps every claim', async () => {
    const text = statement(org, { revision: 4, cancelsAt: '2029-12-31T00:00:00.000Z', readOnlyAt: '2030-01-07T00:00:00.000Z', graceStartedAt: '2029-12-31T00:00:00.000Z', reason: 'cancelled', pastDue: true });
    expect(await service.apply(text)).toEqual({ organization: org, revision: 4 });
    expect(await planOf()).toBe('Paid');
    expect(await row()).toMatchObject({
      revision: 4, generation: 1, plan: 'team', live: true, interval: 'month', seats: 3, past_due: true, reason: 'cancelled', statement: text,
      period_ends_at: new Date('2030-01-01T00:00:00.000Z'), cancels_at: new Date('2029-12-31T00:00:00.000Z'), read_only_at: new Date('2030-01-07T00:00:00.000Z'),
      grace_started_at: new Date('2029-12-31T00:00:00.000Z'), pending_seats: null, checkout_asked_at: null,
    });
  });

  it('AC-08, BR-04: a statement without readOnlyAt ends the grace', async () => {
    await apply({ revision: 1, readOnlyAt: '2030-01-07T00:00:00.000Z', graceStartedAt: '2029-12-31T00:00:00.000Z', reason: 'payment_failed' });
    await apply({ revision: 2 });
    expect(await row()).toMatchObject({ read_only_at: null, grace_started_at: null, reason: null });
  });

  it('AC-03: ends with the highest revision, whatever the order, also at the same moment', async () => {
    const answers = await Promise.all([3, 1, 4, 2, 4].map((revision) => apply({ revision, seats: revision + 1 })));
    expect(Math.max(...answers.map((a) => a.revision))).toBe(4);
    expect(await row()).toMatchObject({ revision: 4, seats: 5 });
    expect(await apply({ revision: 3, seats: 9 })).toEqual({ organization: org, revision: 4 });
    expect(await row()).toMatchObject({ revision: 4, seats: 5 });
  });

  it('AC-03: a newer key wins over any revision, and the older key changes nothing after it', async () => {
    await apply({ revision: 50, seats: 9 });
    expect(await apply({ revision: 1, generation: 2, seats: 2 })).toMatchObject({ revision: 1 });
    expect(await apply({ revision: 60, seats: 9 })).toMatchObject({ revision: 1 });
    expect(await row()).toMatchObject({ revision: 1, generation: 2, seats: 2 });
  });

  it('AC-03: the same revision puts back what was changed by hand, unless it was read earlier', async () => {
    await apply({ revision: 2 });
    const byHand = async () => {
      await prisma.organizationEntitlement.update({ where: { tenant_id: org }, data: { seats: 99 } });
      await setPlan('Free');
    };
    await byHand();
    await apply({ revision: 2, checkedAt: ago(600).toISOString() });
    expect([(await row())?.seats, await planOf()]).toEqual([99, 'Free']);
    await apply({ revision: 2 });
    expect([(await row())?.seats, await planOf()]).toEqual([3, 'Paid']);
  });

  it('a statement with none sets Free only after team; an older one cannot come after it', async () => {
    await apply({ revision: 1 });
    await apply({ revision: 2, plan: 'none' });
    expect(await planOf()).toBe('Free');
    expect(await row()).toMatchObject({ plan: 'none', seats: null, interval: null });
    await apply({ revision: 1 });
    expect(await planOf()).toBe('Free');
  });

  it('BR-07: never changes a plan that an operator set', async () => {
    await setPlan('operator');
    expect(await refusal(apply())).toEqual([409, 'ENTITLEMENT_NOT_MANAGED']);
    expect(await row()).toBeNull();
    await apply({ plan: 'none', revision: 5 });
    expect(await planOf()).toMatch(/^operator /);
    expect(await refusal(apply({ revision: 6 }))).toEqual([409, 'ENTITLEMENT_NOT_MANAGED']);
    expect(await row()).toMatchObject({ plan: 'none', revision: 5 });
  });

  it('AC-19: a cancelled subscription after its paid period keeps the plan', async () => {
    await apply({ revision: 1 });
    await apply({ revision: 2, live: false, readOnlyAt: '2026-01-01T00:00:00.000Z', reason: 'cancelled' });
    expect(await planOf()).toBe('Paid');
    expect(await row()).toMatchObject({ plan: 'team', live: false, seats: 3 });
  });

  it('a service that does not know the organization never ends Team: nothing changes and somebody is told, once a day', async () => {
    await apply({ revision: 3 });
    for (const generation of [1, 2]) expect(await apply({ revision: 0, plan: 'none', generation })).toEqual({ organization: org, revision: 3 });
    expect(await planOf()).toBe('Paid');
    expect(await row()).toMatchObject({ plan: 'team', revision: 3, generation: 1 });
    expect(logError.mock.calls.map(([event, context]) => [event, context.data.reason])).toEqual([['entitlement.rejected', 'unknown_organization']]);
  });

  it('answers 404 for an unknown or deleted organization and writes nothing', async () => {
    expect(await refusal(service.apply(statement(randomUUID())))).toEqual([404, 'ORGANIZATION_NOT_FOUND']);
    await prisma.tenant.update({ where: { id: org }, data: { status: 'cancelled' } });
    expect(await refusal(apply())).toEqual([404, 'ORGANIZATION_NOT_FOUND']);
    expect(await row()).toBeNull();
  });

  it('a missing plan is a fault of this server, never "not found"', async () => {
    const repository = new EntitlementRepository(prisma);
    const error = await repository.transaction((tx) => repository.setPlan(tx, org, 'Missing' as never)).catch((e: unknown) => e);
    expect(error).toEqual(new Error('The plan Missing is missing'));
  });

  it('AC-02: a statement of another organization than the asked one changes nothing', async () => {
    await expect(service.apply(statement(org), randomUUID())).rejects.toMatchObject({ fault: 'organization' });
    expect(await row()).toBeNull();
  });

  it('keeps the time a payment page was asked for, and a first statement counts after it', async () => {
    await prisma.organizationEntitlement.create({ data: { tenant_id: org, checkout_asked_at: ago(60) } });
    await apply();
    expect(await row()).toMatchObject({ plan: 'team', checkout_asked_at: expect.any(Date) });
  });

  describe('BR-03: a request for fewer seats that has no answer yet', () => {
    const waits = async () => (await row())?.pending_seats;
    beforeEach(() => apply({ revision: 5, seats: 5 }));

    it('stays when the same or an unrelated newer statement comes before the request is over', async () => {
      await pending(3, 100);
      await apply({ revision: 5, seats: 5 });
      await apply({ revision: 6, seats: 5, pastDue: true });
      expect(await waits()).toBe(3);
    });

    it('ends with a newer statement that has the asked number', async () => {
      await pending(3, 10);
      await apply({ revision: 6, seats: 3 });
      expect(await waits()).toBeNull();
    });

    it('ends with any statement signed more than 120 seconds later, and not one second before', async () => {
      await pending(3, 400);
      const at = (seconds: number) => Math.floor(ago(400).getTime() / 1000) + seconds;
      await apply({ revision: 5, seats: 5, iat: at(118), exp: at(118) + 600 });
      expect(await waits()).toBe(3);
      await apply({ revision: 5, seats: 5, iat: at(125), exp: at(125) + 600 });
      expect(await waits()).toBeNull();
    });

    it('for Free ends with none, and not with a statement that still has the one seat', async () => {
      await apply({ revision: 6, seats: 1 });
      await pending(1, 10);
      await apply({ revision: 7, seats: 1, pastDue: true });
      expect(await waits()).toBe(1);
      await apply({ revision: 8, plan: 'none' });
      expect(await waits()).toBeNull();
    });
  });

  it('does not block somebody who adds a person at the same moment', async () => {
    const usage = new PlanUsageRepository();
    let applied: Promise<unknown> = Promise.resolve();
    const other = await seedUserTenantMembership(prisma, tracker);
    await prisma.$transaction(async (tx) => {
      await usage.lock(tx, org, 'max_members');
      applied = apply();
      // the statement now holds the organization and waits for the plan limit
      for (let i = 0; i < 100; i += 1) {
        const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
        if (n > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await tx.tenantUser.create({ data: { tenant_id: org, user_id: other.userId, email: other.email, name: 'B', status: 'active' } });
    });
    await applied;
    expect(await planOf()).toBe('Paid');
  });
});
