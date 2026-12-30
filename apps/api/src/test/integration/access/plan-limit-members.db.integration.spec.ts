import { randomUUID } from 'node:crypto';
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
});
