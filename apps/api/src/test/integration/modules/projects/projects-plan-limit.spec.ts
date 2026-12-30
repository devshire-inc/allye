import { TestingModule } from '@nestjs/testing';
import { ProjectsService } from '../../../../modules/projects/projects.service.js';
import { PLAN_FEATURES } from '../../../../common/plan-limits/plan-limits.constants.js';
import {
  PrismaService,
  ProjectsDbSeed,
  asUser,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from './projects-db.harness.js';

/**
 * ALY-238.6 (AC-13, AC-16, AC-18, BR-08, D-72): the max_projects limit on real PostgreSQL (CI/HML only,
 * skipped without OAUTH_DATABASE_URL). The first case has a plan without rows, so the built-in Free limit (3,
 * ALY-342 AC-14) applies; the others have the 5 projects of "Free (alpha)"; the unlimited case moves the tenant to a plan whose max_projects limit is NULL.
 */
describeDb('Projects plan limit on PostgreSQL (ALY-238.6)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let projects: ProjectsService;
  let seed: ProjectsDbSeed;
  let originalPlanId: string;
  let planWithoutRowsId: string;
  let unlimitedPlanId: string | undefined;
  let counter = 0;

  const ctx = () => asUser(seed, seed.owner, seed.teamA);
  const suffix = () => seed.tenantId.replace(/[^A-Z0-9]/gi, '').toUpperCase();

  async function createOne() {
    counter += 1;
    // Keys are 2-10 chars; the tenant suffix keeps them unique across runs.
    return projects.create(ctx(), { name: `Limit ${counter}`, key: `L${counter}${suffix()}`.slice(0, 8) });
  }

  async function fillToFive() {
    const created = [];
    for (let i = 0; i < 5; i += 1) created.push(await createOne());
    return created;
  }

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    projects = moduleRef.get(ProjectsService);
    seed = await seedProjectsTenant(prisma);
    planWithoutRowsId = (await prisma.tenant.findUniqueOrThrow({ where: { id: seed.tenantId }, select: { plan_id: true } })).plan_id;
    originalPlanId = (await prisma.plan.create({ data: { name: `projects-plan-limit-five ${seed.tenantId}`, type: 'free' } })).id;
    await prisma.planFeature.create({ data: { plan_id: originalPlanId, feature_name: PLAN_FEATURES.MAX_PROJECTS, limit_value: 5 } });
    await prisma.tenant.update({ where: { id: seed.tenantId }, data: { plan_id: originalPlanId } });
  }, 120_000);

  afterEach(async () => {
    await prisma.project.deleteMany({ where: { tenant_id: seed.tenantId } });
    await prisma.tenant.update({ where: { id: seed.tenantId }, data: { plan_id: originalPlanId } });
  });

  afterAll(async () => {
    await cleanupProjectsTenant(prisma, seed);
    await prisma.planFeature.deleteMany({ where: { plan_id: originalPlanId } });
    await prisma.plan.deleteMany({ where: { id: originalPlanId } });
    if (unlimitedPlanId) {
      await prisma.planFeature.deleteMany({ where: { plan_id: unlimitedPlanId } });
      await prisma.plan.deleteMany({ where: { id: unlimitedPlanId } });
    }
    await moduleRef?.close();
  });

  it('refuses the 4th active project of a new account (ALY-342 AC-14)', async () => {
    await prisma.tenant.update({ where: { id: seed.tenantId }, data: { plan_id: planWithoutRowsId } });
    for (let i = 0; i < 3; i += 1) await createOne();
    await expect(createOne()).rejects.toMatchObject({ status: 403, response: { details: { limit: 3, current: 3 } } });
  });

  it('refuses the 6th active project with PLAN_LIMIT_REACHED and persists nothing', async () => {
    await fillToFive();
    await expect(createOne()).rejects.toMatchObject({
      status: 403,
      response: { code: 'PLAN_LIMIT_REACHED', details: { feature: PLAN_FEATURES.MAX_PROJECTS, limit: 5, current: 5 } },
    });
    expect(await prisma.project.count({ where: { tenant_id: seed.tenantId } })).toBe(5);
  });

  it('does not count archived projects: archiving frees a slot (AC-18, D-72)', async () => {
    const [first] = await fillToFive();
    await projects.archive(ctx(), first.key);
    const sixth = await createOne();
    expect(sixth.status).toBe('active');
  });

  it('refuses unarchiving at the limit and keeps the project archived', async () => {
    const [first] = await fillToFive();
    await projects.archive(ctx(), first.key);
    await createOne(); // back to 5 active
    await expect(projects.unarchive(ctx(), first.key)).rejects.toMatchObject({ status: 403 });
    const row = await prisma.project.findFirstOrThrow({ where: { tenant_id: seed.tenantId, key: first.key } });
    expect(row.status).toBe('archived');
  });

  it('unarchives under the limit', async () => {
    const [first] = await fillToFive();
    await projects.archive(ctx(), first.key);
    const back = await projects.unarchive(ctx(), first.key);
    expect(back.status).toBe('active');
  });

  it('allows more than 5 on a plan with a NULL max_projects limit (AC-16)', async () => {
    const plan = await prisma.plan.upsert({
      where: { name: 'projects-plan-limit-unlimited' },
      update: {},
      create: { name: 'projects-plan-limit-unlimited', type: 'enterprise' },
    });
    unlimitedPlanId = plan.id;
    await prisma.planFeature.upsert({
      where: { plan_id_feature_name: { plan_id: plan.id, feature_name: PLAN_FEATURES.MAX_PROJECTS } },
      update: { limit_value: null, is_enabled: true },
      create: { plan_id: plan.id, feature_name: PLAN_FEATURES.MAX_PROJECTS, limit_value: null },
    });
    await prisma.tenant.update({ where: { id: seed.tenantId }, data: { plan_id: plan.id } });
    await fillToFive();
    const sixth = await createOne();
    expect(sixth.status).toBe('active');
  });
});
