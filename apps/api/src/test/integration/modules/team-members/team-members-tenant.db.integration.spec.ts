import { randomUUID } from 'node:crypto';
import { CanActivate, ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { DatabaseModule } from '../../../../database/database.module.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { clearAllUserContext } from '../../../../common/cache/user-context.cache.js';
import { TeamMembersController } from '../../../../modules/team-members/team-members.controller.js';
import { TeamMembersService } from '../../../../modules/team-members/team-members.service.js';
import { TeamMembersRepository } from '../../../../modules/team-members/infrastructure/team-members.repository.js';
import { UsersRepository } from '../../../../modules/users/infrastructure/users.repository.js';
import { describeDb } from '../projects/projects-db.harness.js';

/**
 * Real-Postgres, two-tenant suite for ALY-152 (CI / HML only: skipped without OAUTH_DATABASE_URL, and a
 * skipped suite is not evidence). Real TeamMembersController/Service/Repository + PrismaService; AuthGuard
 * sets req.user from headers and PermissionsGuard allows everything (permissions are not under test).
 */
class HeaderAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    req.user = {
      userId: String(req.headers['x-test-user']),
      tenantId: String(req.headers['x-test-tenant']),
      teamIds: [],
    };
    return true;
  }
}

// Members of a team who have no tenant_users row in the organization that owns the team.
const AUDIT_ROWS_SQL = `
  SELECT tm.team_id, tm.user_id, tm.role, tm.created_at, t.tenant_id AS team_tenant_id
  FROM team_members tm
  JOIN teams t ON t.id = tm.team_id
  LEFT JOIN tenant_users tu ON tu.user_id = tm.user_id AND tu.tenant_id = t.tenant_id
  WHERE tu.id IS NULL
    AND t.tenant_id = ANY($1::text[])
  ORDER BY t.tenant_id, tm.team_id`;

