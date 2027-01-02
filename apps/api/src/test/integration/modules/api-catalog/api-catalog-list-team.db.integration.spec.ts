import { randomUUID } from 'node:crypto';
import { CanActivate, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ApiLifecycleStatus, ClientModule, ModuleAction } from '@prisma/client';
import request from 'supertest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { applyRequestDefaults } from '../../../../config/request-defaults.js';
import { DatabaseModule } from '../../../../database/database.module.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { TeamScopeGuard } from '../../../../access/permissions/guards/team-scope.guard.js';
import { PermissionsModule } from '../../../../access/permissions/permissions.module.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { ApiCatalogController } from '../../../../modules/api-catalog/api-catalog.controller.js';
import {
  API_CATALOG_SAFE_FETCH,
  ApiCatalogService,
} from '../../../../modules/api-catalog/api-catalog.service.js';
import { ApiCatalogRepository } from '../../../../modules/api-catalog/infrastructure/api-catalog.repository.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import { PrismaService, describeDb } from '../projects/projects-db.harness.js';

const { testDatabaseUrl } = require('../../../../../scripts/oauth-v2/fixtures.cjs');

/**
 * ALY-155.7 (AC-16, AC-17, AC-20; AC-18 and AC-19 at HTTP level): the optional `team_id` filter of
 * `GET /api-catalog` against a REAL PostgreSQL, through the real controller, service, repository,
 * PermissionsService and the REAL TeamScopeGuard (not overridden: a foreign `team_id` must pass it and
 * answer 200, never 403). Only auth (fake guard that injects the principal named in the `x-test-principal`
 * header) and the PermissionsGuard (as in the ALY-153 suite) are replaced.
 *
 * CI-ONLY: needs the disposable CI database (OAUTH_DATABASE_URL). Skipped locally (describeDb), fails in CI
 * without it. A skipped run is not evidence: the CI log must show this suite executed.
 */

// ---------------------------------------------------------------------------------------------------------
// Seed model
// ---------------------------------------------------------------------------------------------------------
type TeamLabel = 'A' | 'B';
type UserLabel = 'multi' | 'peer' | 'aOnly' | 'bOwner';
type SpecKey = 'pubA1' | 'pubA2' | 'pubA3' | 'draftAPeer' | 'draftAMine' | 'pubB' | 'draftBOther' | 'draftBMine';
type PrincipalName = 'multiA' | 'multiB' | 'aOnly';

/** [key, status, team, author]; `multi` is the multi-team caller, so its drafts are "the caller's own". */
const SPECS: Array<[SpecKey, ApiLifecycleStatus, TeamLabel, UserLabel]> = [
  ['pubA1', 'published', 'A', 'peer'],
  ['pubA2', 'published', 'A', 'multi'],
  ['pubA3', 'published', 'A', 'peer'],
  ['draftAPeer', 'draft', 'A', 'peer'], // a draft of team A created by ANOTHER member
  ['draftAMine', 'draft', 'A', 'multi'], // a draft of team A created by the caller
  ['pubB', 'published', 'B', 'bOwner'],
  ['draftBOther', 'draft', 'B', 'bOwner'], // a draft of team B created by another member
  ['draftBMine', 'draft', 'B', 'multi'], // a draft of team B created by the caller
];
const TEAM_OF = Object.fromEntries(SPECS.map(([key, , team]) => [key, team])) as Record<SpecKey, TeamLabel>;

/**
 * What each caller sees WITHOUT team_id (the unchanged list rule): every non-draft of the tenant, the drafts of
 * the ACTIVE team and the caller's own drafts. Hand-written from the rule, not computed by it.
 */
const VISIBLE: Record<PrincipalName, SpecKey[]> = {
  // member of A and B, active team A
  multiA: ['pubA1', 'pubA2', 'pubA3', 'pubB', 'draftAPeer', 'draftAMine', 'draftBMine'],
  // member of A and B, active team B
  multiB: ['pubA1', 'pubA2', 'pubA3', 'pubB', 'draftBOther', 'draftBMine', 'draftAMine'],
  // member of A only, active team A
  aOnly: ['pubA1', 'pubA2', 'pubA3', 'pubB', 'draftAPeer', 'draftAMine'],
};
const MEMBER_OF: Record<PrincipalName, TeamLabel[]> = { multiA: ['A', 'B'], multiB: ['A', 'B'], aOnly: ['A'] };

