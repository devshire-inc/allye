import { Test, TestingModule } from '@nestjs/testing';
import { ApiLifecycleStatus, ClientModule, ModuleAction } from '@prisma/client';
import { DatabaseModule } from '../../../../database/database.module.js';
import { PermissionsModule } from '../../../../access/permissions/permissions.module.js';
import { API_CATALOG_SAFE_FETCH, ApiCatalogService } from '../../../../modules/api-catalog/api-catalog.service.js';
import { ApiCatalogRepository } from '../../../../modules/api-catalog/infrastructure/api-catalog.repository.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import { PrismaService, ProjectsDbSeed, cleanupProjectsTenant, describeDb, seedProjectsTenant } from '../projects/projects-db.harness.js';

/**
 * ALY-361 AC-10 and AC-11 on real PostgreSQL, with the real service, repository and permissions; only the embedding
 * provider is stood in. Team A is deleted; the creator and the manager of its entries are left with team B. A skipped
 * run is never evidence.
 */
// ciOnly
describeDb('the API catalog of a deleted team is read only and its drafts are closed (ALY-361)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let service: ApiCatalogService;
  let seed: ProjectsDbSeed;
  let published: string;
  let draft: string;
  let removed: string;
  let environment: Record<'published' | 'draft', string>;
  let version: Record<'published' | 'draft', string>;

  const VECTOR = Array.from({ length: 768 }, () => 0.5);
  const creator = () => ({ userId: seed.owner, tenantId: seed.tenantId, teamId: seed.teamB, teamIds: [seed.teamB] });
  const manager = () => ({ ...creator(), userId: seed.manager });
  const callers = () => [['creator', creator()], ['manager', manager()]] as const;
  const page = { limit: 50, offset: 0 };
  const document = (title: string) =>
    JSON.stringify({ openapi: '3.0.0', info: { title, version: '2.0.0' }, paths: { '/zxq': { get: { summary: 'zxq', responses: {} } } } });

  const rows = () => {
    const where = { specification: { tenant_id: seed.tenantId } };
    return Promise.all([
      prisma.apiSpecification.findMany({ where: { tenant_id: seed.tenantId }, orderBy: { id: 'asc' } }),
      prisma.apiVersion.findMany({ where, orderBy: { id: 'asc' } }),
      prisma.apiEnvironment.findMany({ where, orderBy: { id: 'asc' } }),
    ]);
  };
  /** The entries each list and search answers, by id; the totals must agree. */
  const found = async (ctx: ReturnType<typeof creator>) => {
    const visibility = await service.getVisibility(ctx);
    const pages = {
      list: await service.list(ctx, page as never),
      'list with a text': await service.list(ctx, { ...page, query: 'zxq' } as never),
      'text search': await service.searchApis(seed.tenantId, 'zxq', { ...page, visibility }),
      'endpoint search': await service.searchEndpoints(seed.tenantId, 'zxq', { ...page, visibility }),
      'semantic search': await service.semanticSearchApis(seed.tenantId, 'zxq', { ...page, visibility }),
      'semantic endpoint search': await service.semanticSearchEndpoints(seed.tenantId, 'zxq', { ...page, visibility }),
    };
    return Object.entries(pages).map(([name, { data, meta }]) => {
      const text = JSON.stringify(data);
      return [name, text.includes(published), text.includes(draft), meta.total];
    });
  };
  const answer = (run: Promise<unknown>) =>
    run.then(() => 'answered', (error) => (error.response?.code ? `${error.status} ${error.response.code}` : String(error.status)));

  const changes = (ctx: ReturnType<typeof creator>, entry: 'published' | 'draft'): Record<string, () => Promise<unknown>> => {
    const id = entry === 'published' ? published : draft;
    return {
      edit: () => service.update(id, ctx, { title: 'Changed' } as never),
      'edit an endpoint': () => service.updateEndpoint(id, '/zxq', 'get', ctx, { summary: 'changed' }),
      delete: () => service.delete(id, ctx),
      'add an environment': () => service.createEnvironment(id, ctx, { name: 'new', base_url: 'https://new.example.invalid' }),
      'change an environment': () => service.updateEnvironment(environment[entry], ctx, { name: 'changed' }),
      'delete an environment': () => service.deleteEnvironment(environment[entry], ctx),
      'reorder environments': () => service.reorderEnvironments(id, ctx, [environment[entry]]),
      'activate a version': () => service.activateVersion(id, version[entry], ctx),
      'add a version': () => service.createVersion(id, document('zxq'), ctx, { version: '3.0.0' }),
      'import a new version': () =>
        service.importFromFile(document('zxq'), { mode: 'new_version', existingSpecificationId: id } as never, ctx),
    };
  };

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, PermissionsModule],
      providers: [
        ApiCatalogService,
        ApiCatalogRepository,
        { provide: EmbeddingsService, useValue: { activeVersion: 'v1', generateEmbedding: async () => ({ embedding: VECTOR, model: 'test-model' }) } },
        { provide: API_CATALOG_SAFE_FETCH, useValue: async () => document('zxq') },
      ],
    }).compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    service = moduleRef.get(ApiCatalogService);
    // The OpenAPI parser is an ES module, which this test runner cannot load: its answer is not what is tested here.
    jest.spyOn(service as any, 'validateSpec').mockImplementation(async (content) => ({ valid: true, version: 'v3_0', spec: JSON.parse(content as string), errors: [] }));
    seed = await seedProjectsTenant(prisma);
    await prisma.accessGroupPermission.createMany({
      data: (await prisma.accessGroup.findMany({ where: { tenant_id: seed.tenantId, name: 'Manager' } })).map(({ id }) => ({
        group_id: id, module: ClientModule.api_catalog, action: ModuleAction.manage,
      })),
    });

    const entry = async (slug: string, lifecycle_status: ApiLifecycleStatus, deleted_at: Date | null = null) => {
      const spec = await prisma.apiSpecification.create({
        data: {
          tenant_id: seed.tenantId, team_id: seed.teamA, slug, title: `zxq ${slug}`, original_title: slug, lifecycle_status, deleted_at,
          created_by: seed.owner,
        },
      });
      const { id: versionId } = await prisma.apiVersion.create({
        data: { specification_id: spec.id, version: '1.0.0', openapi_spec: JSON.parse(document(slug)), openapi_version: 'v3_0', created_by: seed.owner },
      });
      await prisma.apiSpecification.update({ where: { id: spec.id }, data: { current_version_id: versionId } });
      const { id: environmentId } = await prisma.apiEnvironment.create({
        data: { specification_id: spec.id, name: 'Default', base_url: 'https://api.example.invalid', position: 0 },
      });
      await prisma.apiEndpointEmbedding.create({ data: { version_id: versionId, path: '/zxq', method: 'get', summary: 'zxq' } });
      return { id: spec.id, versionId, environmentId };
    };
    const open = await entry('published', ApiLifecycleStatus.published);
    const closed = await entry('draft', ApiLifecycleStatus.draft);
    removed = (await entry('removed', ApiLifecycleStatus.published, new Date())).id;
    [published, draft] = [open.id, closed.id];
    environment = { published: open.environmentId, draft: closed.environmentId };
    version = { published: open.versionId, draft: closed.versionId };
    await prisma.$executeRaw`
      UPDATE api_endpoint_embeddings SET embedding = ${JSON.stringify(VECTOR)}::vector
       WHERE version_id IN (SELECT v.id FROM api_versions v JOIN api_specifications s ON s.id = v.specification_id WHERE s.tenant_id = ${seed.tenantId})`;
  });

  afterAll(async () => {
    if (prisma && seed) {
      const where = { specification: { tenant_id: seed.tenantId } };
      await prisma.apiSpecification.updateMany({ where: { tenant_id: seed.tenantId }, data: { current_version_id: null } });
      await prisma.apiEndpointEmbedding.deleteMany({ where: { version: where } });
      await prisma.apiEnvironment.deleteMany({ where });
      await prisma.apiVersion.deleteMany({ where });
      await prisma.apiSpecification.deleteMany({ where: { tenant_id: seed.tenantId } });
      await cleanupProjectsTenant(prisma, seed);
    }
    await moduleRef?.close();
  });

  it('before the deletion the creator and the manager find both entries', async () => {
    for (const [, ctx] of callers()) {
      for (const [name, hasPublished, hasDraft, total] of await found(ctx)) {
        expect([name, hasPublished, hasDraft, total]).toEqual([name, true, true, 2]);
      }
      await expect(service.get(draft, ctx)).resolves.toMatchObject({ id: draft });
    }
    await expect(service.get(published, creator())).resolves.toMatchObject({ permissions: { canEdit: true, canDelete: true } });
  });

  describe('after the deletion', () => {
    beforeAll(() => prisma.team.update({ where: { id: seed.teamA }, data: { deleted_at: new Date() } }));

    it('AC-10, AC-11: the published entry is found and opened with no right to edit; the draft is nowhere', async () => {
      for (const [, ctx] of callers()) {
        for (const [name, hasPublished, hasDraft, total] of await found(ctx)) {
          expect([name, hasPublished, hasDraft, total]).toEqual([name, true, false, 1]);
        }
        const opened = await service.get(published, ctx);
        expect(opened.permissions).toEqual({ canEdit: false, canDelete: false, canPublish: false, canManageVersions: false });
        expect(opened.team).toEqual({ id: seed.teamA, name: 'Team A' });
        await expect(service.getOpenApiSpec(published, ctx)).resolves.toBeDefined();
        for (const read of ['get', 'getOpenApiSpec', 'listVersions', 'listEnvironments'] as const) {
          expect([read, await answer(service[read](draft, ctx))]).toEqual([read, '404']);
        }
      }
    });

    it('AC-10, AC-11: every change answers 403 for the published entry and 404 for the draft, and nothing changes', async () => {
      const before = await rows();
      for (const [who, ctx] of callers()) {
        for (const [entry, expected] of [['published', '403 FORBIDDEN_TEAM'], ['draft', '404']] as const) {
          for (const [change, run] of Object.entries(changes(ctx, entry))) {
            expect([who, entry, change, await answer(run())]).toEqual([who, entry, change, expected]);
          }
        }
        expect([who, await answer(service.restore(removed, ctx))]).toEqual([who, '403 FORBIDDEN_TEAM']);
      }
      expect(await rows()).toEqual(before);
    });

    it('an import with the slug of the closed draft does not tell its id', async () => {
      const error = await service.importFromFile(document('x'), { slug: 'draft' } as never, creator()).catch((e) => e);
      expect(error.status).toBe(409);
      expect(JSON.stringify(error.response)).not.toContain(draft);
    });
  });
});
