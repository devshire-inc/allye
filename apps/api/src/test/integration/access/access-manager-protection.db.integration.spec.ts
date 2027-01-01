import { randomUUID } from 'node:crypto';
import { ClientModule, ModuleAction, UserStatus } from '@prisma/client';
import { AccessGroupsRepository } from '../../../access/permissions/access-groups/infrastructure/access-groups.repository.js';
import { AccessManagerProtectedException } from '../../../access/permissions/access-groups/infrastructure/access-manager-protection.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import { describeDb } from '../modules/projects/projects-db.harness.js';

/**
 * ALY-302 AC-01, AC-04, AC-06, AC-09, AC-10, AC-11 on real PostgreSQL: the relation filters, the two locks and the rollback,
 * which the unit tests only see on a fake. Needs the disposable loopback *_oauth_test database (DATABASE_URL =
 * OAUTH_DATABASE_URL, `node scripts/oauth-v2/database.cjs prepare`); a skipped run is never evidence.
 * Run alone: bunx jest --runInBand --forceExit --testPathPatterns "access-manager-protection.db"
 */
// ciOnly
describeDb('access manager protection on PostgreSQL (ALY-302)', () => {
  const ROUNDS = 10;
  // Two clients, so the two changes run on different connections like two replicas.
  const one = new PrismaService();
  const two = new PrismaService();
  const tenantIds: string[] = [];
  const userIds: string[] = [];
  let planId: string;

  interface World {
    tenantId: string;
    admin: string;
    basic: string;
    /** update and insert, no manage */
    helper: string;
  }

  async function person(
    tenantId: string,
    groupId: string,
    status: UserStatus = 'active',
    membershipStatus: 'active' | 'suspended' = 'active',
  ): Promise<string> {
    const id = randomUUID();
    const email = `manager-${id}@example.invalid`;
    await one.user.create({ data: { id, email, name: 'Person', type: 'enterprise', status } });
    const membership = await one.tenantUser.create({ data: { tenant_id: tenantId, user_id: id, email, name: 'Person', status: membershipStatus } });
    await one.tenantUserAccessGroup.create({ data: { user_id: membership.id, group_id: groupId } });
    userIds.push(id);
    return id;
  }

  async function world(): Promise<World> {
    const tenantId = randomUUID();
    await one.tenant.create({ data: { id: tenantId, user_id: randomUUID(), name: 'Managers', type: 'enterprise', status: 'active', plan_id: planId } });
    tenantIds.push(tenantId);
    const group = async (name: string, actions: ModuleAction[]) =>
      (
        await one.accessGroup.create({
          data: {
            tenant_id: tenantId,
            name,
            group_permissions: { create: actions.map((action) => ({ module: ClientModule.access_management, action, is_granted: true })) },
          },
        })
      ).id;
    const admin = await group('Admin', [ModuleAction.update, ModuleAction.manage]);
    const basic = await group('Basic', [ModuleAction.select]);
    const helper = await group('Helper', [ModuleAction.insert, ModuleAction.update]);
    await person(tenantId, helper);
    return { tenantId, admin, basic, helper };
  }

  const membershipOf = async (id: string) => (await one.tenantUser.findFirstOrThrow({ where: { user_id: id } })).status;
  const stored = (id: string) =>
    Promise.all([
      one.user.findUniqueOrThrow({ where: { id } }),
      one.tenantUser.findMany({ where: { user_id: id }, include: { access_groups: true } }),
    ]);
  /** A status change by a caller who does not manage access. */
  const change = (w: World, id: string, status: 'active' | 'inactive' | 'suspended', client = one) =>
    new UsersRepository(client).updateStatusInTenant(w.tenantId, id, status, false, () => undefined);

  async function refused(action: Promise<unknown>, id: string, before: unknown): Promise<void> {
    await expect(action).rejects.toBeInstanceOf(AccessManagerProtectedException);
    expect(await stored(id)).toEqual(before);
  }

  beforeAll(async () => {
    await Promise.all([one.$connect(), two.$connect()]);
    planId = (await one.plan.create({ data: { name: `Manager plan ${randomUUID()}`, type: 'free' } })).id;
  }, 60_000);

  afterAll(async () => {
    const inTenants = { tenant_id: { in: tenantIds } };
    await one.tenantUserAccessGroup.deleteMany({ where: { group: inTenants } });
    await one.accessGroupPermission.deleteMany({ where: { group: inTenants } });
    await one.accessGroup.deleteMany({ where: inTenants });
    await one.tenantUser.deleteMany({ where: inTenants });
    await one.user.deleteMany({ where: { id: { in: userIds } } });
    await one.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await one.plan.delete({ where: { id: planId } });
    await Promise.all([one.$disconnect(), two.$disconnect()]);
  }, 60_000);

  it('AC-01: without manage, a manager is not deactivated or suspended', async () => {
    const w = await world();
    const alice = await person(w.tenantId, w.admin);
    await person(w.tenantId, w.admin);
    const before = await stored(alice);

    await refused(change(w, alice, 'inactive'), alice, before);
    await refused(change(w, alice, 'suspended'), alice, before);
  }, 60_000);

  it('AC-04: without manage, a manager is not brought back while another manager is active', async () => {
    const w = await world();
    await person(w.tenantId, w.admin);
    // deactivated in the organization; an invite that was not accepted keeps the account `invited`
    for (const status of ['active', 'invited'] as const) {
      const alice = await person(w.tenantId, w.admin, status, 'suspended');
      await refused(change(w, alice, 'active'), alice, await stored(alice));
    }
  }, 60_000);

  it('AC-06: without manage, neither group route moves a manager', async () => {
    const w = await world();
    const alice = await person(w.tenantId, w.admin);
    await person(w.tenantId, w.admin);
    const groups = new AccessGroupsRepository(one);
    const before = await stored(alice);

    await refused(groups.addUserToGroup(w.basic, alice, w.tenantId, true), alice, before);
    await refused(groups.changeUserGroup(w.admin, alice, w.basic, w.tenantId, true), alice, before);
  }, 60_000);

  it('AC-11: without manage, a manager is not removed, neither fully nor from one organization', async () => {
    const w = await world();
    await person(w.tenantId, w.admin);
    const users = new UsersRepository(one);
    for (const status of ['active', 'inactive', 'suspended', 'invited'] as const) {
      const alice = await person(w.tenantId, w.admin, status);
      await refused(users.deleteInTenant(w.tenantId, alice, false), alice, await stored(alice));
    }

    // a second organization makes it a partial removal
    const other = await world();
    const bob = await person(w.tenantId, w.admin);
    const { email } = await one.user.findUniqueOrThrow({ where: { id: bob } });
    await one.tenantUser.create({ data: { tenant_id: other.tenantId, user_id: bob, email, name: 'Person', status: 'active' } });
    await refused(users.deleteInTenant(w.tenantId, bob, false), bob, await stored(bob));
    // the same call by a caller who manages access is the partial removal
    await expect(users.deleteInTenant(w.tenantId, bob, true)).resolves.toMatchObject({ mode: 'partial' });
  }, 60_000);

  it('AC-09: with no active manager, a deactivated one is brought back', async () => {
    const w = await world();
    await person(w.tenantId, w.admin, 'active', 'suspended');
    const alice = await person(w.tenantId, w.admin, 'active', 'suspended');

    await change(w, alice, 'active');

    expect(await membershipOf(alice)).toBe('active');
  }, 60_000);

  it('AC-10: of two simultaneous reactivations with no active manager, exactly one succeeds', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const w = await world();
      const alice = await person(w.tenantId, w.admin, 'active', 'suspended');
      const bob = await person(w.tenantId, w.admin, 'active', 'suspended');

      const results = await Promise.allSettled([change(w, alice, 'active', one), change(w, bob, 'active', two)]);

      const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(failures).toHaveLength(1);
      expect(failures[0].reason).toBeInstanceOf(AccessManagerProtectedException);
      expect([await membershipOf(alice), await membershipOf(bob)].sort()).toEqual(['active', 'suspended']);
    }
  }, 60_000);
});
