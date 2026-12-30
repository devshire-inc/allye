import { randomUUID } from 'node:crypto';
import { TestingModule } from '@nestjs/testing';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { PlanUsageRepository } from '../../../../common/plan-limits/plan-usage.repository.js';
import { KbAttachmentQuota } from '../../../../modules/kb/attachments/attachment-quota.js';
import { KbAttachmentsRepository } from '../../../../modules/kb/attachments/attachments.repository.js';
import { KbAttachmentsService } from '../../../../modules/kb/attachments/attachments.service.js';
import { KbPageResolver } from '../../../../modules/kb/pages/kb-page-resolver.js';
import { KbPagesRepository } from '../../../../modules/kb/pages/kb-pages.repository.js';
import type { KbPrincipal } from '../../../../modules/kb/policy/kb-policy.types.js';
import { StorageRepository } from '../../../../modules/storage/storage.repository.js';
import { StorageService } from '../../../../modules/storage/storage.service.js';
import { FakeStorage } from '../../../unit/modules/kb/attachments/fakes.js';
import { png } from '../../../unit/modules/kb/attachments/fixtures.js';
import { PrismaService, ProjectsDbSeed, cleanupProjectsTenant, createProjectsDbModule, describeDb, seedProjectsTenant } from '../projects/projects-db.harness.js';

const bucket = { info: jest.fn(), download: jest.fn(), remove: jest.fn(), createSignedUploadUrl: jest.fn() };
jest.mock('@supabase/supabase-js', () => ({ createClient: jest.fn(() => ({ storage: { from: () => bucket } })) }));

const MB = 1024 * 1024;

/**
 * ALY-342 AC-12 and AC-17 for files, on real PostgreSQL: one total for project files and knowledge base files, with the
 * real services. Only the object storage is a fake. Needs the disposable loopback *_oauth_test database.
 */
