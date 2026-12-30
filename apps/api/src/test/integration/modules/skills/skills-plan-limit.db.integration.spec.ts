import { randomUUID } from 'node:crypto';
import { SkillRevisionStatus } from '@prisma/client';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { SkillLifecycleRepository } from '../../../../modules/skills/infrastructure/skill-lifecycle.repository.js';
import { SkillsRepository } from '../../../../modules/skills/infrastructure/skills.repository.js';
import { SkillsService } from '../../../../modules/skills/skills.service.js';
import { PrismaService, ProjectsDbSeed, cleanupProjectsTenant, describeDb, seedProjectsTenant } from '../projects/projects-db.harness.js';

/**
 * ALY-342 AC-08, AC-09, AC-17 and D-11 for skills on real PostgreSQL, with the real service and repositories. Needs the
 * disposable loopback *_oauth_test database; a skipped run is never evidence.
 */
// ciOnly
describeDb('plan limit of skills (ALY-342)', () => {
  let prisma: PrismaService;
  let skills: SkillsService;
  let seed: ProjectsDbSeed;
  let planId: string;

  const me = () => ({ userId: seed.owner, tenantId: seed.tenantId, teamId: seed.teamA, teamIds: [seed.teamA], permissions: [] }) as never;
  const text = (name: string) => `---\nname: ${name}\ndescription: "d"\n---\n\n# ${name}\n`;
  const create = (name = `s-${randomUUID().slice(0, 8)}`) =>
    skills.create(me(), { scope: 'personal', name, content: text(name), category: 'other' } as never) as Promise<{ id: string }>;
  const importFiles = (n: number) =>
    skills.importFromFile(me(), { files: Array.from({ length: n }, () => `f-${randomUUID().slice(0, 8)}`).map((name) => ({ path: `${name}.md`, content: text(name) })) } as never);
  /** An approved skill of the person, with a release from before the stored packages. */
  const createApproved = async () => {
    const skill = await prisma.skill.create({ data: { scope: 'personal', author_id: seed.owner, name: 'source', slug: `source-${randomUUID()}`, content: '# source' } });
    const release = await prisma.skillRevision.create({
      data: { skill_id: skill.id, revision_number: 1, name: 'source', content: '# source', category: 'other', content_digest: 'a'.repeat(64), created_by: seed.owner, status: SkillRevisionStatus.approved },
    });
    await prisma.skill.update({ where: { id: skill.id }, data: { approved_revision_id: release.id } });
    return { id: skill.id, release: release.id };
  };
  const fork = (sourceId: string, source_release_id: string) =>
    skills.fork(sourceId, me(), { scope: 'personal', source_release_id, name: `c-${randomUUID().slice(0, 8)}` } as never) as Promise<{ id: string }>;
  const setLimit = (limit_value: number) => prisma.planFeature.updateMany({ where: { plan_id: planId }, data: { limit_value } });
  const count = () => prisma.skill.count({ where: { author_id: seed.owner, is_active: true } });
  const refused = (details: object) => ({ status: 403, response: { code: 'PLAN_LIMIT_REACHED', details: { feature: 'max_skills', ...details } } });

  beforeAll(() => {
    prisma = new PrismaService();
    const lifecycle = new SkillLifecycleRepository(prisma);
    skills = new SkillsService(
      new SkillsRepository(prisma, lifecycle),
      lifecycle,
      undefined, undefined, undefined, undefined, undefined,
      new PlanLimitsService(prisma),
    );
  });

  beforeEach(async () => {
    jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    seed = await seedProjectsTenant(prisma);
    planId = (await prisma.plan.create({ data: { name: `skills ${seed.tenantId}`, type: 'free', plan_features: { create: { feature_name: 'max_skills', limit_value: 10 } } } })).id;
    await prisma.tenant.update({ where: { id: seed.tenantId }, data: { plan_id: planId } });
  });

  afterEach(async () => {
    const mine = { author_id: seed.owner };
    await prisma.skill.updateMany({ where: mine, data: { approved_revision_id: null, forked_from_id: null, forked_from_revision_id: null } });
    await prisma.skillRevisionArtifactFile.deleteMany({ where: { artifact: { revision: { skill: mine } } } });
    await prisma.skillRevisionArtifact.deleteMany({ where: { revision: { skill: mine } } });
    await prisma.skillRevision.deleteMany({ where: { skill: mine } });
    await prisma.skill.deleteMany({ where: mine });
    await prisma.auditLog.deleteMany({ where: { tenant_id: seed.tenantId } });
    await cleanupProjectsTenant(prisma, seed);
    await prisma.planFeature.deleteMany({ where: { plan_id: planId } });
    await prisma.plan.deleteMany({ where: { id: planId } });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await prisma?.$disconnect();
  });

  it('AC-08: at the limit creating, copying and importing are refused; editing works; the trash frees a place', async () => {
    const { id, release } = await createApproved();
    await setLimit(1);

    for (const attempt of [() => create(), () => fork(id, release), () => importFiles(1)]) {
      await expect(attempt()).rejects.toMatchObject(refused({ limit: 1, current: 1 }));
    }
    expect(await count()).toBe(1);

    await setLimit(2);
    const copy = await fork(id, release);
    await skills.update(copy.id, me(), { description: 'still editable at the limit' } as never);
    await expect(create()).rejects.toMatchObject(refused({ limit: 2, current: 2 }));
    await skills.trash(copy.id, me());
    await expect(create()).resolves.toMatchObject({ id: expect.any(String) });
  });

  it('AC-09: an import that does not fit is refused as a whole', async () => {
    await importFiles(8);

    await expect(importFiles(4)).rejects.toMatchObject(refused({ limit: 10, current: 8, requested: 4 }));
    expect(await count()).toBe(8);
    await importFiles(2);
    expect(await count()).toBe(10);
  });

  it('AC-17: of two creations, or two copies, for the last place exactly one works', async () => {
    const { id, release } = await createApproved();

    for (const [limit, attempt] of [[2, () => create()], [3, () => fork(id, release)]] as const) {
      await setLimit(limit);
      const answers = await Promise.allSettled([attempt(), attempt()]);
      expect(answers.map((a) => a.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(answers.find((a) => a.status === 'rejected')).toMatchObject({ reason: refused({ limit, current: limit }) });
    }
  });

  it('D-11: a copy waits for a change of the approval and then refuses the old release', async () => {
    const { id, release } = await createApproved();
    let copy: Promise<unknown> | undefined;

    await prisma.$transaction(async (tx) => {
      await tx.skillRevision.update({ where: { id: release }, data: { status: SkillRevisionStatus.revoked } });
      copy = fork(id, release).catch((error: unknown) => error);
      // the copy has read the release and now waits for this transaction
      for (let waiting = 0, tries = 0; waiting === 0 && tries < 500; tries += 1) {
        const [row] = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        waiting = row.n;
      }
      await tx.skill.update({ where: { id: id }, data: { approved_revision_id: null } });
    });

    expect(await copy).toMatchObject({ status: 409 });
    expect(await count()).toBe(1);
  });
});
