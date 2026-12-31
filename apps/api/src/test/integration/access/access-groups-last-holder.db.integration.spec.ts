import { randomUUID } from 'node:crypto';
import { ClientModule, ModuleAction } from '@prisma/client';
import { AccessGroupsRepository } from '../../../access/permissions/access-groups/infrastructure/access-groups.repository.js';
import { LastPermissionHolderException } from '../../../access/permissions/access-groups/infrastructure/last-permission-holder.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import { describeDb } from '../modules/projects/projects-db.harness.js';

/**
 * ALY-300 AC-07, AC-08, AC-10, AC-12 on real PostgreSQL: the tenant lock, the holder queries and the rollback, which
 * the unit tests only see on a fake. Needs the disposable loopback *_oauth_test database (DATABASE_URL =
 * OAUTH_DATABASE_URL, `node scripts/oauth-v2/database.cjs prepare`); a skipped run is never evidence.
 * Run alone: bunx jest --runInBand --forceExit --testPathPatterns "access-groups-last-holder"
 */
// ciOnly
describeDb('last permission holder on PostgreSQL (ALY-300)', () => {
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
    alice: string;
    bob: string;
  }

  async function person(tenantId: string, groupId: string): Promise<string> {
    const id = randomUUID();
    const email = `holder-${id}@example.invalid`;
    await one.user.create({ data: { id, email, name: 'Holder', type: 'enterprise', status: 'active' } });
    const membership = await one.tenantUser.create({ data: { tenant_id: tenantId, user_id: id, email, name: 'Holder', status: 'active' } });
    await one.tenantUserAccessGroup.create({ data: { user_id: membership.id, group_id: groupId } });
    userIds.push(id);
    return id;
  }

  /** Alice and Bob are the only two people who manage access. */
  async function world(): Promise<World> {
    const tenantId = randomUUID();
    await one.tenant.create({ data: { id: tenantId, user_id: randomUUID(), name: 'Holders', type: 'enterprise', status: 'active', plan_id: planId } });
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
    const admin = await group('Admin', [ModuleAction.select, ModuleAction.update, ModuleAction.manage]);
    const basic = await group('Basic', [ModuleAction.select]);
    return { tenantId, admin, basic, alice: await person(tenantId, admin), bob: await person(tenantId, admin) };
  }

  const managers = (tenantId: string, status?: 'active') =>
    one.tenantUserAccessGroup.count({
      where: {
        // without a status: whoever may come back too, deactivated in the organization (ALY-305)
        user: status
          ? { tenant_id: tenantId, status: 'active', user: { status } }
          : { tenant_id: tenantId, status: { in: ['active', 'suspended'] }, user: { status: { not: 'deleted' } } },
        group: { tenant_id: tenantId, group_permissions: { some: { module: 'access_management', action: 'manage', is_granted: true } } },
      },
    });

  async function onlyOneSucceeds(changes: Array<Promise<unknown>>): Promise<void> {
    const results = await Promise.allSettled(changes);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toBeInstanceOf(LastPermissionHolderException);
  }

  beforeAll(async () => {
    await Promise.all([one.$connect(), two.$connect()]);
    planId = (await one.plan.create({ data: { name: `Holder plan ${randomUUID()}`, type: 'free' } })).id;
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

  it('AC-10: of two simultaneous moves that are only safe alone, exactly one succeeds', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const w = await world();
      await onlyOneSucceeds([
        new AccessGroupsRepository(one).addUserToGroup(w.basic, w.alice, w.tenantId, false),
        new AccessGroupsRepository(two).changeUserGroup(w.admin, w.bob, w.basic, w.tenantId, false),
      ]);
      expect(await managers(w.tenantId, 'active')).toBe(1);
    }
  }, 60_000);

  it('AC-10, AC-12: two managers deactivating each other at the same time leave one active', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const w = await world();
      await onlyOneSucceeds([
        new UsersRepository(one).updateStatusInTenant(w.tenantId, w.alice, 'inactive', true),
        new UsersRepository(two).updateStatusInTenant(w.tenantId, w.bob, 'suspended', true),
      ]);
      expect(await managers(w.tenantId, 'active')).toBe(1);
    }
  }, 60_000);

  it('AC-10: a removal and a move at the same time leave one manager', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const w = await world();
      await onlyOneSucceeds([
        new UsersRepository(one).deleteInTenant(w.tenantId, w.alice, true),
        new AccessGroupsRepository(two).addUserToGroup(w.basic, w.bob, w.tenantId, false),
      ]);
      expect(await managers(w.tenantId, 'active')).toBe(1);
    }
  }, 60_000);

  it('AC-08, D-10: with one manager deactivated, neither can be removed, and the refusal rolls everything back', async () => {
    const w = await world();
    const users = new UsersRepository(one);
    const removal = async (id: string) => {
      const stored = () =>
        Promise.all([
          one.user.findUniqueOrThrow({ where: { id } }),
          one.tenantUser.findMany({ where: { user_id: id }, include: { access_groups: true } }),
        ]);
      const before = await stored();
      await expect(users.deleteInTenant(w.tenantId, id, true)).rejects.toBeInstanceOf(LastPermissionHolderException);
      expect(await stored()).toEqual(before);
    };
    await users.updateStatusInTenant(w.tenantId, w.bob, 'inactive', true);
    await removal(w.alice);

    // Now the only holder of manage is the deactivated one; an active person can still bring them back (AC-12).
    const helper = await one.accessGroup.create({
      data: {
        tenant_id: w.tenantId,
        name: 'Helper',
        group_permissions: { create: [{ module: 'access_management', action: 'update', is_granted: true }] },
      },
    });
    await person(w.tenantId, helper.id);
    await users.updateStatusInTenant(w.tenantId, w.alice, 'suspended', true);
    expect(await managers(w.tenantId, 'active')).toBe(0);
    await users.deleteInTenant(w.tenantId, w.alice, true);
    await removal(w.bob);
    expect(await managers(w.tenantId)).toBe(1);
  }, 60_000);

  it('ALY-305 AC-12, D-08: a holder deactivated by the membership still counts, one of an invited or deleted account does not', async () => {
    const w = await world();
    const users = new UsersRepository(one);
    const account = (id: string, status: 'active' | 'invited' | 'deleted') => one.user.update({ where: { id }, data: { status } });
    await one.tenantUser.updateMany({ where: { tenant_id: w.tenantId }, data: { status: 'suspended' } });

    for (const status of ['invited', 'deleted'] as const) {
      await account(w.bob, status);
      await expect(users.deleteInTenant(w.tenantId, w.alice, true)).rejects.toBeInstanceOf(LastPermissionHolderException);
    }

    await account(w.bob, 'active');
    await expect(users.deleteInTenant(w.tenantId, w.alice, true)).resolves.toMatchObject({ mode: 'full' });
  }, 60_000);

  it('AC-07: a refused permission change also undoes the rename in the same transaction', async () => {
    const w = await world();
    const groups = new AccessGroupsRepository(one);
    const stored = () => one.accessGroup.findUniqueOrThrow({ where: { id: w.admin }, include: { group_permissions: { orderBy: { id: 'asc' } } } });
    const before = await stored();

    const error = await groups
      .keepingPermissionHolders(w.tenantId, async (tx) => {
        await groups.update(w.admin, { name: 'Renamed' }, w.tenantId, tx);
        await groups.syncPermissions(w.admin, ['access_management:select'], w.tenantId, tx);
      })
      .then(() => undefined, (e) => e);

    expect(error).toBeInstanceOf(LastPermissionHolderException);
    expect(error.permissions).toEqual(['access_management:manage', 'access_management:update']);
    expect(await stored()).toEqual(before);
  }, 60_000);
});
