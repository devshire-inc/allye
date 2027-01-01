import { randomUUID } from 'node:crypto';
import { TestingModule } from '@nestjs/testing';
import { loadIdentityContext } from '../../../access/identity/identity-context.js';
import { PatService } from '../../../access/pat/pat.service.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { PlanLimitsService } from '../../../common/plan-limits/plan-limits.service.js';
import { ProjectsService } from '../../../modules/projects/projects.service.js';
import { ProjectsRequestContext } from '../../../modules/projects/shared/projects-request-context.js';
import { TeamsRepository } from '../../../modules/teams/infrastructure/teams.repository.js';
import { TeamsService } from '../../../modules/teams/teams.service.js';
import {
  PrismaService,
  ProjectsDbSeed,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from '../modules/projects/projects-db.harness.js';

/**
 * ALY-342 AC-17 for teams, projects and tokens, and ALY-361 AC-13, on real PostgreSQL with the real services. Needs the disposable
 * loopback *_oauth_test database; a skipped run is never evidence.
 */
// ciOnly
// The access tokens of this file have no scopes, like the ones from before scopes existed.
Object.assign(process.env, { PAT_REQUIRE_SCOPES: 'false', PAT_LEGACY_FULL_ACCESS_UNTIL: '2999-01-01T00:00:00Z' });

describeDb('plan limits of teams, projects and access tokens (ALY-342)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let projects: ProjectsService;
  let teams: TeamsService;
  let pats: PatService;
  let seed: ProjectsDbSeed;
  let planId: string;

  const limit = (feature_name: string, limit_value: number) =>
    prisma.planFeature.upsert({
      where: { plan_id_feature_name: { plan_id: planId, feature_name } },
      update: { limit_value },
      create: { plan_id: planId, feature_name, limit_value },
    });
  const createTeam = () => teams.create(seed.tenantId, { name: `T ${randomUUID()}`, prefix: randomUUID().slice(0, 8).toUpperCase() }, seed.owner);
  /** The owner as the next request sees them: the teams come from the real sign-in read. */
  const owner = async (): Promise<ProjectsRequestContext> => {
    const { teamIds } = await loadIdentityContext(prisma, seed.owner, { tenantId: seed.tenantId, sessionStart: undefined });
    return { tenantId: seed.tenantId, userId: seed.owner, teamId: null, teamIds, source: 'web' } as ProjectsRequestContext;
  };
  const createProject = async (team_id: string) =>
    projects.create(await owner(), { name: `P ${randomUUID()}`, key: `P${randomUUID().replace(/-/g, '').slice(0, 9)}`.toUpperCase(), team_id });
  /** Two creations at the same moment: exactly one works, the other gets the refusal. */
  const race = async (create: () => Promise<unknown>, details: object) => {
    const answers = await Promise.allSettled([create(), create()]);
    expect(answers.map((a) => a.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = answers.find((a) => a.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ status: 403, response: { code: 'PLAN_LIMIT_REACHED', details } });
  };

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    projects = moduleRef.get(ProjectsService);
    const limits = new PlanLimitsService(prisma);
    teams = new TeamsService(new TeamsRepository(prisma), {} as never, limits);
    pats = new PatService(prisma, limits);
  }, 120_000);

  beforeEach(async () => {
    jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    seed = await seedProjectsTenant(prisma);
    planId = (await prisma.plan.create({ data: { name: `plan-limit ${seed.tenantId}`, type: 'free' } })).id;
    await prisma.tenant.update({ where: { id: seed.tenantId }, data: { plan_id: planId } });
  });

  afterEach(async () => {
    await prisma.authPat.deleteMany({ where: { tenant_id: seed.tenantId } });
    await cleanupProjectsTenant(prisma, seed);
    await prisma.planFeature.deleteMany({ where: { plan_id: planId } });
    await prisma.plan.deleteMany({ where: { id: planId } });
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await moduleRef?.close();
  });

  it('AC-17: the last place of teams, projects and tokens goes to exactly one of two', async () => {
    await limit('max_teams', 3); // the seed has two
    await race(createTeam, { feature: 'max_teams', limit: 3, current: 3 });

    await limit('max_projects', 1);
    await race(() => createProject(seed.teamA), { feature: 'max_projects', limit: 1, current: 1 });

    await limit('max_pats', 1);
    await race(() => pats.create(seed.owner, seed.tenantId, { name: randomUUID() } as never), { feature: 'max_pats', limit: 1, current: 1 });
    // per person: a colleague still has the whole amount
    await pats.create(seed.reviewer, seed.tenantId, { name: 'mine' } as never);
  });

  it('ALY-361 AC-13: the projects of a deleted team give their places back', async () => {
    await limit('max_teams', 1);
    await limit('max_projects', 3);
    await prisma.teamMember.deleteMany({ where: { team_id: seed.teamB } });
    await prisma.team.delete({ where: { id: seed.teamB } });
    for (let made = 0; made < 3; made += 1) await createProject(seed.teamA);
    await expect(createProject(seed.teamA)).rejects.toMatchObject({ response: { details: { feature: 'max_projects', limit: 3, current: 3 } } });

    await teams.delete(seed.tenantId, seed.teamA);
    const team = await createTeam();
    const created = await createProject(team.id);

    expect(created).toMatchObject({ status: 'active' });
    expect((await projects.list(await owner(), {} as never)).items.map((p) => p.id)).toEqual([created.id]);
  });
});