// ciOnly
describeDb('one files total for projects and the knowledge base (ALY-342)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let files: StorageService;
  let kbFiles: KbAttachmentsService;
  let seed: ProjectsDbSeed;
  let planId: string;
  let project: string;
  let page: string;
  const kbFilesOn = (mode: 'cloud' | 'self_hosted') => {
    const repo = new KbAttachmentsRepository(prisma);
    return new KbAttachmentsService(
      new KbPageResolver(new KbPagesRepository(prisma)),
      repo,
      new KbAttachmentQuota(repo, undefined, new PlanLimitsService(prisma, mode)),
      new FakeStorage({ events: [], inTx: false }),
    );
  };
  const image = png();

  const seedProjectFile = (size_bytes: number) =>
    prisma.attachment.create({
      data: { tenant_id: seed.tenantId, team_id: seed.teamA, entity_type: 'project', entity_id: project, storage_path: randomUUID(), filename: 'f', mime_type: 'image/png', size_bytes, created_by: seed.owner },
    });
  const seedKbFile = (size_bytes: number, to = page) =>
    prisma.kbAttachment.create({
      data: { tenant_id: seed.tenantId, page_id: to, storage_key: randomUUID(), filename: 'f', mime_type: 'image/png', size_bytes, sha256: 'a'.repeat(64), status: 'ready', created_by: seed.owner },
    });
  /** A new team with a project and a page in the project's knowledge base space. */
  const newTeamWithPage = async () => {
    const team = (await prisma.team.create({ data: { tenant_id: seed.tenantId, name: randomUUID(), prefix: randomUUID().slice(0, 8) } })).id;
    const inTeam = (await prisma.project.create({ data: { tenant_id: seed.tenantId, team_id: team, name: 'P', key: randomUUID().slice(0, 8), created_by: seed.owner } })).id;
    const space = await prisma.kbSpace.create({ data: { tenant_id: seed.tenantId, kind: 'project', project_id: inTeam } });
    const to = (await prisma.kbPage.create({ data: { tenant_id: seed.tenantId, space_id: space.id, position: 'a0', short_id: randomUUID().slice(0, 10), title: 'p', created_by: seed.owner, updated_by: seed.owner } })).id;
    return { team, to };
  };
  /** Registers an uploaded image; returns its path so the test can see if the object was removed. */
  const addProjectFile = (path = `${seed.tenantId}/project/${project}/${randomUUID()}.png`) => ({
    path,
    done: files.createAttachment(
      { tenantId: seed.tenantId, userId: seed.owner, teamId: seed.teamA, teamIds: [seed.teamA], source: 'web' } as never,
      { entityType: 'project', entityId: project, storagePath: path, filename: 'a.png', mimeType: 'image/png', sizeBytes: 1 } as never,
    ),
  });
  const signProjectFile = (sizeBytes: number) =>
    files.createSignedUploadUrl(
      { tenantId: seed.tenantId, userId: seed.owner, teamId: seed.teamA, teamIds: [seed.teamA], source: 'web' } as never,
      { entityType: 'project', entityId: project, mimeType: 'image/png', sizeBytes } as never,
    );
  const addKbFile = (size_bytes: number, { to = page, team = seed.teamA, service = kbFiles } = {}) => {
    const userId = seed.owner;
    const principal: KbPrincipal = { userId, tenantId: seed.tenantId, teamIds: [team], permissions: new Set(['documentation_items:manage', 'projects:update']), active: true };
    return service.requestUpload({ tenantId: seed.tenantId, userId }, async () => principal, to, { filename: 'a.txt', mime_type: 'text/plain', size_bytes });
  };
  /** Holds the plan lock until both creations wait for it, so they meet for certain. */
  const together = async (...creations: Array<() => Promise<unknown>>) => {
    let answers: Promise<PromiseSettledResult<unknown>[]> | undefined;
    await prisma.$transaction(async (tx) => {
      await new PlanUsageRepository().lock(tx, seed.tenantId, 'storage_mb');
      answers = Promise.allSettled(creations.map((create) => create()));
      let waiting = 0;
      for (let tries = 0; waiting < creations.length && tries < 150; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const [row] = await tx.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
        waiting = row.n;
      }
      expect(waiting).toBe(creations.length);
    });
    return answers!;
  };
  const refused = (current: number) => ({ status: 403, response: { code: 'PLAN_LIMIT_REACHED', details: { feature: 'storage_mb', limit: 500, current } } });

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    const limits = new PlanLimitsService(prisma);
    const access = { resolveTargetProject: async () => ({ id: project, team_id: seed.teamA }), assertCanWrite: async () => undefined };
    files = new StorageService({ get: () => 'https://storage.invalid' } as never, new StorageRepository(prisma), access as never, limits);
    kbFiles = kbFilesOn('cloud');
  }, 120_000);

  beforeEach(async () => {
    jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    bucket.info.mockResolvedValue({ data: { size: image.length, contentType: 'image/png' }, error: null });
    bucket.download.mockImplementation(async () => ({ data: new Blob([new Uint8Array(image)]), error: null }));
    bucket.remove.mockReset().mockResolvedValue({ error: null });
    bucket.createSignedUploadUrl.mockReset().mockResolvedValue({ data: { signedUrl: 's', token: 't' }, error: null });
    seed = await seedProjectsTenant(prisma);
    planId = (await prisma.plan.create({ data: { name: `files ${seed.tenantId}`, type: 'free', plan_features: { create: { feature_name: 'storage_mb', limit_value: 500 } } } })).id;
    await prisma.tenant.update({ where: { id: seed.tenantId }, data: { plan_id: planId } });
    project = (await prisma.project.create({ data: { tenant_id: seed.tenantId, team_id: seed.teamA, name: 'P', key: randomUUID().slice(0, 8), created_by: seed.owner } })).id;
    const space = await prisma.kbSpace.create({ data: { tenant_id: seed.tenantId, kind: 'company' } });
    page = (await prisma.kbPage.create({ data: { tenant_id: seed.tenantId, space_id: space.id, position: 'a0', short_id: randomUUID().slice(0, 10), title: 'p', created_by: seed.owner, updated_by: seed.owner } })).id;
  });

  afterEach(async () => {
    const mine = { where: { tenant_id: seed.tenantId } };
    await prisma.kbAttachment.deleteMany(mine);
    await prisma.kbPage.deleteMany(mine);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany(mine);
    });
    await prisma.attachment.deleteMany(mine);
    await cleanupProjectsTenant(prisma, seed);
    await prisma.planFeature.deleteMany({ where: { plan_id: planId } });
    await prisma.plan.deleteMany({ where: { id: planId } });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await moduleRef?.close();
  });

  it('AC-12: 300 MB in projects and 190 MB in the knowledge base leave no room for 20 MB in either place', async () => {
    await seedProjectFile(300 * MB);
    await seedKbFile(190 * MB);

    // one file is at most 10 MB in a project, so the project side is tested with 5 MB of room
    await expect(addKbFile(20 * MB)).rejects.toMatchObject(refused(490));
    await seedKbFile(5 * MB);
    await expect(signProjectFile(10 * MB)).rejects.toMatchObject(refused(495));
    expect(bucket.createSignedUploadUrl).not.toHaveBeenCalled();
    expect(await prisma.kbAttachment.count({ where: { tenant_id: seed.tenantId, status: 'pending' } })).toBe(0);
    await expect(addKbFile(5 * MB)).resolves.toMatchObject({ attachment_id: expect.any(String) });
  });

  it('AC-12: a refused project file leaves no row and its uploaded object is removed; a file already registered is kept', async () => {
    await seedKbFile(500 * MB - image.length);
    const fits = addProjectFile();
    await fits.done;

    const refusedFile = addProjectFile();
    await expect(refusedFile.done).rejects.toMatchObject(refused(500));
    expect(bucket.remove).toHaveBeenCalledWith([refusedFile.path]);
    expect(await prisma.attachment.count({ where: { tenant_id: seed.tenantId } })).toBe(1);

    bucket.remove.mockClear();
    await expect(addProjectFile(fits.path).done).rejects.toMatchObject({ status: 400 });
    expect(bucket.remove).not.toHaveBeenCalled();
  });

  it('AC-17: of a project file and a knowledge base file for the last place exactly one works', async () => {
    await seedProjectFile(500 * MB - image.length);
    const answers = await together(() => addProjectFile().done, () => addKbFile(image.length));

    expect(answers.map((a) => a.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(answers.find((a) => a.status === 'rejected')).toMatchObject({ reason: refused(500) });
  });

  // S-07: files of a closed space leave the plan's total at once, but stay stored until the purge
  it('a deleted team gives its room back only up to a safety ceiling of everything that is stored', async () => {
    const GB = 1024 * MB;
    const gone = await newTeamWithPage();
    for (const size of [1.9 * GB, 1.9 * GB, 1.2 * GB - 10 * MB]) await seedKbFile(Math.round(size), gone.to);
    await prisma.team.update({ where: { id: gone.team }, data: { deleted_at: new Date() } });
    const next = await newTeamWithPage();

    // 10 MB are left under the ceiling of 5 GB; the plan alone would allow 500 MB
    await addKbFile(6 * MB, next);
    await expect(addKbFile(6 * MB, next)).rejects.toMatchObject({ response: { code: 'KB_LIMIT_EXCEEDED', details: { limit: 'tenant_attachment_storage' } } });
    await expect(addKbFile(6 * MB)).rejects.toMatchObject({ response: { code: 'KB_LIMIT_EXCEEDED' } });

    // an own server has none; a plan without a files limit has none; a larger plan has three times its limit
    await addKbFile(6 * MB, { ...next, service: kbFilesOn('self_hosted') });
    const filesLimit = (limit_value: number | null) => prisma.planFeature.updateMany({ where: { plan_id: planId }, data: { limit_value } });
    await filesLimit(null);
    await addKbFile(6 * MB, next);
    await filesLimit(2048);
    await addKbFile(6 * MB, next);
  });
});