describeDb('Team members tenant boundary on PostgreSQL (ALY-152)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let usersRepo: UsersRepository;

  const run = randomUUID().slice(0, 8);
  const id = {
    tenantA: randomUUID(),
    tenantB: randomUUID(),
    adminA: randomUUID(), // admin of tenant A, also an active user of tenant B
    memberA: randomUUID(),
    inactiveA: randomUUID(), // deactivated in tenant A
    invitedA: randomUUID(), // a working account with a pending invite to tenant A
    ownerB: randomUUID(),
    onlyB: randomUUID(), // belongs to tenant B only
    teamA: randomUUID(),
    teamADeleted: randomUUID(),
    teamB: randomUUID(),
  };
  const userIds = [id.adminA, id.memberA, id.inactiveA, id.invitedA, id.ownerB, id.onlyB];

  const as = (userId: string, tenantId: string) => ({ 'x-test-user': userId, 'x-test-tenant': tenantId });
  const adminA = () => as(id.adminA, id.tenantA);
  const rowCount = (teamId: string, userId: string) =>
    prisma.teamMember.count({ where: { team_id: teamId, user_id: userId } });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule],
      controllers: [TeamMembersController],
      providers: [TeamMembersService, TeamMembersRepository, UsersRepository],
    })
      .overrideGuard(AuthGuard)
      .useClass(HeaderAuthGuard)
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
    prisma = moduleRef.get(PrismaService);
    usersRepo = moduleRef.get(UsersRepository);

    for (const [userId, label] of [
      [id.adminA, 'adminA'],
      [id.memberA, 'memberA'],
      [id.inactiveA, 'inactiveA'],
      [id.invitedA, 'invitedA'],
      [id.ownerB, 'ownerB'],
      [id.onlyB, 'onlyB'],
    ] as const) {
      await prisma.user.create({ data: { id: userId, email: `tm-tenant-${label}-${run}@example.invalid`, name: label, type: 'enterprise' } });
    }
    const plan = await prisma.plan.upsert({
      where: { name: 'projects-db-test-plan' },
      update: {},
      create: { name: 'projects-db-test-plan', type: 'free' },
    });
    await prisma.tenant.create({ data: { id: id.tenantA, user_id: id.adminA, name: `TM A ${run}`, type: 'enterprise', plan_id: plan.id } });
    await prisma.tenant.create({ data: { id: id.tenantB, user_id: id.ownerB, name: `TM B ${run}`, type: 'enterprise', plan_id: plan.id } });
    await prisma.team.create({ data: { id: id.teamA, tenant_id: id.tenantA, name: 'Team A', prefix: `A${run.slice(0, 4)}` } });
    await prisma.team.create({ data: { id: id.teamADeleted, tenant_id: id.tenantA, name: 'Team A deleted', prefix: `D${run.slice(0, 4)}`, deleted_at: new Date() } });
    await prisma.team.create({ data: { id: id.teamB, tenant_id: id.tenantB, name: 'Team B', prefix: `B${run.slice(0, 4)}` } });
    const tenantUsers: Array<[string, string, string, 'active' | 'invited' | 'suspended']> = [
      [id.tenantA, id.adminA, 'adminA', 'active'],
      [id.tenantA, id.memberA, 'memberA', 'active'],
      [id.tenantA, id.inactiveA, 'inactiveA', 'suspended'],
      [id.tenantA, id.invitedA, 'invitedA', 'invited'],
      [id.tenantB, id.adminA, 'adminA', 'active'],
      [id.tenantB, id.ownerB, 'ownerB', 'active'],
      [id.tenantB, id.onlyB, 'onlyB', 'active'],
    ];
    for (const [tenant_id, user_id, label, status] of tenantUsers) {
      await prisma.tenantUser.create({
        data: { tenant_id, user_id, email: `tm-tenant-${label}-${run}@example.invalid`, name: label, status },
      });
    }
    await prisma.teamMember.create({ data: { user_id: id.adminA, team_id: id.teamA, role: 'owner' } });
    await prisma.teamMember.create({ data: { user_id: id.ownerB, team_id: id.teamB, role: 'owner' } });
  }, 60_000);

  afterEach(() => clearAllUserContext());

  afterAll(async () => {
    if (prisma) {
      await prisma.teamMember.deleteMany({ where: { team: { tenant_id: { in: [id.tenantA, id.tenantB] } } } });
      await prisma.tenantUser.deleteMany({ where: { tenant_id: { in: [id.tenantA, id.tenantB] } } });
      await prisma.team.deleteMany({ where: { tenant_id: { in: [id.tenantA, id.tenantB] } } });
      await prisma.tenant.deleteMany({ where: { id: { in: [id.tenantA, id.tenantB] } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await app?.close();
  });

  describe('GET', () => {
    it('AC-03: lists the members of a team of the caller tenant', async () => {
      const res = await request(app.getHttpServer()).get(`/teams/${id.teamA}/members`).set(adminA()).expect(200);
      expect(res.body.members.map((m: any) => m.user_id)).toContain(id.adminA);
    });

    it('AC-01/AC-02: a foreign, a deleted and an unknown team answer the same 404 with a byte-identical body', async () => {
      const bodies: string[] = [];
      for (const teamId of [id.teamB, id.teamADeleted, randomUUID()]) {
        const res = await request(app.getHttpServer()).get(`/teams/${teamId}/members`).set(adminA()).expect(404);
        expect(res.body.members).toBeUndefined();
        bodies.push(res.text.replace(/"(path|timestamp|requestId|correlationId)":"[^"]*"/g, ''));
      }
      expect(new Set(bodies).size).toBe(1);
      expect(bodies[0]).toContain('teams.not_found');
    });
  });

  describe('POST', () => {
    it('AC-04: a team of another tenant answers 404 and creates no row, even for the caller themself as owner', async () => {
      await request(app.getHttpServer())
        .post(`/teams/${id.teamB}/members`)
        .set(adminA())
        .send({ user_id: id.adminA, role: 'owner' })
        .expect(404);
      expect(await rowCount(id.teamB, id.adminA)).toBe(0);
    });

    it('AC-05: a user that is neither a member of the tenant nor invited answers 404 users.not_found_in_tenant and creates no row', async () => {
      for (const userId of [id.onlyB, id.inactiveA]) {
        const res = await request(app.getHttpServer())
          .post(`/teams/${id.teamA}/members`)
          .set(adminA())
          .send({ user_id: userId })
          .expect(404);
        expect(res.text).toContain('users.not_found_in_tenant');
        expect(await rowCount(id.teamA, userId)).toBe(0);
      }
    });

    it('ALY-332 AC-14: adds a person with a pending invite (201) and answers them as invited', async () => {
      const res = await request(app.getHttpServer()).post(`/teams/${id.teamA}/members`).set(adminA()).send({ user_id: id.invitedA }).expect(201);
      expect(res.body.user).toMatchObject({ id: id.invitedA, status: 'invited' });
      expect(await rowCount(id.teamA, id.invitedA)).toBe(1);
    });

    it('AC-08: adds a tenant member (201), answers 409 for an existing member', async () => {
      await request(app.getHttpServer()).post(`/teams/${id.teamA}/members`).set(adminA()).send({ user_id: id.memberA }).expect(201);
      expect(await rowCount(id.teamA, id.memberA)).toBe(1);
      await request(app.getHttpServer()).post(`/teams/${id.teamA}/members`).set(adminA()).send({ user_id: id.memberA }).expect(409);
    });
  });

  describe('PATCH', () => {
    it('AC-06: a team of another tenant answers 404 and changes nothing', async () => {
      await request(app.getHttpServer()).patch(`/teams/${id.teamB}/members/${id.ownerB}`).set(adminA()).send({ role: 'member' }).expect(404);
      expect((await prisma.teamMember.findFirstOrThrow({ where: { team_id: id.teamB, user_id: id.ownerB } })).role).toBe('owner');
    });

    it('AC-06: a target user outside the tenant answers 404 and changes nothing', async () => {
      await prisma.teamMember.create({ data: { user_id: id.onlyB, team_id: id.teamA, role: 'member' } });
      await request(app.getHttpServer()).patch(`/teams/${id.teamA}/members/${id.onlyB}`).set(adminA()).send({ role: 'owner' }).expect(404);
      expect((await prisma.teamMember.findFirstOrThrow({ where: { team_id: id.teamA, user_id: id.onlyB } })).role).toBe('member');
      await prisma.teamMember.deleteMany({ where: { team_id: id.teamA, user_id: id.onlyB } });
    });

    it('AC-08: updates the role of a tenant member', async () => {
      await request(app.getHttpServer()).patch(`/teams/${id.teamA}/members/${id.memberA}`).set(adminA()).send({ role: 'admin' }).expect(200);
      expect((await prisma.teamMember.findFirstOrThrow({ where: { team_id: id.teamA, user_id: id.memberA } })).role).toBe('admin');
    });
  });

  describe('DELETE', () => {
    it('AC-07: a team of another tenant answers 404 and removes nothing', async () => {
      await request(app.getHttpServer()).delete(`/teams/${id.teamB}/members/${id.ownerB}`).set(adminA()).expect(404);
      expect(await rowCount(id.teamB, id.ownerB)).toBe(1);
    });

    it('AC-07 / AC-12: removes a pre-existing cross-tenant row of a team of the caller tenant (cleanup), after the audit query reports it', async () => {
      await prisma.teamMember.create({ data: { user_id: id.onlyB, team_id: id.teamA, role: 'member' } });
      await prisma.teamMember.create({ data: { user_id: id.onlyB, team_id: id.teamB, role: 'member' } }); // valid row

      const { rows } = await runAudit();
      expect(rows).toEqual([expect.objectContaining({ team_id: id.teamA, user_id: id.onlyB, team_tenant_id: id.tenantA })]);

      await request(app.getHttpServer()).delete(`/teams/${id.teamA}/members/${id.onlyB}`).set(adminA()).expect(204);
      expect(await rowCount(id.teamA, id.onlyB)).toBe(0);
      expect((await runAudit()).rows).toEqual([]);
      await prisma.teamMember.deleteMany({ where: { team_id: id.teamB, user_id: id.onlyB } });
    });

    it('AC-08: removes a tenant member (204)', async () => {
      await request(app.getHttpServer()).delete(`/teams/${id.teamA}/members/${id.memberA}`).set(adminA()).expect(204);
      expect(await rowCount(id.teamA, id.memberA)).toBe(0);
    });
  });

  describe('users flows', () => {
    it('AC-09: createInTenant with a team of another tenant rejects with teams.not_found and creates nothing', async () => {
      const userId = randomUUID();
      const email = `tm-tenant-new-${run}@example.invalid`;
      await expect(
        usersRepo.createInTenant(id.tenantA, { id: userId, name: 'New', email, teamId: id.teamB } as any),
      ).rejects.toThrow('teams.not_found');
      expect(await prisma.user.count({ where: { id: userId } })).toBe(0);
      expect(await prisma.tenantUser.count({ where: { user_id: userId } })).toBe(0);
      expect(await rowCount(id.teamB, userId)).toBe(0);
    });

    it('AC-10: an invite with a team of another tenant rejects and leaves status, tenant link and memberships unchanged', async () => {
      const before = await prisma.tenantUser.findFirstOrThrow({ where: { tenant_id: id.tenantA, user_id: id.memberA } });
      const { status: beforeStatus, email } = await prisma.user.findUniqueOrThrow({ where: { id: id.memberA } });

      await expect(
        usersRepo.writePendingMembership(id.tenantA, { userId: id.memberA, account: 'live', email: email.toLowerCase(), name: 'Back', teamId: id.teamB }, () => undefined),
      ).rejects.toThrow('teams.not_found');

      expect((await prisma.user.findUniqueOrThrow({ where: { id: id.memberA } })).status).toBe(beforeStatus);
      const after = await prisma.tenantUser.findFirstOrThrow({ where: { tenant_id: id.tenantA, user_id: id.memberA } });
      expect(after.status).toBe(before.status);
      expect(after.name).toBe(before.name);
      expect(await rowCount(id.teamB, id.memberA)).toBe(0);
    });
  });

  function runAudit() {
    return prisma.$queryRawUnsafe<any[]>(AUDIT_ROWS_SQL, [id.tenantA, id.tenantB]).then((rows) => ({ rows }));
  }
});
