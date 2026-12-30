import { randomUUID } from 'node:crypto';
import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ApiLifecycleStatus, ClientModule, ModuleAction } from '@prisma/client';
import request from 'supertest';
import { DatabaseModule } from '../../../../database/database.module.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { TeamScopeGuard } from '../../../../access/permissions/guards/team-scope.guard.js';
import { PermissionsModule } from '../../../../access/permissions/permissions.module.js';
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
 * ALY-153.4 (AC-01, 03, 04, 05, 06, 07, 11, 12): the draft-visibility rule of the API Catalog against a
 * REAL PostgreSQL + pgvector, through the real controller, service, repository and PermissionsService.
 * Only auth (fake guard that injects the principal named in the `x-test-principal` header) and
 * `EmbeddingsService` (generateEmbedding mocked; the embedding rows in the database are real) are replaced.
 *
 * CI-ONLY: needs the disposable CI database (OAUTH_DATABASE_URL). Skipped locally (describeDb), fails in CI
 * without it. A skipped run is not evidence: the CI log must show this suite executed.
 */

// ---------------------------------------------------------------------------------------------------------
// Seed model
// ---------------------------------------------------------------------------------------------------------
type SpecKey = 'draftA1' | 'draftA2' | 'draftB' | 'pubA' | 'depA' | 'retA' | 'pubB';
const NON_DRAFTS: SpecKey[] = ['pubA', 'depA', 'retA', 'pubB'];
const TOKEN = 'zxqvault';
const DIMENSIONS = 768;

interface Principal {
  userId: string;
  teamId?: string;
  teamIds?: string[];
}

