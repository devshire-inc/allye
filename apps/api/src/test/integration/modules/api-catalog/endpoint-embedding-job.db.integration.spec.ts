import { EndpointEmbeddingJob } from '../../../../modules/api-catalog/endpoint-embedding.job.js';
import { ApiCatalogRepository } from '../../../../modules/api-catalog/infrastructure/api-catalog.repository.js';
import { TenantEmbeddingCapHttpException } from '../../../../modules/llm/infrastructure/ai-budget.js';
import { PrismaService, ProjectsDbSeed, cleanupProjectsTenant, describeDb, seedProjectsTenant } from '../projects/projects-db.harness.js';

/**
 * ALY-377 BR-06 on real PostgreSQL: which endpoints the daily job takes, and that two runs never take the same one.
 * Only the embedding provider is stood in. Other suites share the database, so every check is limited to the own seed.
 */
// ciOnly
describeDb('the daily job embeds the endpoints an import left without an embedding (ALY-377)', () => {
  let prisma: PrismaService;
  let seed: ProjectsDbSeed;
  let version: Record<'open' | 'deleted' | 'deletedTeam', string>;
  const VECTOR = Array.from({ length: 768 }, () => 0.5);
  const calls: Array<{ texts: string[]; opts: unknown }> = [];
  let refuse = false;
  let catalog: ApiCatalogRepository;

  const addRow = async (versionId: string, path: string, ageHours = 2) =>
    (await prisma.apiEndpointEmbedding.create({
      data: { version_id: versionId, path, method: 'get', summary: 'zxq', tags: ['t'], operation_id: 'op', created_at: new Date(Date.now() - ageHours * 3_600_000) },
    })).id;
  const pendingPaths = async () =>
    (await prisma.$queryRaw<Array<{ path: string }>>`
      SELECT e.path FROM api_endpoint_embeddings e JOIN api_versions v ON v.id = e.version_id JOIN api_specifications s ON s.id = v.specification_id
       WHERE s.tenant_id = ${seed.tenantId} AND e.embedding IS NULL ORDER BY e.path`).map((r) => r.path);
  /** A run over this organization only. */
  const run = () => {
    const own = Object.assign(Object.create(catalog) as ApiCatalogRepository, {
      listTenantsWithPendingEmbeddings: async () => (await catalog.listTenantsWithPendingEmbeddings()).filter((id) => id === seed.tenantId),
    });
    return new EndpointEmbeddingJob(own).run();
  };

  beforeAll(async () => {
    prisma = new PrismaService();
    await prisma.$connect();
    seed = await seedProjectsTenant(prisma);
    catalog = new ApiCatalogRepository(prisma, {
      activeVersion: 'v1',
      batchGenerateEmbeddings: async (texts: string[], _task: string, opts: unknown) => {
        calls.push({ texts, opts });
        if (refuse) throw new TenantEmbeddingCapHttpException(new Date());
        return texts.map(() => ({ embedding: VECTOR, model: 'test-model', dimensions: 768 }));
      },
      batchGenerateEmbeddingsV2Preflip: async () => null,
      formatEmbeddingForPg: (v: number[]) => JSON.stringify(v),
      recordV2WriteFailure: () => undefined,
    } as never);
    const entry = async (slug: string, team_id: string, deleted_at: Date | null = null) => {
      const spec = await prisma.apiSpecification.create({
        data: { tenant_id: seed.tenantId, team_id, slug, title: slug, original_title: slug, deleted_at, created_by: seed.owner },
      });
      return (await prisma.apiVersion.create({
        data: { specification_id: spec.id, version: '1.0.0', openapi_spec: {}, openapi_version: 'v3_0', created_by: seed.owner },
      })).id;
    };
    version = { open: await entry('open', seed.teamA), deleted: await entry('deleted', seed.teamA, new Date()), deletedTeam: await entry('deleted-team', seed.teamB) };
    await prisma.team.update({ where: { id: seed.teamB }, data: { deleted_at: new Date() } });
  });

  afterAll(async () => {
    if (!prisma) return;
    if (seed) {
      await prisma.apiSpecification.deleteMany({ where: { tenant_id: seed.tenantId } });
      await cleanupProjectsTenant(prisma, seed);
    }
    await prisma.$disconnect();
  });

  it('a refused batch stays pending and is not asked again in the same half day; the next day it is embedded', async () => {
    await addRow(version.open, '/old');
    await addRow(version.open, '/new', 0); // a running import embeds its own rows
    await addRow(version.deleted, '/deleted');
    await addRow(version.deletedTeam, '/deleted-team');

    refuse = true;
    await expect(run()).resolves.toEqual({ organizations: 1, embedded: 0, deferred: 1, failed: 0 });
    refuse = false;
    await expect(run()).resolves.toMatchObject({ organizations: 0 });
    expect(await pendingPaths()).toEqual(['/deleted', '/deleted-team', '/new', '/old']);

    await prisma.$executeRaw`UPDATE api_endpoint_embeddings SET embedded_at = embedded_at - interval '23 hours' WHERE version_id = ${version.open} AND path = '/old'`;
    await expect(run()).resolves.toEqual({ organizations: 1, embedded: 1, deferred: 0, failed: 0 });
    expect(await pendingPaths()).toEqual(['/deleted', '/deleted-team', '/new']);
    expect(calls.at(-1)).toEqual({
      texts: ['GET /old\nzxq\nTags: t\nOperation: op'],
      opts: { context: { tenantId: seed.tenantId, background: true } },
    });
  });

  it('two claims at once never take the same endpoint', async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 30; i += 1) ids.add(await addRow(version.open, `/many/${i}`));
    const claims = await Promise.all(Array.from({ length: 5 }, () => catalog.claimPendingEmbeddings(seed.tenantId, 20)));
    const taken = claims.flat().map((row) => row.id);
    expect(new Set(taken).size).toBe(taken.length);
    expect(taken.length).toBeGreaterThanOrEqual(20);
    expect(taken.every((id) => ids.has(id))).toBe(true);
  });
});
