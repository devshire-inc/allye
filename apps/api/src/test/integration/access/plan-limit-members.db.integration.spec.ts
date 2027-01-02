import { randomUUID } from 'node:crypto';
import { statementSigner } from '../../support/statement-signer.js';
import type { MailService } from '../../../common/mail/mail.service.js';
import { PlanUsageRepository } from '../../../common/plan-limits/plan-usage.repository.js';
import { EntitlementRepository } from '../../../modules/billing/entitlement.repository.js';
import { EntitlementService } from '../../../modules/billing/entitlement.service.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { PlanLimitsService } from '../../../common/plan-limits/plan-limits.service.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import { UsersService } from '../../../modules/users/users.service.js';
import { cleanupHookSeeds, createHookSeedTracker, describeDb, seedUserTenantMembership } from './hook-credentials-db.harness.js';

/**
 * ALY-342 AC-17, AC-18 for people, on real PostgreSQL with the real service and repository; only the sign-in provider, the
 * link store and the mail are stood in. Needs the disposable loopback *_oauth_test database; a skipped run is never evidence.
 */
// ciOnly
describeDb('the people limit on every way to join (ALY-342)', () => {
  const prisma = new PrismaService();
  const tracker = createHookSeedTracker();
  let planId: string;
  let org: string;
  let accounts: Set<string>;
  let links: Set<string>;
  let users: UsersService;

  /** A sign-in provider that keeps its accounts, and both creations wait here for each other: past the early check. */
  const world = (parties: number) => {
    accounts = new Set();
    links = new Set();
    let open!: () => void;
    const both = new Promise<void>((resolve) => (open = resolve));
    const create = async (_email: string, _a: unknown, id?: unknown) => {
      const account = typeof id === 'string' ? id : randomUUID();
      accounts.add(account);
      tracker.userIds.add(account);
      if (accounts.size >= parties) open();
      await both;
      return { id: account };
    };
    const provider = {
      createPendingUser: create,
      deleteUser: async (id: string) => void accounts.delete(id),
      findUserIdByEmail: async () => null,
      findAuthUser: async () => null,
    };
    const linkService = {
      checkMailCap: async () => true,
      // the token names the person, so ending one link leaves the link of the other request
      issue: async (_kind: string, id: string) => (links.add(id), { linkToken: id }),
      endInvite: async (linkToken: string) => void links.delete(linkToken),
      endOlderInvites: async () => undefined,
    };
    users = new UsersService(
      new UsersRepository(prisma), {} as never, {} as never, provider as never, {} as never, linkService as never, {} as never,
      { send: async () => ({ ok: true }) } as never,
      { get: () => undefined } as never,
      new PlanLimitsService(prisma),
    );
  };
  const join = (extra: object = {}) =>
    users.createUserInTenant(org, { name: 'New', email: `${randomUUID()}@example.invalid`, ...extra } as never);
  const members = () => prisma.tenantUser.findMany({ where: { tenant_id: org, status: { in: ['active', 'invited'] } }, select: { user_id: true } });
  const limitPeople = (limit_value: number) =>
    prisma.planFeature.update({ where: { plan_id_feature_name: { plan_id: planId, feature_name: 'max_members' } }, data: { limit_value } });

  beforeAll(() => prisma.$connect());
  beforeEach(async () => {
    for (const level of ['logInfo', 'logWarn', 'logError'] as const) jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
    org = (await seedUserTenantMembership(prisma, tracker)).tenantId;
    planId = (await prisma.plan.create({ data: { name: `people ${org}`, type: 'free', plan_features: { create: { feature_name: 'max_members', limit_value: 2 } } } })).id;
    await prisma.tenant.update({ where: { id: org }, data: { plan_id: planId } });
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    const plans = (await prisma.tenant.findMany({ where: { id: { in: [...tracker.tenantIds] } }, select: { plan_id: true } })).map((t) => t.plan_id);
    await cleanupHookSeeds(prisma, tracker);
    await prisma.planFeature.deleteMany({ where: { plan: { id: { in: plans }, name: { startsWith: 'people ' } } } });
    await prisma.plan.deleteMany({ where: { id: { in: plans }, name: { startsWith: 'people ' } } });
    await prisma.$disconnect();
  });

  it('AC-17, AC-18: of two invites for the last place one works, and nothing of the other remains', async () => {
    world(2);

    const answers = await Promise.allSettled([join(), join()]);

    const refused = answers.filter((a): a is PromiseRejectedResult => a.status === 'rejected');
    expect(refused.map((a) => a.reason.getResponse())).toMatchObject([{ code: 'PLAN_LIMIT_REACHED', details: { feature: 'max_members', limit: 2, current: 2 } }]);
    const [winner] = answers.filter((a): a is PromiseFulfilledResult<any> => a.status === 'fulfilled').map((a) => a.value.id);
    expect([...accounts]).toEqual([winner]);
    expect([...links]).toEqual([winner]);
    expect((await members()).map((m) => m.user_id)).toContain(winner);
    expect(await members()).toHaveLength(2);
  });

  it('AC-17: a new person, one attached again and one brought back share the same last place', async () => {
    world(1);
    const attached = await seedUserTenantMembership(prisma, tracker);
    await prisma.tenantUser.create({ data: { tenant_id: org, user_id: attached.userId, email: attached.email, name: 'A', status: 'inactive' } });
    const back = await seedUserTenantMembership(prisma, tracker, { userStatus: 'deleted', membershipStatus: 'inactive' });
    await prisma.tenantUser.create({ data: { tenant_id: org, user_id: back.userId, email: back.email, name: 'B', status: 'inactive' } });

    const answers = await Promise.allSettled([join(), join({ email: attached.email }), join({ email: back.email })]);

    const codes = answers.flatMap((a) => (a.status === 'rejected' ? [a.reason.getResponse().code] : []));
    expect(codes).toEqual(['PLAN_LIMIT_REACHED', 'PLAN_LIMIT_REACHED']);
    expect(await members()).toHaveLength(2);

    await limitPeople(4);
    for (const email of [attached.email, back.email]) await join({ email }).catch(() => undefined);
    expect((await members()).map((m) => m.user_id)).toEqual(expect.arrayContaining([attached.userId, back.userId]));
  });

  /** ALY-380 BR-02, BR-03, AC-05, AC-06: the organization pays for seats; the plan it is on has no people limit. */
  describe('with paid seats', () => {
    const { settings, statement } = statementSigner();
    const usage = new PlanUsageRepository();
    const entitlements = new EntitlementService(new EntitlementRepository(prisma), usage, settings, { send: async () => ({ ok: true }) } as unknown as MailService);
    let revision = 0;
    const addedPlans: string[] = [];
    const buy = (seats: number) => entitlements.apply(statement(org, { seats, revision: (revision += 1) }));
    const askFor = (pending_seats: number | null) =>
      prisma.organizationEntitlement.update({ where: { tenant_id: org }, data: { pending_seats, pending_seats_at: pending_seats === null ? null : new Date() } });
    const code = (join$: Promise<unknown>) => join$.then(() => 'joined', (error) => [error.getResponse().code, error.getResponse().details]);
    const people = async () => (await members()).length;

    beforeAll(async () => {
      for (const [name, type, limit_value] of [['Free', 'free', 1], ['Paid', 'paid', null]] as const) {
        if (await prisma.plan.findUnique({ where: { name } })) continue;
        await prisma.plan.create({ data: { name, type, plan_features: { create: { feature_name: 'max_members', limit_value } } } });
        addedPlans.push(name);
      }
    });
    afterAll(async () => {
      // the organizations of this file are removed after this; they only leave the plan here
      await prisma.tenant.updateMany({ where: { id: { in: [...tracker.tenantIds] }, plan: { name: { in: addedPlans } } }, data: { plan_id: planId } });
      await prisma.planFeature.deleteMany({ where: { plan: { name: { in: addedPlans } } } });
      await prisma.plan.deleteMany({ where: { name: { in: addedPlans } } });
    });

    it('AC-05: refuses the fourth person of 3 seats, and takes that person after a fourth seat is paid', async () => {
      world(1);
      await buy(3);
      await join();
      await join();
      expect(await code(join())).toEqual(['PLAN_LIMIT_REACHED', { feature: 'max_members', limit: 3, current: 3 }]);
      await buy(4);
      expect(await code(join())).toBe('joined');
      expect(await people()).toBe(4);
    });

    it('two invites for the last seat: one works', async () => {
      world(2);
      await buy(2);
      const answers = await Promise.all([code(join()), code(join())]);
      expect(answers).toContain('joined');
      expect(await people()).toBe(2);
    });

    it('AC-06: a request for fewer seats counts at once, and a refused one gives the paid number back', async () => {
      world(1);
      await buy(5);
      await join();
      await askFor(2);
      expect(await code(join())).toEqual(['PLAN_LIMIT_REACHED', { feature: 'max_members', limit: 2, current: 2 }]);
      await askFor(null);
      expect(await code(join())).toBe('joined');
    });

    it('a statement with fewer seats and an invite at the same moment never end with more people than seats and no refusal', async () => {
      world(1);
      await buy(3);
      await join();
      const [, answer] = await Promise.all([buy(2), code(join())]);
      // the invite was first, or it is refused with the new number
      expect(answer === 'joined' ? await people() : answer).toEqual(answer === 'joined' ? 3 : ['PLAN_LIMIT_REACHED', { feature: 'max_members', limit: 2, current: 2 }]);
      expect(await code(join())).toMatchObject(['PLAN_LIMIT_REACHED', { limit: 2 }]);
    });

    it('the first payment and an invite at the same moment: the plan without a limit never counts alone', async () => {
      world(1);
      await limitPeople(1);
      let invite: Promise<unknown> = Promise.resolve();
      await prisma.$transaction(async (tx) => {
        await usage.lock(tx, org, 'max_members');
        await prisma.tenant.update({ where: { id: org }, data: { plan: { connect: { name: 'Paid' } } } });
        invite = code(prisma.$transaction((own) => new PlanLimitsService(prisma).assertRoom(own, { tenantId: org, feature: 'max_members' })));
        for (let i = 0; i < 100; i += 1) {
          const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
          if (n > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await tx.organizationEntitlement.create({ data: { tenant_id: org, plan: 'team', seats: 1, interval: 'month' } });
      });
      expect(await invite).toEqual(['PLAN_LIMIT_REACHED', { feature: 'max_members', limit: 1, current: 1 }]);
    });

    it('the usage answer shows the same number as the refusal', async () => {
      const line = async () => (await new PlanLimitsService(prisma).readUsage(org, randomUUID())).find((l) => l.feature === 'max_members');
      await buy(5);
      expect(await line()).toEqual({ feature: 'max_members', used: 1, limit: 5 });
      await askFor(3);
      expect(await line()).toEqual({ feature: 'max_members', used: 1, limit: 3 });
      await entitlements.apply(statement(org, { plan: 'none', revision: (revision += 1) }));
      expect(await line()).toEqual({ feature: 'max_members', used: 1, limit: 1 });
    });
  });
});