describeDb('API Catalog draft visibility on PostgreSQL + pgvector (ALY-153)', () => {
  jest.setTimeout(120_000);

  let app: INestApplication;
  let prisma: PrismaService;
  const generateEmbedding = jest.fn();
  const embeddingsStub = { activeVersion: 'v1', generateEmbedding };

  const principals: Record<string, Principal> = {};
  let tenantId = '';
  let teamA = '';
  let teamB = '';
  const userIds: Record<string, string> = {};
  const specIds = {} as Record<SpecKey, string>;
  const specKeyById = new Map<string, SpecKey>();
  let deletedDraftId = '';
  let envDraftA1 = '';
  let versionDraftA1 = '';
  const accessGroupIds: string[] = [];

  /** Endpoint rows seeded per spec: draftA1 has two so that endpoint totals differ from API totals. */
  const ENDPOINTS: Array<[SpecKey, string]> = [
    ['draftA1', 'get'],
    ['draftA1', 'post'],
    ['draftA2', 'get'],
    ['draftB', 'get'],
    ['pubA', 'get'],
    ['depA', 'get'],
    ['retA', 'get'],
    ['pubB', 'get'],
  ];
  const endpointKey = (spec: SpecKey, method: string) => `${spec}:${method}`;

  class FakeAuthGuard implements CanActivate {
    canActivate(context: ExecutionContext): boolean {
      const req = context.switchToHttp().getRequest();
      const principal = principals[String(req.headers['x-test-principal'] ?? '')];
      if (!principal) throw new UnauthorizedException();
      req.user = { tenantId, ...principal };
      return true;
    }
  }

  const base = Array.from({ length: DIMENSIONS }, (_, i) => (i % 16) / 16 + 0.01);
  /** Distinct cosine score per endpoint index k (all far above the 0.7 / 0.425 thresholds). */
  const vectorFor = (k: number): number[] => base.map((v, i) => (i === 0 ? v + 0.4 * k : v));
  const vectorText = (v: number[]) => `[${v.join(',')}]`;

  beforeAll(async () => {
    testDatabaseUrl(); // refuses anything that is not the disposable loopback *_oauth_test database

    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, PermissionsModule],
      controllers: [ApiCatalogController],
      providers: [
        ApiCatalogService,
        ApiCatalogRepository,
        { provide: EmbeddingsService, useValue: embeddingsStub },
        { provide: API_CATALOG_SAFE_FETCH, useValue: jest.fn() },
      ],
    })
      .overrideGuard(AuthGuard)
      .useClass(FakeAuthGuard)
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(TeamScopeGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
    prisma = moduleRef.get(PrismaService);

    const run = randomUUID().slice(0, 8);
    tenantId = randomUUID();
    teamA = randomUUID();
    teamB = randomUUID();
    const labels = ['creator', 'member', 'multi', 'manager', 'outsider', 'bOwner'];
    for (const label of labels) userIds[label] = randomUUID();
    for (const label of labels) {
      await prisma.user.create({
        data: { id: userIds[label], email: `apidraft-${label}-${run}@example.invalid`, name: label, type: 'enterprise' },
      });
    }
    const plan = await prisma.plan.upsert({
      where: { name: 'projects-db-test-plan' },
      update: {},
      create: { name: 'projects-db-test-plan', type: 'free' },
    });
    await prisma.tenant.create({
      data: { id: tenantId, user_id: userIds.creator, name: `ApiDraft ${run}`, type: 'enterprise', plan_id: plan.id },
    });
    await prisma.team.create({ data: { id: teamA, tenant_id: tenantId, name: 'Team A', prefix: `A${run.slice(0, 4)}` } });
    await prisma.team.create({ data: { id: teamB, tenant_id: tenantId, name: 'Team B', prefix: `B${run.slice(0, 4)}` } });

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
    const managerGroup = await prisma.accessGroup.create({
      data: {
        tenant_id: tenantId,
        name: 'Manager',
        group_permissions: {
          create: [ModuleAction.select, ModuleAction.insert, ModuleAction.update, ModuleAction.manage].map((action) => ({
            module: ClientModule.api_catalog,
            action,
          })),
        },
      },
    });
    accessGroupIds.push(member.id, managerGroup.id);

    const memberships: Array<[string, string[], string]> = [
      ['creator', [teamA], member.id],
      ['member', [teamA], member.id],
      ['multi', [teamA, teamB], member.id],
      ['manager', [teamB], managerGroup.id],
      ['outsider', [teamB], member.id],
      ['bOwner', [teamB], member.id],
    ];
    for (const [label, teams, groupId] of memberships) {
      const tenantUser = await prisma.tenantUser.create({
        data: { tenant_id: tenantId, user_id: userIds[label], email: `apidraft-${label}-${run}@example.invalid`, name: label },
      });
      await prisma.tenantUserAccessGroup.create({ data: { user_id: tenantUser.id, group_id: groupId } });
      for (const team of teams) await prisma.teamMember.create({ data: { user_id: userIds[label], team_id: team } });
    }

    principals.creator = { userId: userIds.creator, teamId: teamA, teamIds: [teamA] };
    // A PAT-like creator: authenticated, no team context at all. Must still see its own draft.
    principals.creatorNoTeams = { userId: userIds.creator, teamId: undefined, teamIds: [] };
    principals.member = { userId: userIds.member, teamId: teamA, teamIds: [teamA] };
    // Member of team A and team B, but the active team is B: sees team A drafts only through membership.
    principals.multi = { userId: userIds.multi, teamId: teamB, teamIds: [teamA, teamB] };
    principals.manager = { userId: userIds.manager, teamId: teamB, teamIds: [teamB] };
    principals.outsider = { userId: userIds.outsider, teamId: teamB, teamIds: [teamB] };
    principals.patEmpty = { userId: userIds.outsider, teamId: undefined, teamIds: [] };
    principals.patUndefined = { userId: userIds.outsider, teamId: undefined, teamIds: undefined };

    const specs: Array<[SpecKey, ApiLifecycleStatus, string, string]> = [
      ['draftA1', 'draft', teamA, 'creator'],
      ['draftA2', 'draft', teamA, 'member'],
      ['draftB', 'draft', teamB, 'bOwner'],
      ['pubA', 'published', teamA, 'creator'],
      ['depA', 'deprecated', teamA, 'member'],
      ['retA', 'retired', teamB, 'bOwner'],
      ['pubB', 'published', teamB, 'bOwner'],
    ];
    let order = 0;
    let k = 0;
    for (const [key, status, team, author] of specs) {
      order += 1;
      const spec = await prisma.apiSpecification.create({
        data: {
          tenant_id: tenantId,
          team_id: team,
          slug: `${TOKEN}-${key.toLowerCase()}-${run}`,
          title: `${TOKEN} ${key}`,
          description: `${TOKEN} catalog entry ${key}`,
          original_title: `${TOKEN} ${key}`,
          original_description: `${TOKEN} catalog entry ${key}`,
          lifecycle_status: status,
          created_by: userIds[author],
          // Distinct updated_at: the text route breaks rank ties on it, so paging is deterministic.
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
      if (key === 'draftA1') versionDraftA1 = version.id;

      for (const [endpointSpec, method] of ENDPOINTS.filter(([s]) => s === key)) {
        k += 1;
        const endpoint = await prisma.apiEndpointEmbedding.create({
          data: {
            version_id: version.id,
            path: `/${TOKEN}/${endpointSpec.toLowerCase()}`,
            method,
            // k repetitions of the token: distinct ts_rank per endpoint, so the text paging is deterministic.
            summary: `${TOKEN} ${`${TOKEN} `.repeat(k)}endpoint ${endpointSpec}`,
            description: `${TOKEN} endpoint of ${endpointSpec}`,
            operation_id: `${endpointSpec}_${method}`,
            tags: [],
          },
        });
        const text = vectorText(vectorFor(k));
        // Vector columns are Unsupported(): written through raw SQL, as the repository's own write path does.
        await prisma.$executeRaw`
          UPDATE api_endpoint_embeddings
             SET embedding = ${text}::vector,
                 embedding_model = 'fake-v1',
                 embedded_at = now(),
                 embedding_v2 = ${text}::vector,
                 embedding_model_v2 = 'fake-v2',
                 embedded_at_v2 = now()
           WHERE id = ${endpoint.id}`;
      }
    }

    // A soft-deleted draft of team A (restore must answer 404 to outsiders; search must never return it).
    const deleted = await prisma.apiSpecification.create({
      data: {
        tenant_id: tenantId,
        team_id: teamA,
        slug: `${TOKEN}-deleted-${run}`,
        title: `${TOKEN} deleted`,
        original_title: `${TOKEN} deleted`,
        lifecycle_status: 'draft',
        created_by: userIds.creator,
        deleted_at: new Date(),
      },
    });
    deletedDraftId = deleted.id;

    const env = await prisma.apiEnvironment.create({
      data: { specification_id: specIds.draftA1, name: 'prod', base_url: 'https://prod.example.invalid', position: 0 },
    });
    envDraftA1 = env.id;
  }, 120_000);

  afterAll(async () => {
    try {
      if (prisma && tenantId) {
        // Children first.
        await prisma.apiEndpointEmbedding.deleteMany({ where: { version: { specification: { tenant_id: tenantId } } } });
        await prisma.apiEnvironment.deleteMany({ where: { specification: { tenant_id: tenantId } } });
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

  beforeEach(() => {
    generateEmbedding.mockReset();
    generateEmbedding.mockResolvedValue({ embedding: base, model: 'fake-model' });
    embeddingsStub.activeVersion = 'v1';
  });

  // -------------------------------------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------------------------------------
  const http = () => request(app.getHttpServer());
  const asPrincipal = (name: string) => ({ 'x-test-principal': name });
  const sorted = (values: string[]) => [...values].sort();

  /** Everything the principal may see: the non-drafts plus the drafts the rule lets through. */
  const visibleFor: Record<string, SpecKey[]> = {
    creator: [...NON_DRAFTS, 'draftA1', 'draftA2'],
    creatorNoTeams: [...NON_DRAFTS, 'draftA1'],
    member: [...NON_DRAFTS, 'draftA1', 'draftA2'],
    multi: [...NON_DRAFTS, 'draftA1', 'draftA2', 'draftB'],
    manager: [...NON_DRAFTS, 'draftA1', 'draftA2', 'draftB'],
    outsider: [...NON_DRAFTS, 'draftB'],
    patEmpty: [...NON_DRAFTS],
    patUndefined: [...NON_DRAFTS],
  };

  interface Walked {
    keys: string[];
    totals: number[];
    searchTypes: Array<string | undefined>;
    pages: number;
  }

  /** Pages with limit=2 until hasMore is false; asserts every page answers 200. */
  async function walk(route: string, principal: string, extra = ''): Promise<Walked> {
    const keys: string[] = [];
    const totals: number[] = [];
    const searchTypes: Array<string | undefined> = [];
    let offset = 0;
    let pages = 0;
    for (;;) {
      const res = await http()
        .get(`/api-catalog/${route}?q=${TOKEN}&limit=2&offset=${offset}${extra}`)
        .set(asPrincipal(principal));
      expect(res.status).toBe(200);
      const data: any[] = res.body.data;
      for (const item of data) {
        if (route.endsWith('endpoints')) {
          keys.push(endpointKey(specKeyById.get(item.specification.id)!, item.method));
        } else {
          keys.push(specKeyById.get(item.id)!);
        }
      }
      totals.push(res.body.meta.total);
      searchTypes.push(res.body.meta.searchType);
      pages += 1;
      if (!res.body.meta.hasMore) break;
      offset += data.length;
      if (pages > 20) throw new Error('pagination did not terminate');
    }
    return { keys, totals, searchTypes, pages };
  }

  const expectedApis = (principal: string) => sorted(visibleFor[principal]);
  const expectedEndpoints = (principal: string) =>
    sorted(ENDPOINTS.filter(([spec]) => visibleFor[principal].includes(spec)).map(([spec, m]) => endpointKey(spec, m)));

  function expectConsistent(result: Walked, expected: string[]) {
    expect(sorted(result.keys)).toEqual(expected); // nothing hidden, nothing missing, no duplicate across pages
    expect(new Set(result.keys).size).toBe(result.keys.length);
    // meta.total is the visible count on EVERY page (hidden drafts never counted, AC-07)
    for (const total of result.totals) expect(total).toBe(expected.length);
  }

  // -------------------------------------------------------------------------------------------------------
  // /search/apis and /search/endpoints (text)
  // -------------------------------------------------------------------------------------------------------
  describe('GET /api-catalog/search/apis', () => {
    it.each(Object.keys(visibleFor))('%s sees exactly its visible APIs and meta.total counts only those', async (name) => {
      const result = await walk('search/apis', name);
      expectConsistent(result, expectedApis(name));
      expect(result.pages).toBeGreaterThan(1);
      expect(generateEmbedding).not.toHaveBeenCalled();
    });

    it('the outsider never receives a draft of another team (AC-01) but keeps every non-draft (AC-08)', async () => {
      const { keys } = await walk('search/apis', 'outsider');
      expect(keys).not.toContain('draftA1');
      expect(keys).not.toContain('draftA2');
      for (const key of NON_DRAFTS) expect(keys).toContain(key);
    });

    it('a member of the draft team sees it through a non-active team (AC-03) and a manager sees all (AC-04)', async () => {
      expect((await walk('search/apis', 'multi')).keys).toEqual(expect.arrayContaining(['draftA1', 'draftA2']));
      expect((await walk('search/apis', 'manager')).keys).toEqual(expect.arrayContaining(['draftA1', 'draftA2', 'draftB']));
    });

    it('status=draft by a caller with no visible drafts answers 200, empty page, total 0 (AC-09)', async () => {
      for (const name of ['patEmpty', 'patUndefined']) {
        const res = await http().get(`/api-catalog/search/apis?q=${TOKEN}&status=draft`).set(asPrincipal(name));
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([]);
        expect(res.body.meta).toMatchObject({ total: 0, hasMore: false });
      }
    });

    it('status=draft by the outsider returns only the drafts of its own team and counts only those', async () => {
      const result = await walk('search/apis', 'outsider', '&status=draft');
      expect(result.keys).toEqual(['draftB']);
      expect(result.totals).toEqual([1]);
    });

    it('never returns the soft-deleted draft', async () => {
      const res = await http().get(`/api-catalog/search/apis?q=${TOKEN}&limit=100`).set(asPrincipal('manager'));
      expect(res.body.data.map((item: any) => item.id)).not.toContain(deletedDraftId);
    });
  });

  describe('GET /api-catalog/search/endpoints', () => {
    it.each(Object.keys(visibleFor))('%s sees only endpoints of visible APIs and meta.total counts only those', async (name) => {
      const result = await walk('search/endpoints', name);
      expectConsistent(result, expectedEndpoints(name));
      expect(result.pages).toBeGreaterThan(1);
    });

    it('endpoints of other teams\' drafts are absent for the outsider and present for the multi-team member', async () => {
      const outsider = (await walk('search/endpoints', 'outsider')).keys;
      expect(outsider.filter((key) => key.startsWith('draftA'))).toEqual([]);
      const multi = (await walk('search/endpoints', 'multi')).keys;
      expect(multi).toEqual(expect.arrayContaining(['draftA1:get', 'draftA1:post', 'draftA2:get']));
    });
  });

  // -------------------------------------------------------------------------------------------------------
  // /semantic/apis and /semantic/endpoints with real embedding rows
  // -------------------------------------------------------------------------------------------------------
  describe.each(['v1', 'v2'])('semantic routes on the active embedding version %s', (activeVersion) => {
    beforeEach(() => {
      embeddingsStub.activeVersion = activeVersion;
    });

    describe('GET /api-catalog/semantic/apis', () => {
      it.each(Object.keys(visibleFor))('%s: searchType semantic, hidden drafts absent, total equals the walked count', async (name) => {
        const result = await walk('semantic/apis', name);
        expect(result.searchTypes.every((t) => t === 'semantic')).toBe(true); // never textual_fallback
        expectConsistent(result, expectedApis(name));
        expect(result.pages).toBeGreaterThan(1);
        expect(generateEmbedding).toHaveBeenCalled();
      });

      it('status=draft by a caller with no visible drafts answers an empty semantic page', async () => {
        const res = await http().get(`/api-catalog/semantic/apis?q=${TOKEN}&status=draft`).set(asPrincipal('patEmpty'));
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual([]);
        expect(res.body.meta).toMatchObject({ total: 0, searchType: 'semantic' });
      });

      it.each(Object.keys(visibleFor))('%s: when the embedding call fails the text fallback applies the same rule', async (name) => {
        generateEmbedding.mockRejectedValue(new Error('embedding provider down'));
        const result = await walk('semantic/apis', name);
        expect(result.searchTypes.every((t) => t === 'textual_fallback')).toBe(true);
        expectConsistent(result, expectedApis(name));
      });
    });

    describe('GET /api-catalog/semantic/endpoints', () => {
      it.each(Object.keys(visibleFor))('%s: searchType semantic, endpoints of hidden drafts absent, total equals the walked count', async (name) => {
        const result = await walk('semantic/endpoints', name);
        expect(result.searchTypes.every((t) => t === 'semantic')).toBe(true);
        expectConsistent(result, expectedEndpoints(name));
        expect(result.pages).toBeGreaterThan(1);
      });

      it.each(Object.keys(visibleFor))('%s: when the embedding call fails the text fallback applies the same rule', async (name) => {
        generateEmbedding.mockRejectedValue(new Error('embedding provider down'));
        const result = await walk('semantic/endpoints', name);
        expect(result.searchTypes.every((t) => t === 'textual_fallback')).toBe(true);
        expectConsistent(result, expectedEndpoints(name));
      });
    });
  });

  // -------------------------------------------------------------------------------------------------------
  // PAT / MCP style callers (AC-13 through the real database)
  // -------------------------------------------------------------------------------------------------------
  describe('callers with empty or undefined teamIds', () => {
    it.each(['patEmpty', 'patUndefined'])('%s: no SQL error on any of the four routes and no draft of other teams', async (name) => {
      for (const route of ['search/apis', 'search/endpoints', 'semantic/apis', 'semantic/endpoints']) {
        const res = await http().get(`/api-catalog/${route}?q=${TOKEN}&limit=100`).set(asPrincipal(name));
        expect(res.status).toBe(200);
        const text = JSON.stringify(res.body.data);
        for (const hidden of ['draftA1', 'draftA2', 'draftB']) expect(text).not.toContain(specIds[hidden as SpecKey]);
      }
    });

    it('a creator without teams still sees its own draft (and only that draft)', async () => {
      const result = await walk('search/apis', 'creatorNoTeams');
      expect(result.keys).toContain('draftA1');
      expect(result.keys).not.toContain('draftA2');
    });
  });

  // -------------------------------------------------------------------------------------------------------
  // versions, environments and writes (AC-11, AC-12)
  // -------------------------------------------------------------------------------------------------------
  describe('versions and environments of a hidden draft', () => {
    const MISSING = randomUUID();

    it.each(['versions', 'environments'])('GET :id/%s of a hidden draft is 404 "Specification not found", identical to a missing API', async (suffix) => {
      const hidden = await http().get(`/api-catalog/${specIds.draftA1}/${suffix}`).set(asPrincipal('outsider'));
      const missing = await http().get(`/api-catalog/${MISSING}/${suffix}`).set(asPrincipal('outsider'));
      expect(hidden.status).toBe(404);
      expect(hidden.body.message).toBe('Specification not found');
      expect(hidden.status).toBe(missing.status);
      expect(hidden.body).toEqual(missing.body);

      for (const name of ['patEmpty', 'patUndefined']) {
        const pat = await http().get(`/api-catalog/${specIds.draftA1}/${suffix}`).set(asPrincipal(name));
        expect(pat.status).toBe(404);
      }
    });

    it.each(['versions', 'environments'])('GET :id/%s of the same draft is 200 for creator, team member, multi-team member and manager', async (suffix) => {
      for (const name of ['creator', 'creatorNoTeams', 'member', 'multi', 'manager']) {
        const res = await http().get(`/api-catalog/${specIds.draftA1}/${suffix}`).set(asPrincipal(name));
        expect(res.status).toBe(200);
      }
    });

    it('GET :id/versions and :id/environments of a non-draft stay 200 for the outsider', async () => {
      for (const suffix of ['versions', 'environments']) {
        const res = await http().get(`/api-catalog/${specIds.pubA}/${suffix}`).set(asPrincipal('outsider'));
        expect(res.status).toBe(200);
      }
    });
  });

  describe('writes on a hidden draft answer 404, never 403', () => {
    interface Targets {
      spec: string;
      deleted: string;
      env: string;
      version: string;
    }
    interface WriteCase {
      name: string;
      /** The exact 404 message the route must answer for a hidden resource (and for a missing one). */
      message: string;
      /** The control needs a soft-deleted spec (restore). */
      deletedSpec?: boolean;
      build: (t: Targets) => request.Test;
      /** Extra proof on the database after an authorised control call. */
      verify?: (t: Targets, res: request.Response) => Promise<void>;
    }

    const SPEC_NOT_FOUND = 'Specification not found';
    const ENV_NOT_FOUND = 'Environment not found';
    const RESTORE_NOT_FOUND = 'API não encontrada ou não está deletada';
    const NEW_OPENAPI = { openapi: '3.0.0', info: { title: 'ctl', version: '2.0.0' }, paths: {} };

    const hiddenTargets = (): Targets => ({ spec: specIds.draftA1, deleted: deletedDraftId, env: envDraftA1, version: versionDraftA1 });
    const missingTargets = (): Targets => ({ spec: randomUUID(), deleted: randomUUID(), env: randomUUID(), version: randomUUID() });

    const writeCases: WriteCase[] = [
      {
        name: 'update',
        message: SPEC_NOT_FOUND,
        build: (t) => http().patch(`/api-catalog/${t.spec}`).send({ title: 'ctl updated' }),
        verify: async (t) => {
          expect((await prisma.apiSpecification.findUniqueOrThrow({ where: { id: t.spec } })).title).toBe('ctl updated');
        },
      },
      {
        name: 'updateEndpoint',
        message: SPEC_NOT_FOUND,
        // The wildcard (`*`) path param reaches the handler: the hidden 404 below is the service message, not a route miss.
        build: (t) => http().patch(`/api-catalog/${t.spec}/endpoints/get/ctl`).send({ summary: 'after' }),
        verify: async (_t, res) => {
          expect(res.body).toMatchObject({ path: '/ctl', summary: 'after' });
        },
      },
      {
        name: 'delete',
        message: SPEC_NOT_FOUND,
        build: (t) => http().delete(`/api-catalog/${t.spec}`),
        verify: async (t) => {
          expect((await prisma.apiSpecification.findUniqueOrThrow({ where: { id: t.spec } })).deleted_at).not.toBeNull();
        },
      },
      {
        name: 'restore',
        message: RESTORE_NOT_FOUND,
        deletedSpec: true,
        build: (t) => http().patch(`/api-catalog/${t.deleted}/restore`),
        verify: async (t) => {
          expect((await prisma.apiSpecification.findUniqueOrThrow({ where: { id: t.deleted } })).deleted_at).toBeNull();
        },
      },
      {
        name: 'createEnvironment',
        message: SPEC_NOT_FOUND,
        build: (t) => http().post(`/api-catalog/${t.spec}/environments`).send({ name: 'stg', base_url: 'https://stg.example.invalid' }),
        verify: async (t) => {
          expect(await prisma.apiEnvironment.count({ where: { specification_id: t.spec } })).toBe(2);
        },
      },
      {
        name: 'updateEnvironment',
        message: ENV_NOT_FOUND,
        build: (t) => http().patch(`/api-catalog/environments/${t.env}`).send({ name: 'renamed' }),
        verify: async (t) => {
          expect((await prisma.apiEnvironment.findUniqueOrThrow({ where: { id: t.env } })).name).toBe('renamed');
        },
      },
      {
        name: 'deleteEnvironment',
        message: ENV_NOT_FOUND,
        build: (t) => http().delete(`/api-catalog/environments/${t.env}`),
        verify: async (t) => {
          expect(await prisma.apiEnvironment.findUnique({ where: { id: t.env } })).toBeNull();
        },
      },
      {
        name: 'reorderEnvironments',
        message: SPEC_NOT_FOUND,
        build: (t) => http().patch(`/api-catalog/${t.spec}/environments/reorder`).send({ environmentIds: [t.env] }),
      },
      {
        name: 'createVersion',
        message: SPEC_NOT_FOUND,
        build: (t) =>
          http()
            .post(`/api-catalog/${t.spec}/versions`)
            .attach('file', Buffer.from(JSON.stringify(NEW_OPENAPI)), { filename: 'spec.json', contentType: 'application/json' }),
        verify: async (t) => {
          expect(await prisma.apiVersion.count({ where: { specification_id: t.spec } })).toBe(2);
        },
      },
      {
        name: 'activateVersion',
        message: SPEC_NOT_FOUND,
        build: (t) => http().patch(`/api-catalog/${t.spec}/versions/${t.version}/activate`).send({}),
        verify: async (t) => {
          expect((await prisma.apiSpecification.findUniqueOrThrow({ where: { id: t.spec } })).current_version_id).toBe(t.version);
        },
      },
    ];

    /**
     * A disposable draft of team A created by `creator` (own slug, title without the search token, so no
     * search test can ever see it), with a current version that has GET /ctl, and one environment.
     * Removed with the tenant in afterAll.
     */
    async function throwaway(deleted: boolean): Promise<Targets> {
      const spec = await prisma.apiSpecification.create({
        data: {
          tenant_id: tenantId,
          team_id: teamA,
          slug: `ctl-${randomUUID()}`,
          title: 'ctl api',
          original_title: 'ctl api',
          lifecycle_status: 'draft',
          created_by: userIds.creator,
          ...(deleted ? { deleted_at: new Date() } : {}),
        },
      });
      const version = await prisma.apiVersion.create({
        data: {
          specification_id: spec.id,
          version: '1.0.0',
          openapi_spec: { openapi: '3.0.0', info: { title: 'ctl', version: '1.0.0' }, paths: { '/ctl': { get: { summary: 'before' } } } },
          openapi_version: 'v3_0',
          created_by: userIds.creator,
        },
      });
      await prisma.apiSpecification.update({ where: { id: spec.id }, data: { current_version_id: version.id } });
      const env = await prisma.apiEnvironment.create({
        data: { specification_id: spec.id, name: 'ctl-env', base_url: 'https://ctl.example.invalid', position: 0 },
      });
      return { spec: spec.id, deleted: spec.id, env: env.id, version: version.id };
    }

    describe.each(['outsider', 'patEmpty', 'patUndefined'])('hidden draft written by %s', (principal) => {
      it.each(writeCases.map((c) => [c.name, c] as const))('%s: 404 with the exact message, identical to a missing resource', async (_name, c) => {
        const hidden = await c.build(hiddenTargets()).set(asPrincipal(principal));
        const missing = await c.build(missingTargets()).set(asPrincipal(principal));
        expect(hidden.status).toBe(404); // never 403
        expect(hidden.body.message).toBe(c.message);
        expect(missing.status).toBe(404);
        expect(missing.body.message).toBe(c.message);
        expect(hidden.body).toEqual(missing.body);
      });
    });

    it('left the hidden draft untouched', async () => {
      const spec = await prisma.apiSpecification.findUniqueOrThrow({ where: { id: specIds.draftA1 } });
      expect(spec.title).toBe(`${TOKEN} draftA1`);
      expect(spec.deleted_at).toBeNull();
      expect(spec.current_version_id).toBe(versionDraftA1);
      expect(await prisma.apiVersion.count({ where: { specification_id: specIds.draftA1 } })).toBe(1);
      const envs = await prisma.apiEnvironment.findMany({ where: { specification_id: specIds.draftA1 } });
      expect(envs.map((e) => e.name)).toEqual(['prod']);
      const deleted = await prisma.apiSpecification.findUniqueOrThrow({ where: { id: deletedDraftId } });
      expect(deleted.deleted_at).not.toBeNull();
    });

    // Positive controls: the same routes ARE reachable by an authorised caller on a throwaway draft, so the 404s above
    // come from the visibility rule and not from a broken route, payload or fixture.
    describe.each(['creator', 'manager'])('authorised control by %s on a throwaway draft', (principal) => {
      it.each(writeCases.map((c) => [c.name, c] as const))('%s is not 404/403 and takes effect', async (_name, c) => {
        const targets = await throwaway(c.deletedSpec === true);
        // OpenAPI validation uses a dynamic ESM import that jest's CommonJS runtime cannot perform (the unit
        // spec mocks it too); only createVersion needs it, so the validator alone is stubbed for the control.
        const spy = jest
          .spyOn(ApiCatalogService.prototype as unknown as { validateSpec: () => Promise<unknown> }, 'validateSpec')
          .mockResolvedValue({ valid: true, spec: NEW_OPENAPI, version: 'v3_0' });
        try {
          const res = await c.build(targets).set(asPrincipal(principal));
          expect(res.status).not.toBe(404);
          expect(res.status).not.toBe(403);
          expect([200, 201]).toContain(res.status);
          await c.verify?.(targets, res);
        } finally {
          spy.mockRestore();
        }
      });
    });

    it('a write on a VISIBLE draft keeps today\'s behaviour: team member allowed, visible-but-other-active-team is 403', async () => {
      // active team A == draft team A -> allowed (201)
      const created = await http()
        .post(`/api-catalog/${specIds.draftA1}/environments`)
        .set(asPrincipal('member'))
        .send({ name: 'stg-member', base_url: 'https://stg.example.invalid' });
      expect(created.status).toBe(201);

      // member of team A through a non-active team: the draft is visible (not 404) but the existing team-access check still says 403
      const crossTeam = await http()
        .post(`/api-catalog/${specIds.draftA1}/environments`)
        .set(asPrincipal('multi'))
        .send({ name: 'stg-multi', base_url: 'https://stg.example.invalid' });
      expect(crossTeam.status).toBe(403);

      // manager has cross-team access
      const managed = await http()
        .post(`/api-catalog/${specIds.draftA1}/environments`)
        .set(asPrincipal('manager'))
        .send({ name: 'stg-manager', base_url: 'https://stg.example.invalid' });
      expect(managed.status).toBe(201);
    });

    it('a write on a NON-draft of another team is unchanged (403, the API is visible)', async () => {
      const res = await http()
        .post(`/api-catalog/${specIds.pubA}/environments`)
        .set(asPrincipal('outsider'))
        .send({ name: 'stg-pub', base_url: 'https://stg.example.invalid' });
      expect(res.status).toBe(403);
    });
  });
});
