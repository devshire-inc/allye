import { randomUUID } from 'node:crypto';
import type { HttpException } from '@nestjs/common';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import type { MailService } from '../../../../common/mail/mail.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { PlanUsageRepository } from '../../../../common/plan-limits/plan-usage.repository.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { BillingClient } from '../../../../modules/billing/billing-client.js';
import { BillingJobs } from '../../../../modules/billing/billing.jobs.js';
import { BillingService, type BillingCaller } from '../../../../modules/billing/billing.service.js';
import { EntitlementRepository } from '../../../../modules/billing/entitlement.repository.js';
import { EntitlementService } from '../../../../modules/billing/entitlement.service.js';
import { KbSweeperLock } from '../../../../modules/kb/sweepers/sweeper-lock.js';
import { fakeBillingService } from '../../../support/fake-billing-service.js';
import { cleanupHookSeeds, createHookSeedTracker, describeDb, seedUserTenantMembership } from '../../access/hook-credentials-db.harness.js';

/** ALY-380 AC-01, AC-02, AC-06, AC-09, AC-12, AC-18 on real PostgreSQL, with the fake billing service. Needs the disposable *_oauth_test database. */
// ciOnly
describeDb('requests of managers to the billing service', () => {
  const prisma = new PrismaService();
  const service = fakeBillingService();
  const usage = new PlanUsageRepository();
  const limits = new PlanLimitsService(prisma, 'cloud', usage);
  const entitlements = new EntitlementService(new EntitlementRepository(prisma), usage, service.settings, { send: async () => ({ ok: true }) } as unknown as MailService);
  const client = new BillingClient(service.settings);
  const billing = new BillingService(entitlements, client, new PermissionsService(prisma));
  const jobs = new BillingJobs(service.settings, new KbSweeperLock(prisma), entitlements, billing, client);
  const tracker = createHookSeedTracker();
  const plans: Record<string, string> = {};
  const created: string[] = [];
  let org: string;
  let caller: BillingCaller;

  const row = () => prisma.organizationEntitlement.findUnique({ where: { tenant_id: org } });
  const planOf = async () => (await prisma.tenant.findUniqueOrThrow({ where: { id: org }, select: { plan: { select: { name: true } } } })).plan.name;
  const apply = (changes: Record<string, unknown> = {}) => entitlements.apply(service.statement(org, changes));
  const limit = () => limits.resolveLimit(org, 'max_members');
  const people = () => usage.countPeople(prisma, org);
  const answerOf = (run: Promise<unknown>) => run.then(() => 'done', (error: HttpException) => [error.getStatus(), (error.getResponse() as { code: string }).code]);
  const change = (seats: number) => billing.change(caller, { previewId: 'p', seats });
  const invite = async () => {
    const { userId, email } = await seedUserTenantMembership(prisma, tracker);
    return () =>
      prisma.$transaction(async (tx) => {
        await limits.assertRoom(tx, { tenantId: org, feature: 'max_members' });
        await tx.tenantUser.create({ data: { tenant_id: org, user_id: userId, email, name: 'Guest', status: 'invited' } });
      });
  };
  const addPeople = async (count: number) => {
    for (let i = 0; i < count; i += 1) await (await invite())();
  };
  /** As if the request had been made that long ago. */
  const age = (seconds: number) =>
    prisma.organizationEntitlement.update({ where: { tenant_id: org }, data: { pending_seats_at: new Date((Math.floor(Date.now() / 1000) - seconds) * 1000) } });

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
    for (const level of ['logInfo', 'logWarn', 'logError'] as const) jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
    service.reset();
    service.start();
    const seeded = await seedUserTenantMembership(prisma, tracker);
    org = seeded.tenantId;
    caller = { userId: seeded.userId, tenantId: org, email: seeded.email };
    await prisma.tenant.update({ where: { id: org }, data: { plan_id: plans.Free } });
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await cleanupHookSeeds(prisma, tracker);
    await prisma.plan.deleteMany({ where: { id: { in: created } } });
    await prisma.$disconnect();
  });

  it('AC-01: a payment page, then the statement, gives Team with its seats', async () => {
    let askedAt: Date | null | undefined;
    service.on('checkout', async () => {
      askedAt = (await row())?.checkout_asked_at;
      return { body: { checkoutUrl: 'https://pay.example.test/1' } };
    });
    expect(await billing.checkout(caller, { interval: 'month', seats: 3 })).toEqual({ checkoutUrl: 'https://pay.example.test/1' });
    expect(service.received[0].body).toEqual({ interval: 'month', seats: 3, people: 1, name: expect.stringMatching(/^Hook Org/), email: caller.email });
    expect(askedAt).toBeInstanceOf(Date); // written before the service was asked
    expect(await billing.read(caller)).toMatchObject({ state: 'none', subscription: null });
    service.on('entitlement', { body: { statement: service.statement(org) } });
    await billing.refresh(caller);
    expect([await planOf(), await limit(), (await billing.read(caller)).state]).toEqual(['Paid', 3, 'active']);
  });

  it('offers no payment page for a plan of an operator, or for fewer seats than people', async () => {
    await prisma.tenant.update({ where: { id: org }, data: { plan_id: plans.operator } });
    expect(await answerOf(billing.checkout(caller, { interval: 'month', seats: 3 }))).toEqual([409, 'BILLING_NOT_OFFERED']);
    await prisma.tenant.update({ where: { id: org }, data: { plan_id: plans.Free } });
    const { userId, email } = await seedUserTenantMembership(prisma, tracker);
    await prisma.tenantUser.create({ data: { tenant_id: org, user_id: userId, email, name: 'B', status: 'active' } });
    expect(await answerOf(billing.checkout(caller, { interval: 'month', seats: 1 }))).toEqual([409, 'BILLING_SEATS_BELOW_PEOPLE']);
    expect([await row(), service.received]).toEqual([null, []]);
  });

  describe('AC-06: 5 seats and 3 people', () => {
    beforeEach(async () => {
      await apply({ revision: 5, seats: 5 });
      await addPeople(2);
    });

    it('counts the lower number before the service is asked, and the answer ends the request', async () => {
      let during: number | null = null;
      let pending: Date | null | undefined;
      service.on('change', async () => {
        [during, pending] = [await limit(), (await row())?.pending_seats_at];
        return { body: { statement: service.statement(org, { revision: 6, seats: 3 }) } };
      });
      expect(await change(3)).toMatchObject({ state: 'active' });
      expect(during).toBe(3);
      expect(service.received[0].claims.iat).toBe((pending as unknown as Date).getTime() / 1000);
      expect([await limit(), (await row())?.pending_seats]).toEqual([3, null]);
    });

    it('the answer to the request ends it, whatever number it says', async () => {
      service.on('change', { body: { statement: service.statement(org, { revision: 6, seats: 4 }) } });
      expect(await answerOf(change(3))).toBe('done');
      expect([await limit(), (await row())?.pending_seats]).toEqual([4, null]);
    });

    it('never ends with more people than seats when somebody is invited at the same moment', async () => {
      service.on('change', { body: { statement: service.statement(org, { revision: 6, seats: 3 }) } });
      const guest = await invite();
      const [changed, invited] = await Promise.all([answerOf(change(3)), answerOf(guest())]);
      expect([changed, invited]).toContain('done');
      expect([changed, invited]).not.toEqual(['done', 'done']);
      expect(await people()).toBeLessThanOrEqual((await limit()) as number);
    });

    it('refuses fewer seats than people and asks nobody', async () => {
      expect(await answerOf(change(2))).toEqual([409, 'BILLING_SEATS_BELOW_PEOPLE']);
      expect([await limit(), service.received]).toEqual([5, []]);
    });

    it('a refusal brings the number of the statement back at once', async () => {
      service.on('change', { status: 409, body: { code: 'BILLING_CHANGE_LOCKED' } });
      expect(await answerOf(change(3))).toEqual([409, 'BILLING_CHANGE_LOCKED']);
      expect([await limit(), (await row())?.pending_seats_at]).toEqual([5, null]);
    });

    it('more seats reserve nothing', async () => {
      service.on('change', { status: 402, body: { code: 'BILLING_PAYMENT_DECLINED' } });
      expect(await answerOf(change(8))).toEqual([402, 'BILLING_PAYMENT_DECLINED']);
      expect([await limit(), (await row())?.pending_seats]).toEqual([5, null]);
    });

    it('without an answer the lower number stays until a statement signed after the request decides', async () => {
      expect(await answerOf(change(3))).toEqual([503, 'BILLING_UNAVAILABLE']);
      for (let i = 0; i < 100 && service.received.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      expect(service.received.map((r) => r.path.split('/').pop())).toEqual(['change', 'entitlement']); // asked at once, and the change not sent again
      await apply({ revision: 5, seats: 5 });
      expect(await limit()).toBe(3);
      service.received.length = 0;
      expect(await answerOf(change(4))).toEqual([409, 'BILLING_CHANGE_LOCKED']);
      expect(await answerOf(billing.change(caller, { previewId: 'p', interval: 'year' }))).toEqual([409, 'BILLING_CHANGE_LOCKED']);
      expect(await answerOf(billing.moveToFree(caller))).toEqual([409, 'BILLING_CHANGE_LOCKED']);

      service.on('entitlement', () => ({ body: { statement: service.statement(org, { revision: 5, seats: 5 }) } }));
      await jobs.askForUndecided();
      expect([service.received.length, await limit()]).toEqual([0, 3]); // it can still be accepted
      await age(200);
      await jobs.askForUndecided();
      expect([service.received.length, await limit()]).toEqual([1, 5]);
    });

    it('AC-02: a statement of another organization, or a broken one, inside the answer changes nothing', async () => {
      const other = service.statement(randomUUID(), { revision: 9, seats: 3 });
      for (const statement of [other, `${service.statement(org, { revision: 9, seats: 3 })}x`, undefined]) {
        service.on('change', { body: { statement } });
        expect(await answerOf(change(3))).toEqual([503, 'BILLING_UNAVAILABLE']);
        expect(await row()).toMatchObject({ revision: 5, seats: 5, pending_seats: 3 });
        await prisma.organizationEntitlement.update({ where: { tenant_id: org }, data: { pending_seats: null, pending_seats_at: null } });
      }
    });
  });

  describe('D-44: back to Free', () => {
    const ended = { revision: 2, live: false, readOnlyAt: '2026-01-08T00:00:00.000Z', graceStartedAt: '2026-01-01T00:00:00.000Z', reason: 'cancelled' };

    it('AC-12: one person without a live subscription leaves read-only', async () => {
      await apply(ended);
      expect(await billing.read(caller)).toMatchObject({ state: 'read_only', reason: 'cancelled' });
      service.on('release', { body: { statement: service.statement(org, { revision: 3, plan: 'none' }) } });
      expect(await billing.moveToFree(caller)).toMatchObject({ state: 'none', readOnlyAt: null });
      expect(service.received[0].body).toEqual({ people: 1 });
      expect([await planOf(), (await row())?.pending_seats]).toEqual(['Free', null]);
    });

    it('is refused with two people, with a live subscription, and without one', async () => {
      expect(await answerOf(billing.moveToFree(caller))).toEqual([409, 'BILLING_FREE_NOT_ALLOWED']);
      await apply({ revision: 1 });
      expect(await answerOf(billing.moveToFree(caller))).toEqual([409, 'BILLING_FREE_NOT_ALLOWED']);
      await addPeople(1);
      await apply(ended);
      expect(await answerOf(billing.moveToFree(caller))).toEqual([409, 'BILLING_FREE_NOT_ALLOWED']);
      expect(service.received).toEqual([]);
    });

    it('allows nobody new while the service has not answered', async () => {
      await apply(ended);
      const guest = await invite();
      expect(await answerOf(billing.moveToFree(caller))).toEqual([503, 'BILLING_UNAVAILABLE']);
      expect(await answerOf(guest())).toEqual([403, 'PLAN_LIMIT_REACHED']);
    });
  });

  it('AC-09: while the service is down the plan, the seats and the state stay', async () => {
    await apply({ seats: 4 });
    expect(await answerOf(billing.refresh(caller))).toEqual([503, 'BILLING_UNAVAILABLE']);
    expect(await answerOf(billing.checkout(caller, { interval: 'year', seats: 4 }))).toEqual([503, 'BILLING_UNAVAILABLE']);
    expect([(await billing.read(caller)).state, await planOf(), await limit()]).toEqual(['active', 'Paid', 4]);
  });

  it('AC-18, D-144: finds the organizations on a paid plan and the states that are too old', async () => {
    const mine = async () => (await entitlements.listPaid()).filter(({ id }) => id === org);
    expect(await mine()).toEqual([]);
    await apply({ readOnlyAt: '2026-02-01T00:00:00.000Z', checkedAt: '2026-01-29T00:00:00.000Z', reason: 'payment_failed' });
    expect(await mine()).toEqual([{ id: org, source: 'statement' }]);
    expect(await entitlements.listStale(new Date())).toContain(org);
    expect(await billing.read(caller)).toMatchObject({ state: 'grace' });
    await apply({ revision: 2, readOnlyAt: '2026-02-01T00:00:00.000Z', reason: 'payment_failed' });
    expect(await entitlements.listStale(new Date())).not.toContain(org);
    await prisma.organizationEntitlement.delete({ where: { tenant_id: org } });
    await prisma.tenant.update({ where: { id: org }, data: { plan_id: plans.operator } });
    expect(await mine()).toEqual([{ id: org, source: 'operator' }]);
    await prisma.tenant.update({ where: { id: org }, data: { status: 'cancelled' } });
    expect(await mine()).toEqual([]);
  });
});