interface Principal {
  userId: string;
  teamId?: string;
  teamIds?: string[];
}

describeDb('API Catalog list team_id filter on PostgreSQL (ALY-155)', () => {
  jest.setTimeout(120_000);

  let app: NestExpressApplication;
  let moduleRef: TestingModule;
  let prisma: PrismaService;

  const principals: Record<string, Principal> = {};
  let tenantId = '';
  const teams = {} as Record<TeamLabel, string>;
  const userIds = {} as Record<UserLabel, string>;
  const specIds = {} as Record<SpecKey, string>;
  const specKeyById = new Map<string, SpecKey>();

  class FakeAuthGuard implements CanActivate {
    canActivate(context: ExecutionContext): boolean {
      const req = context.switchToHttp().getRequest();
      const principal = principals[String(req.headers['x-test-principal'] ?? '')];
      if (!principal) throw new UnauthorizedException();
      req.user = { tenantId, ...principal };
      return true;
    }
  }

  beforeAll(async () => {
    testDatabaseUrl(); // refuses anything that is not the disposable loopback *_oauth_test database

    moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, PermissionsModule],
      controllers: [ApiCatalogController],
      providers: [
        ApiCatalogService,
        ApiCatalogRepository,
        // The list route never embeds nor fetches; both are constructor dependencies of the service only.
        { provide: EmbeddingsService, useValue: { activeVersion: 'v1', generateEmbedding: jest.fn() } },
        { provide: API_CATALOG_SAFE_FETCH, useValue: jest.fn() },
      ],
    })
      .overrideGuard(AuthGuard)
      .useClass(FakeAuthGuard)
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      // TeamScopeGuard is deliberately NOT overridden: Reflector + PermissionsService (PermissionsModule) are real.
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>();
    applyRequestDefaults(app);
    await app.init();
    prisma = moduleRef.get(PrismaService);

    const run = randomUUID().slice(0, 8);
    tenantId = randomUUID();
    teams.A = randomUUID();
    teams.B = randomUUID();
    const labels: UserLabel[] = ['multi', 'peer', 'aOnly', 'bOwner'];
    for (const label of labels) userIds[label] = randomUUID();
    for (const label of labels) {
      await prisma.user.create({
        data: { id: userIds[label], email: `apiteam-${label}-${run}@example.invalid`, name: label, type: 'enterprise' },
      });
    }
    const plan = await prisma.plan.upsert({
      where: { name: 'projects-db-test-plan' },
      update: {},
      create: { name: 'projects-db-test-plan', type: 'free' },
    });
    await prisma.tenant.create({
      data: { id: tenantId, user_id: userIds.peer, name: `ApiTeam ${run}`, type: 'enterprise', plan_id: plan.id },
    });
    await prisma.team.create({ data: { id: teams.A, tenant_id: tenantId, name: 'Team A', prefix: `A${run.slice(0, 4)}` } });
    await prisma.team.create({ data: { id: teams.B, tenant_id: tenantId, name: 'Team B', prefix: `B${run.slice(0, 4)}` } });

    // Read/write on api_catalog, no manage: the draft rule applies to every caller of this suite.
    const member = await prisma.accessGroup.create({
      data: {
        tenant_id: tenantId,
        name: 'Member',
        group_permissions: {
          create: [ModuleAction.select, ModuleAction.insert, ModuleAction.update].map((action) => ({
            module: ClientModule.api_catalog,
            action,
          })),
        },
      },
    });

    const memberships: Array<[UserLabel, TeamLabel[]]> = [
      ['multi', ['A', 'B']],
      ['peer', ['A']],
      ['aOnly', ['A']],
      ['bOwner', ['B']],
    ];
    for (const [label, memberTeams] of memberships) {
      const tenantUser = await prisma.tenantUser.create({
        data: { tenant_id: tenantId, user_id: userIds[label], email: `apiteam-${label}-${run}@example.invalid`, name: label },
      });
      await prisma.tenantUserAccessGroup.create({ data: { user_id: tenantUser.id, group_id: member.id } });
      for (const team of memberTeams) await prisma.teamMember.create({ data: { user_id: userIds[label], team_id: teams[team] } });
    }

    principals.multiA = { userId: userIds.multi, teamId: teams.A, teamIds: [teams.A, teams.B] };
    principals.multiB = { userId: userIds.multi, teamId: teams.B, teamIds: [teams.A, teams.B] };
    principals.aOnly = { userId: userIds.aOnly, teamId: teams.A, teamIds: [teams.A] };

    let order = 0;
    for (const [key, status, team, author] of SPECS) {
      order += 1;
      const spec = await prisma.apiSpecification.create({
        data: {
          tenant_id: tenantId,
          team_id: teams[team],
          slug: `apiteam-${key.toLowerCase()}-${run}`,
          title: `apiteam ${key}`,
          description: `apiteam catalog entry ${key}`,
          original_title: `apiteam ${key}`,
          original_description: `apiteam catalog entry ${key}`,
          lifecycle_status: status,
          created_by: userIds[author],
          // Distinct updated_at: the list's default sort (updated_at desc) is then total, so paging is deterministic.
          updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, order)),
        },
      });
      const version = await prisma.apiVersion.create({
        data: {
          specification_id: spec.id,
          version: '1.0.0',
          openapi_spec: { openapi: '3.0.0', info: { title: key, version: '1.0.0' }, paths: {} },
          openapi_version: 'v3_0',
          created_by: userIds[author],
        },
      });
      await prisma.apiSpecification.update({ where: { id: spec.id }, data: { current_version_id: version.id } });
      specIds[key] = spec.id;
      specKeyById.set(spec.id, key);
    }
  }, 120_000);

  afterAll(async () => {
    try {
      if (prisma && tenantId) {
        // Children first.
        await prisma.apiSpecification.updateMany({ where: { tenant_id: tenantId }, data: { current_version_id: null } });
        await prisma.apiVersion.deleteMany({ where: { specification: { tenant_id: tenantId } } });
        await prisma.apiSpecification.deleteMany({ where: { tenant_id: tenantId } });
        await prisma.teamMember.deleteMany({ where: { team: { tenant_id: tenantId } } });
        await prisma.tenantUserAccessGroup.deleteMany({ where: { user: { tenant_id: tenantId } } });
        await prisma.accessGroupPermission.deleteMany({ where: { group: { tenant_id: tenantId } } });
        await prisma.accessGroup.deleteMany({ where: { tenant_id: tenantId } });
        await prisma.tenantUser.deleteMany({ where: { tenant_id: tenantId } });
        await prisma.team.deleteMany({ where: { tenant_id: tenantId } });
        await prisma.tenant.deleteMany({ where: { id: tenantId } });
        await prisma.user.deleteMany({ where: { id: { in: Object.values(userIds) } } });
      }
    } finally {
      await app?.close();
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // -------------------------------------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------------------------------------
  const http = () => request(app.getHttpServer());
  const sorted = (values: string[]) => [...values].sort();

  async function list(principal: PrincipalName, query = ''): Promise<request.Response> {
    return http().get(`/api-catalog${query ? `?${query}` : ''}`).set({ 'x-test-principal': principal });
  }

  /** Every item of the answer as a seed key; an id that is not one of this suite's rows fails the test. */
  function keysOf(res: request.Response): SpecKey[] {
    return (res.body.data as Array<{ id: string }>).map((item) => {
      const key = specKeyById.get(item.id);
      if (!key) throw new Error(`unexpected catalog row ${item.id}`);
      return key;
    });
  }

  /** One page large enough for the whole tenant; asserts 200. */
  async function all(principal: PrincipalName, query = ''): Promise<{ keys: SpecKey[]; total: number; res: request.Response }> {
    const res = await list(principal, ['limit=100', query].filter(Boolean).join('&'));
    expect(res.status).toBe(200);
    return { keys: keysOf(res), total: res.body.meta.total, res };
  }

  /** Narrowed expectation derived from the unfiltered model: members keep their visible rows of that team. */
  const expectedFor = (principal: PrincipalName, team: TeamLabel): SpecKey[] =>
    MEMBER_OF[principal].includes(team) ? sorted(VISIBLE[principal].filter((key) => TEAM_OF[key] === team)) as SpecKey[] : [];

  const EMPTY_PAGE = { data: [], meta: { total: 0, limit: 20, offset: 0, hasMore: false } };

  // -------------------------------------------------------------------------------------------------------
  // Wiring proof
  // -------------------------------------------------------------------------------------------------------
  it('runs the REAL TeamScopeGuard on GET /api-catalog (not overridden)', async () => {
    const guard = jest.spyOn(TeamScopeGuard.prototype, 'canActivate');
    const res = await list('multiA', `team_id=${teams.A}`);
    expect(res.status).toBe(200);
    expect(guard).toHaveBeenCalledTimes(1);
    await expect(guard.mock.results[0].value).resolves.toBe(true);
  });

  // -------------------------------------------------------------------------------------------------------
  // AC-16
  // -------------------------------------------------------------------------------------------------------
  describe('AC-16: team_id narrows the list to that team', () => {
    it('AC-16: a member of A and B (active A) with team_id=A gets A\'s published APIs and the A drafts it may see, none of B', async () => {
      const { keys, total, res } = await all('multiA', `team_id=${teams.A}`);
      expect(sorted(keys)).toEqual(sorted(['pubA1', 'pubA2', 'pubA3', 'draftAPeer', 'draftAMine']));
      expect(total).toBe(5);
      for (const item of res.body.data as Array<{ team_id: string }>) expect(item.team_id).toBe(teams.A);
      for (const key of ['pubB', 'draftBOther', 'draftBMine'] as SpecKey[]) expect(keys).not.toContain(key);
    });

    it('AC-16: the draft rule is unchanged under team_id (active team A: team_id=B keeps the caller\'s own B draft, hides another member\'s)', async () => {
      const { keys, total } = await all('multiA', `team_id=${teams.B}`);
      expect(sorted(keys)).toEqual(sorted(['pubB', 'draftBMine']));
      expect(total).toBe(2);
      expect(keys).not.toContain('draftBOther');
    });

    it('AC-16: with active team B the same caller sees, under team_id=A, only its own A draft besides the published ones', async () => {
      const { keys } = await all('multiB', `team_id=${teams.A}`);
      expect(sorted(keys)).toEqual(sorted(['pubA1', 'pubA2', 'pubA3', 'draftAMine']));
      expect(keys).not.toContain('draftAPeer');
    });

    const CASES: Array<[PrincipalName, TeamLabel]> = [
      ['multiA', 'A'],
      ['multiA', 'B'],
      ['multiB', 'A'],
      ['multiB', 'B'],
      ['aOnly', 'A'],
    ];
    it.each(CASES)('AC-16: %s with team_id=%s equals the unfiltered list restricted to that team (invariant)', async (principal, team) => {
      const unfiltered = await all(principal);
      const narrowed = await all(principal, `team_id=${teams[team]}`);
      const restricted = unfiltered.keys.filter((key) => TEAM_OF[key] === team);
      expect(sorted(narrowed.keys)).toEqual(sorted(restricted));
      expect(sorted(narrowed.keys)).toEqual(expectedFor(principal, team));
      expect(narrowed.total).toBe(restricted.length);
      // A call with team_id never returns a row the same call without it would not return.
      for (const key of narrowed.keys) expect(unfiltered.keys).toContain(key);
    });
  });

  // -------------------------------------------------------------------------------------------------------
  // AC-17
  // -------------------------------------------------------------------------------------------------------
  describe('AC-17: a foreign or unknown team_id answers an empty page, never 403', () => {
    it('AC-17: a foreign team (B for an A-only caller) and a random UUID answer 200 with the same empty payload through the real TeamScopeGuard', async () => {
      const permissions = moduleRef.get(PermissionsService);
      const crossTeam = jest.spyOn(permissions, 'canAccessTeamResource');

      // Control: team B has APIs this caller can see without the filter, so the empty page comes from team_id.
      expect((await all('aOnly')).keys).toContain('pubB');

      const foreign = await list('aOnly', `team_id=${teams.B}`);
      const random = await list('aOnly', `team_id=${randomUUID()}`);
      expect(foreign.status).toBe(200);
      expect(random.status).toBe(200);
      expect(foreign.body).toEqual(EMPTY_PAGE);
      expect(random.body).toEqual(EMPTY_PAGE);
      expect(foreign.body).toEqual(random.body);

      // The real guard saw a non-member team and delegated to PermissionsService, which let the read through.
      expect(crossTeam).toHaveBeenCalledWith(
        userIds.aOnly,
        tenantId,
        ClientModule.api_catalog,
        ModuleAction.select,
        teams.B,
        teams.A,
      );
      for (const result of crossTeam.mock.results) await expect(result.value).resolves.toBe(true);
    });

    it('AC-17: a random UUID by the multi-team caller answers the same empty payload', async () => {
      const res = await list('multiA', `team_id=${randomUUID()}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual(EMPTY_PAGE);
    });
  });

  // -------------------------------------------------------------------------------------------------------
  // AC-20
  // -------------------------------------------------------------------------------------------------------
  describe('AC-20: meta.total and paging follow the narrowed set', () => {
    it('AC-20: walking team_id=A with limit=2 returns the narrowed set once, in list order, with meta.total constant', async () => {
      const whole = await all('multiA', `team_id=${teams.A}`);
      const keys: SpecKey[] = [];
      const totals: number[] = [];
      let offset = 0;
      let pages = 0;
      for (;;) {
        const res = await list('multiA', `team_id=${teams.A}&limit=2&offset=${offset}`);
        expect(res.status).toBe(200);
        expect(res.body.meta).toMatchObject({ limit: 2, offset });
        keys.push(...keysOf(res));
        totals.push(res.body.meta.total);
        pages += 1;
        if (!res.body.meta.hasMore) break;
        offset += res.body.data.length;
        if (pages > 20) throw new Error('pagination did not terminate');
      }
      expect(keys).toEqual(whole.keys); // same rows, same order, nothing missing, nothing extra
      expect(new Set(keys).size).toBe(keys.length);
      expect(sorted(keys)).toEqual(expectedFor('multiA', 'A'));
      expect(pages).toBe(3);
      for (const total of totals) expect(total).toBe(expectedFor('multiA', 'A').length);
    });

    it('AC-20: an offset past the narrowed set answers an empty page that still reports the narrowed total', async () => {
      const res = await list('multiA', `team_id=${teams.A}&limit=2&offset=5`);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
      expect(res.body.meta).toEqual({ total: 5, limit: 2, offset: 5, hasMore: false });
    });

    it('AC-20: team_id=A with the legacy teamId=B returns no items (AND), while teamId=A with team_id=A equals team_id=A alone', async () => {
      const conflicting = await list('multiA', `team_id=${teams.A}&teamId=${teams.B}`);
      expect(conflicting.status).toBe(200);
      expect(conflicting.body).toEqual(EMPTY_PAGE);

      const both = await all('multiA', `team_id=${teams.A}&teamId=${teams.A}`);
      const alone = await all('multiA', `team_id=${teams.A}`);
      expect(both.keys).toEqual(alone.keys);
      expect(both.total).toBe(alone.total);
    });
  });

  // -------------------------------------------------------------------------------------------------------
  // AC-18 at HTTP level
  // -------------------------------------------------------------------------------------------------------
  describe('AC-18: a malformed team_id answers 400', () => {
    // Built lazily: the team ids only exist after beforeAll.
    const MALFORMED: Array<[string, () => string]> = [
      ['not a UUID', () => 'team_id=not-a-uuid'],
      ['an array (team_id[])', () => `team_id[]=${teams.A}`],
      ['a repeated parameter', () => `team_id=${teams.A}&team_id=${teams.B}`],
    ];
    it.each(MALFORMED)('AC-18: team_id as %s answers 400 after the real TeamScopeGuard', async (_label, query) => {
      const res = await list('multiA', query());
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('team_id must be a UUID');
    });
  });

  // -------------------------------------------------------------------------------------------------------
  // AC-19 regression
  // -------------------------------------------------------------------------------------------------------
  describe('AC-19: without team_id the list is unchanged', () => {
    it.each(Object.keys(VISIBLE) as PrincipalName[])(
      'AC-19: %s without team_id sees every non-draft plus the drafts of its active team and its own, with that total',
      async (principal) => {
        const { keys, total } = await all(principal);
        expect(sorted(keys)).toEqual(sorted(VISIBLE[principal]));
        expect(total).toBe(VISIBLE[principal].length);
      },
    );

    it('AC-19: the legacy teamId alone keeps its behaviour, including a team the caller is not in', async () => {
      expect(sorted((await all('multiA', `teamId=${teams.A}`)).keys)).toEqual(
        sorted(['pubA1', 'pubA2', 'pubA3', 'draftAPeer', 'draftAMine']),
      );
      expect(sorted((await all('multiA', `teamId=${teams.B}`)).keys)).toEqual(sorted(['pubB', 'draftBMine']));
      // Legacy teamId is not membership-validated (unlike team_id): an A-only caller still gets B's published API.
      const legacyForeign = await all('aOnly', `teamId=${teams.B}`);
      expect(legacyForeign.keys).toEqual(['pubB']);
      expect(legacyForeign.total).toBe(1);
    });
  });
});
