import { createHash, randomUUID } from 'node:crypto';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { TestingModule } from '@nestjs/testing';
import { JwtService } from '../../../access/jwt/jwt.service.js';
import { loadIdentityContext } from '../../../access/identity/identity-context.js';
import { ApiCatalogController } from '../../../modules/api-catalog/api-catalog.controller.js';
import { MemoriesController } from '../../../modules/memories/memories.controller.js';
import { ProjectsController } from '../../../modules/projects/projects.controller.js';
import { PlanLimitsService } from "../../../common/plan-limits/plan-limits.service.js";
import { PatService } from '../../../access/pat/pat.service.js';
import { AuthGuard } from '../../../access/permissions/guards/auth.guard.js';
import { SupabaseService } from '../../../access/supabase/supabase.service.js';
import { clearAllUserContext } from '../../../common/cache/user-context.cache.js';
import {
  PrismaService,
  ProjectsDbSeed,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from '../modules/projects/projects-db.harness.js';

// The access tokens of this file have no scopes, like the ones from before scopes existed.
Object.assign(process.env, { PAT_REQUIRE_SCOPES: 'false', PAT_LEGACY_FULL_ACCESS_UNTIL: '2999-01-01T00:00:00Z' });

/**
 * ALY-192 AC-08 (and BR-02, AC-10, AC-19) on real PostgreSQL (ciOnly: skipped locally without OAUTH_DATABASE_URL,
 * failed in CI without it; a skipped run is never evidence, it is owed to the CI run_integration dispatch).
 * The real loader query, the real PatService and the real AuthGuard: a user whose OLDEST membership is not
 * active resolves the active one on the PAT and the JWT paths, and inactive users and tenants are refused.
 */
describeDb('identity loader on PostgreSQL (ALY-192 AC-08, AC-10, AC-19)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let seed: ProjectsDbSeed;
  let otherTenantId: string;
  let patId: string;
  const patToken = `fnx_${randomUUID().replace(/-/g, '').slice(0, 12)}.${randomUUID().replace(/-/g, '')}`;

  const jwtStub = () =>
    ({
      verifySkillDistributionExecutionBearer: async () => null,
      verifyBearer: async () => ({ userId: seed.owner, tenantId: seed.tenantId, email: 'owner@example.invalid', name: 'owner', exp: Math.floor(Date.now() / 1000) + 900 }),
    }) as unknown as JwtService;
  const guard = () =>
    new AuthGuard(
      jwtStub(),
      new PatService(prisma, { assertWithinLimit: async () => undefined } as unknown as PlanLimitsService),
      prisma,
      { listMfaFactors: async () => ({ factors: [] }) } as unknown as SupabaseService,
      { getAllAndOverride: () => undefined } as unknown as Reflector,
    );
  const call = (authorization: string) => {
    const req: any = { headers: { authorization }, query: {}, method: 'GET', originalUrl: '/api/x' };
    const context = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => ({}),
      getClass: () => AuthGuard,
    } as unknown as ExecutionContext;
    return guard().canActivate(context).then(() => req.user);
  };
  /** One request on the handler of a real controller: a PAT without route scopes is only logged (PAT_SCOPE_MODE=log). */
  const send = (
    authorization: string,
    [controller, handler, method, originalUrl]: readonly [Function, string, string, string],
    named: { header?: string; query?: unknown; body?: unknown },
  ) => {
    const req: any = {
      headers: { authorization, ...(named.header !== undefined && { 'x-team-id': named.header }) },
      query: named.query === undefined ? {} : { teamId: named.query },
      body: named.body ?? {},
      method,
      originalUrl,
    };
    const context = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => controller.prototype[handler],
      getClass: () => controller,
    } as unknown as ExecutionContext;
    return guard().canActivate(context).then(() => req.user);
  };
  const ownerMembership = () => prisma.tenantUser.findFirstOrThrow({ where: { tenant_id: seed.tenantId, user_id: seed.owner } });

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    seed = await seedProjectsTenant(prisma);

    // An OLDER, invited membership in another tenant: database order would put it first.
    const plan = await prisma.plan.findFirstOrThrow({ where: { name: 'projects-db-test-plan' } });
    otherTenantId = randomUUID();
    await prisma.tenant.create({
      data: { id: otherTenantId, user_id: seed.owner, name: `Identity ${otherTenantId.slice(0, 8)}`, type: 'enterprise', plan_id: plan.id },
    });
    await prisma.tenantUser.create({
      data: {
        tenant_id: otherTenantId,
        user_id: seed.owner,
        email: `identity-${otherTenantId.slice(0, 8)}@example.invalid`,
        name: 'owner',
        status: 'invited',
        created_at: new Date('2000-01-01T00:00:00Z'),
      },
    });
    const pat = await prisma.authPat.create({
      data: {
        user_id: seed.owner,
        tenant_id: seed.tenantId,
        name: `identity-${otherTenantId.slice(0, 8)}`,
        prefix: otherTenantId.replace(/-/g, '').slice(0, 12),
        hash: createHash('sha256').update(patToken).digest('hex'),
      },
    });
    patId = pat.id;
  });

  beforeEach(() => clearAllUserContext());

  afterAll(async () => {
    if (prisma) {
      await prisma.authPat.deleteMany({ where: { id: patId } });
      await prisma.tenantUser.deleteMany({ where: { tenant_id: otherTenantId } });
      await prisma.tenant.deleteMany({ where: { id: otherTenantId } });
      await prisma.user.updateMany({ where: { id: seed?.owner }, data: { status: 'active' } });
      await cleanupProjectsTenant(prisma, seed);
    }
    await moduleRef?.close();
  });

  it('AC-08: the loader serves the active membership and refuses the older invited one', async () => {
    const identity = await loadIdentityContext(prisma, seed.owner, { tenantId: seed.tenantId, sessionStart: undefined });
    expect(identity.tenantId).toBe(seed.tenantId);
    expect(identity.teamIds).toEqual([seed.teamA]);
    expect(identity.allowedTenants.map((tenant) => tenant.tenantId)).toEqual([seed.tenantId]);
    await expect(loadIdentityContext(prisma, seed.owner, { tenantId: otherTenantId, sessionStart: undefined })).rejects.toMatchObject({ status: 401 });
  });

  it('AC-08: a PAT and a following JWT resolve the same active tenant', async () => {
    const patUser = await call(`Bearer ${patToken}`);
    const jwtUser = await call('Bearer header.payload.signature');
    expect(patUser).toMatchObject({ userId: seed.owner, tenantId: seed.tenantId, isPat: true });
    expect(jwtUser).toMatchObject({ userId: seed.owner, tenantId: seed.tenantId });
  });

  it('AC-10: a suspended user is refused with 401 USER_INACTIVE on the PAT and JWT paths', async () => {
    await prisma.user.update({ where: { id: seed.owner }, data: { status: 'suspended' } });
    try {
      await expect(call(`Bearer ${patToken}`)).rejects.toMatchObject({ status: 401, response: { code: 'USER_INACTIVE' } });
      await expect(call('Bearer header.payload.signature')).rejects.toMatchObject({ status: 401, response: { code: 'USER_INACTIVE' } });
    } finally {
      await prisma.user.update({ where: { id: seed.owner }, data: { status: 'active' } });
    }
  });

  it('AC-19: a suspended tenant is refused with 401 TENANT_INACTIVE; trial is served', async () => {
    await prisma.tenant.update({ where: { id: seed.tenantId }, data: { status: 'suspended' } });
    try {
      await expect(call(`Bearer ${patToken}`)).rejects.toMatchObject({ status: 401, response: { code: 'TENANT_INACTIVE' } });
      await prisma.tenant.update({ where: { id: seed.tenantId }, data: { status: 'trial' } });
      await expect(call(`Bearer ${patToken}`)).resolves.toMatchObject({ tenantId: seed.tenantId });
    } finally {
      await prisma.tenant.update({ where: { id: seed.tenantId }, data: { status: 'active' } });
    }
  });

  it('AC-11: a JWT cache hit re-reads the membership and refuses once it is suspended', async () => {
    await expect(call('Bearer header.payload.signature')).resolves.toMatchObject({ tenantId: seed.tenantId });
    const row = await ownerMembership();
    await prisma.tenantUser.update({ where: { id: row.id }, data: { status: 'suspended' } });
    try {
      await expect(call('Bearer header.payload.signature')).rejects.toMatchObject({ status: 401 });
    } finally {
      await prisma.tenantUser.update({ where: { id: row.id }, data: { status: 'active' } });
    }
  });

  describe('a deleted team is nobody\'s team (ALY-361 AC-01, AC-12)', () => {
    const JWT = 'Bearer header.payload.signature';
    const SAVE = [MemoriesController, 'save', 'POST', '/api/memories/save'] as const;
    const IMPORT = [ApiCatalogController, 'importUrl', 'POST', '/api/api-catalog/import/url'] as const;
    const PROJECT = [ProjectsController, 'create', 'POST', '/api/projects'] as const;
    const SEARCH = [MemoriesController, 'search', 'POST', '/api/memories/search'] as const;
    const deleteTeamB = () => prisma.team.update({ where: { id: seed.teamB }, data: { deleted_at: new Date() } });
    const teamDeleted = { status: 403, response: { code: 'TEAM_DELETED' } };
    const saved = { mode: process.env.TEAM_HEADER_MODE, pat: process.env.PAT_SCOPE_MODE };

    beforeEach(async () => {
      process.env.TEAM_HEADER_MODE = 'warn';
      process.env.PAT_SCOPE_MODE = 'log';
      await prisma.teamMember.create({ data: { user_id: seed.owner, team_id: seed.teamB } });
    });

    afterEach(async () => {
      for (const [name, value] of [['TEAM_HEADER_MODE', saved.mode], ['PAT_SCOPE_MODE', saved.pat]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await prisma.teamMember.deleteMany({ where: { user_id: seed.owner, team_id: seed.teamB } });
      await prisma.team.update({ where: { id: seed.teamB }, data: { deleted_at: null } });
    });

    it('AC-01: the next request has only the open team: access token, cached session and new session', async () => {
      const both = [seed.teamA, seed.teamB].sort();
      expect([...(await call(`Bearer ${patToken}`)).teamIds].sort()).toEqual(both);
      expect([...(await call(JWT)).teamIds].sort()).toEqual(both);

      await deleteTeamB();
      const only = { teamId: seed.teamA, teamIds: [seed.teamA] };
      await expect(call(`Bearer ${patToken}`)).resolves.toMatchObject(only);
      await expect(call(JWT)).resolves.toMatchObject(only);
      clearAllUserContext();
      await expect(call(JWT)).resolves.toMatchObject(only);
    });

    it('AC-12: a write that names the deleted team is refused, however it is written; a read works', async () => {
      await deleteTeamB();
      for (const credential of [JWT, `Bearer ${patToken}`]) {
        for (const route of [SAVE, IMPORT, PROJECT]) {
          for (const named of [
            { header: seed.teamB },
            { header: ` ${seed.teamB.toUpperCase()} ` },
            { header: `${seed.teamA}, ${seed.teamB}` },
            { query: seed.teamB },
            { query: [seed.teamA, seed.teamB] },
            { query: { 0: seed.teamB } },
          ]) {
            await expect(send(credential, route, named)).rejects.toMatchObject(teamDeleted);
          }
        }
        await expect(send(credential, SEARCH, { header: seed.teamB })).resolves.toMatchObject({ teamId: seed.teamA });
        await expect(send(credential, PROJECT, { header: seed.teamB, body: { team_id: seed.teamA } })).resolves.toMatchObject({ teamId: seed.teamA });
      }
    });

    it('a deleted team without a membership of the caller answers like an unknown id', async () => {
      await prisma.teamMember.deleteMany({ where: { user_id: seed.owner, team_id: seed.teamB } });
      await deleteTeamB();
      await expect(send(JWT, SAVE, { header: seed.teamB })).resolves.toMatchObject({ teamId: seed.teamA });
      await expect(send(JWT, SAVE, { header: randomUUID() })).resolves.toMatchObject({ teamId: seed.teamA });
    });

    it('a deleted team of another organization of the caller answers like an unknown id', async () => {
      await deleteTeamB();
      const elsewhere = await prisma.team.create({
        data: { tenant_id: otherTenantId, name: 'Elsewhere', prefix: 'ELSE', deleted_at: new Date(), members: { create: { user_id: seed.owner } } },
      });
      try {
        await expect(send(JWT, SAVE, { header: elsewhere.id })).resolves.toMatchObject({ teamId: seed.teamA });
      } finally {
        await prisma.teamMember.deleteMany({ where: { team_id: elsewhere.id } });
        await prisma.team.delete({ where: { id: elsewhere.id } });
      }
    });
  });
});
