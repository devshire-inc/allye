import { randomUUID } from 'node:crypto';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TestingModule } from '@nestjs/testing';
import { ClientModule, ModuleAction } from '@prisma/client';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import {
  PrismaService,
  ProjectsDbSeed,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from './projects-db.harness.js';

/**
 * ALY-180 AC-05 and AC-12 on real PostgreSQL against the REAL PermissionsGuard (ciOnly: skipped locally without
 * OAUTH_DATABASE_URL, failed in CI without it; a skipped run is never evidence, it is owed to the CI
 * run_integration dispatch). Step 1 has no cross-request state, so every revocation must deny the very next
 * request, and the guard, hasPermission, grantedActions and getConsolidatedPermissions agree for a user with
 * several active TenantUser rows in one tenant.
 *
 * Scope note (AC-05 b): `teamIds` come from the AuthGuard user-context cache, which this spec does not change
 * (D-06); team membership removal invalidates it in TeamMembersService (unit-tested there). The permission
 * set itself, which this spec changes, never reads teamIds.
 */
describeDb('PermissionsGuard on PostgreSQL: revocation and permission parity (ALY-180 AC-05, AC-12)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let permissions: PermissionsService;
  let seed: ProjectsDbSeed;

  const guard = () =>
    new PermissionsGuard(
      { get: (key: string) => (key === 'permissions' ? [{ module: 'projects', action: 'select' }] : undefined) } as unknown as Reflector,
      prisma,
    );

  /** A fresh request object per call: the memo is per request, never across requests. */
  const request = (userId: string, tenantId: string) => ({ user: { userId, tenantId } });
  const run = (req: object) =>
    guard().canActivate({ switchToHttp: () => ({ getRequest: () => req }), getHandler: () => jest.fn() } as unknown as ExecutionContext);
  const allowed = (userId: string, tenantId: string) => run(request(userId, tenantId)).then(() => true, (e) => (e instanceof ForbiddenException ? false : Promise.reject(e)));

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    permissions = moduleRef.get(PermissionsService);
    seed = await seedProjectsTenant(prisma);
  });

  afterAll(async () => {
    await cleanupProjectsTenant(prisma, seed);
    await moduleRef?.close();
  });

  const tenantUserOf = (userId: string) => prisma.tenantUser.findFirstOrThrow({ where: { tenant_id: seed.tenantId, user_id: userId } });
  const memberGroup = () => prisma.accessGroup.findFirstOrThrow({ where: { tenant_id: seed.tenantId, name: 'Member' } });

  it('denies the very next request after a group is removed from the user, and allows it again when restored', async () => {
    const row = await tenantUserOf(seed.reviewer);
    const group = await memberGroup();
    expect(await allowed(seed.reviewer, seed.tenantId)).toBe(true);

    await prisma.tenantUserAccessGroup.deleteMany({ where: { user_id: row.id, group_id: group.id } });
    expect(await allowed(seed.reviewer, seed.tenantId)).toBe(false);

    await prisma.tenantUserAccessGroup.create({ data: { user_id: row.id, group_id: group.id } });
    expect(await allowed(seed.reviewer, seed.tenantId)).toBe(true);
  });

  it('denies the very next request after the permission is removed or flagged is_granted=false', async () => {
    const group = await memberGroup();
    const select = { group_id: group.id, module: ClientModule.projects, action: ModuleAction.select };
    expect(await allowed(seed.owner, seed.tenantId)).toBe(true);

    await prisma.accessGroupPermission.updateMany({ where: select, data: { is_granted: false } });
    expect(await allowed(seed.owner, seed.tenantId)).toBe(false);

    await prisma.accessGroupPermission.updateMany({ where: select, data: { is_granted: true } });
    expect(await allowed(seed.owner, seed.tenantId)).toBe(true);

    await prisma.accessGroupPermission.deleteMany({ where: select });
    expect(await allowed(seed.owner, seed.tenantId)).toBe(false);
    await prisma.accessGroupPermission.create({ data: { ...select, is_granted: true } });
    expect(await allowed(seed.owner, seed.tenantId)).toBe(true);
  });

  it('denies the very next request when the tenant_user is suspended, inactive or deleted', async () => {
    const row = await tenantUserOf(seed.otherTeamUser);
    expect(await allowed(seed.otherTeamUser, seed.tenantId)).toBe(true);

    for (const status of ['suspended', 'inactive'] as const) {
      await prisma.tenantUser.update({ where: { id: row.id }, data: { status } });
      expect(await allowed(seed.otherTeamUser, seed.tenantId)).toBe(false);
      await prisma.tenantUser.update({ where: { id: row.id }, data: { status: 'active' } });
      expect(await allowed(seed.otherTeamUser, seed.tenantId)).toBe(true);
    }

    const groups = await prisma.tenantUserAccessGroup.findMany({ where: { user_id: row.id } });
    await prisma.tenantUserAccessGroup.deleteMany({ where: { user_id: row.id } });
    await prisma.tenantUser.delete({ where: { id: row.id } });
    expect(await allowed(seed.otherTeamUser, seed.tenantId)).toBe(false);

    await prisma.tenantUser.create({ data: { id: row.id, tenant_id: seed.tenantId, user_id: seed.otherTeamUser, email: row.email, name: row.name } });
    for (const g of groups) await prisma.tenantUserAccessGroup.create({ data: { user_id: row.id, group_id: g.group_id } });
  });

  it('denies a tenant where the user has no active row (tenant isolation)', async () => {
    expect(await allowed(seed.owner, seed.tenantId)).toBe(true);
    expect(await allowed(seed.owner, randomUUID())).toBe(false);
  });

  it('a second pass on the SAME request object reuses the memo, a new request reads the database again', async () => {
    const req = request(seed.owner, seed.tenantId);
    await run(req);
    const group = await memberGroup();
    await prisma.accessGroupPermission.updateMany({
      where: { group_id: group.id, module: ClientModule.projects, action: ModuleAction.select },
      data: { is_granted: false },
    });
    try {
      await expect(run(req)).resolves.toBe(true); // same request: memoised
      await expect(run(request(seed.owner, seed.tenantId))).rejects.toBeInstanceOf(ForbiddenException); // next request: denied
    } finally {
      await prisma.accessGroupPermission.updateMany({
        where: { group_id: group.id, module: ClientModule.projects, action: ModuleAction.select },
        data: { is_granted: true },
      });
    }
  });

  describe('a user with two ACTIVE TenantUser rows in one tenant: one with the group, one without (AC-12, BR-06)', () => {
    const secondRowEmail = `second-${randomUUID().slice(0, 8)}@example.invalid`;
    let secondRowId: string;

    beforeAll(async () => {
      const second = await prisma.tenantUser.create({
        data: { tenant_id: seed.tenantId, user_id: seed.manager, email: secondRowEmail, name: 'second row' },
      });
      secondRowId = second.id;
    });

    const sameEverywhere = async (expected: { select: boolean; manage: boolean }) => {
      const guardSelect = await allowed(seed.manager, seed.tenantId);
      const hasSelect = await permissions.hasPermission(seed.manager, seed.tenantId, ClientModule.projects, ModuleAction.select);
      const hasManage = await permissions.hasPermission(seed.manager, seed.tenantId, ClientModule.projects, ModuleAction.manage);
      const granted = await permissions.grantedActions(seed.manager, seed.tenantId, ClientModule.projects, [ModuleAction.select, ModuleAction.manage]);
      const consolidated = (await permissions.getPermissionsAsStrings(seed.manager, seed.tenantId)).filter((p) => p.startsWith('projects:'));
      expect([guardSelect, hasSelect, granted.has(ModuleAction.select), consolidated.includes('projects:select')]).toEqual(Array(4).fill(expected.select));
      expect([hasManage, granted.has(ModuleAction.manage), consolidated.includes('projects:manage')]).toEqual(Array(3).fill(expected.manage));
    };

    it('agrees in the guard, hasPermission, grantedActions and the consolidated set', async () => {
      await sameEverywhere({ select: true, manage: true });
    });

    it('agrees when the row holding the group is suspended and the group-less row stays active', async () => {
      const withGroup = await prisma.tenantUser.findFirstOrThrow({
        where: { tenant_id: seed.tenantId, user_id: seed.manager, id: { not: secondRowId } },
      });
      await prisma.tenantUser.update({ where: { id: withGroup.id }, data: { status: 'suspended' } });
      try {
        await sameEverywhere({ select: false, manage: false });
      } finally {
        await prisma.tenantUser.update({ where: { id: withGroup.id }, data: { status: 'active' } });
      }
    });

    it('agrees when the group moves to the second row', async () => {
      const withGroup = await prisma.tenantUser.findFirstOrThrow({
        where: { tenant_id: seed.tenantId, user_id: seed.manager, id: { not: secondRowId } },
        include: { access_groups: true },
      });
      await prisma.tenantUserAccessGroup.updateMany({ where: { user_id: withGroup.id }, data: { user_id: secondRowId } });
      try {
        await sameEverywhere({ select: true, manage: true });
      } finally {
        await prisma.tenantUserAccessGroup.updateMany({ where: { user_id: secondRowId }, data: { user_id: withGroup.id } });
      }
    });
  });
});
