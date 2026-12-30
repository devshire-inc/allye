import { randomUUID } from 'node:crypto';
import { TestingModule } from '@nestjs/testing';
import { PlanUsageRepository } from '../../../../common/plan-limits/plan-usage.repository.js';
import {
  PrismaService,
  ProjectsDbSeed,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from '../projects/projects-db.harness.js';

jest.setTimeout(120_000);

/**
 * ALY-238.5 AC-12 / BR-07 on real PostgreSQL (skipped locally without OAUTH_DATABASE_URL): the real
 * query of the files total (ALY-342 D-06), on isolated synthetic tenants. The files belong to one open project each.
 */
describeDb('the files total of project files on PostgreSQL (ALY-238.5 AC-12)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  const projectOf = new Map<string, string>();
  const used = (s: ProjectsDbSeed) => new PlanUsageRepository().count(prisma, 'storage_mb', s.tenantId);
  let seed: ProjectsDbSeed;
  let other: ProjectsDbSeed;
  let seq = 0;

  const row = (s: ProjectsDbSeed, storagePath: string, sizeBytes: number, createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, seq++))) =>
    prisma.attachment.create({
      data: {
        tenant_id: s.tenantId,
        team_id: s.teamA,
        entity_type: 'project',
        entity_id: projectOf.get(s.tenantId)!,
        storage_path: storagePath,
        filename: 'f.png',
        mime_type: 'image/png',
        size_bytes: sizeBytes,
        created_by: s.owner,
        created_at: createdAt,
      },
    });

  const clear = async () => {
    await prisma.attachment.deleteMany({ where: { tenant_id: { in: [seed.tenantId, other.tenantId] } } });
  };

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    seed = await seedProjectsTenant(prisma);
    other = await seedProjectsTenant(prisma);
    for (const s of [seed, other]) {
      const project = await prisma.project.create({ data: { tenant_id: s.tenantId, team_id: s.teamA, name: 'Files', key: randomUUID().slice(0, 8), created_by: s.owner } });
      projectOf.set(s.tenantId, project.id);
    }
  });

  afterEach(async () => {
    await clear();
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.attachment.deleteMany({ where: { tenant_id: { in: [seed?.tenantId, other?.tenantId].filter(Boolean) as string[] } } });
      await cleanupProjectsTenant(prisma, seed);
      await cleanupProjectsTenant(prisma, other);
    }
    await moduleRef?.close();
  });

  it('returns 0 for a tenant without attachments', async () => {
    await expect(used(seed)).resolves.toBe(0);
  });

  it('counts two rows with the same storage_path once, using the newest row (created_at, then id)', async () => {
    const path = `${seed.tenantId}/task/shared/a.png`;
    await row(seed, path, 111, new Date('2026-01-01T00:00:00Z'));
    await row(seed, path, 777, new Date('2026-01-02T00:00:00Z'));
    await expect(used(seed)).resolves.toBe(777);
  });

  it('breaks a created_at tie deterministically by id', async () => {
    const path = `${seed.tenantId}/task/shared/tie.png`;
    const at = new Date('2026-02-01T00:00:00Z');
    const a = await row(seed, path, 10, at);
    const b = await row(seed, path, 20, at);
    const winner = [a, b].sort((x, y) => (x.id < y.id ? 1 : -1))[0];
    await expect(used(seed)).resolves.toBe(winner.size_bytes);
  });

  it('counts different paths with the same size_bytes both (no SUM(DISTINCT size))', async () => {
    await row(seed, `${seed.tenantId}/task/x/a.png`, 500);
    await row(seed, `${seed.tenantId}/task/x/b.png`, 500);
    await expect(used(seed)).resolves.toBe(1000);
  });

  it("excludes another tenant's rows, including the same path string", async () => {
    const path = `${seed.tenantId}/task/x/same.png`;
    await row(seed, path, 300);
    await row(other, path, 9_000);
    await row(other, `${other.tenantId}/task/x/o.png`, 5_000);
    await expect(used(seed)).resolves.toBe(300);
    await expect(used(other)).resolves.toBe(14_000);
  });

  it('sums above 2^31 bytes without overflow (bigint)', async () => {
    await row(seed, `${seed.tenantId}/task/x/big1.png`, 2_000_000_000);
    await row(seed, `${seed.tenantId}/task/x/big2.png`, 2_000_000_000);
    await expect(used(seed)).resolves.toBe(4_000_000_000);
  });
});
