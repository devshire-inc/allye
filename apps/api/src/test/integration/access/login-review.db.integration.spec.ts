import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../database/prisma.service.js';
import { ApiCatalogRepository } from '../../../modules/api-catalog/infrastructure/api-catalog.repository.js';
import { TeamsRepository } from '../../../modules/teams/infrastructure/teams.repository.js';
import { describeDb } from '../modules/projects/projects-db.harness.js';

/**
 * Sign-in review on real PostgreSQL, with two companies: an id of one company's API must do nothing through an
 * API of the other. Needs the disposable loopback *_oauth_test database (`node scripts/oauth-v2/database.cjs prepare`).
 */
// ciOnly
describeDb('API catalog ids stay inside their API, on PostgreSQL', () => {
  const prisma = new PrismaService();
  const repository = new ApiCatalogRepository(prisma, {} as never);
  const tenantIds: string[] = [];
  const userIds: string[] = [];
  let planId: string;
  type Api = { id: string; version: string; environments: string[] };
  let ours: Api;
  let theirs: Api;

  async function company(): Promise<Api> {
    const userId = randomUUID();
    userIds.push(userId);
    await prisma.user.create({ data: { id: userId, email: `review-${userId}@example.invalid`, name: 'Review', type: 'enterprise' } });
    const tenantId = randomUUID();
    tenantIds.push(tenantId);
    await prisma.tenant.create({ data: { id: tenantId, user_id: userId, name: 'Review', type: 'enterprise', plan_id: planId } });
    const team = await prisma.team.create({ data: { tenant_id: tenantId, name: `Team ${tenantId}`, prefix: tenantId.slice(0, 4) } });
    const api = await prisma.apiSpecification.create({
      data: { tenant_id: tenantId, team_id: team.id, slug: `api-${tenantId}`, title: 'API', original_title: 'API', created_by: userId },
    });
    const version = await prisma.apiVersion.create({
      data: { specification_id: api.id, version: '1', openapi_spec: { owner: tenantId }, openapi_version: 'v3_0', created_by: userId },
    });
    const environments: string[] = [];
    for (const position of [0, 1]) {
      const environment = await prisma.apiEnvironment.create({
        data: { specification_id: api.id, name: `env-${position}`, base_url: 'https://example.invalid', position },
      });
      environments.push(environment.id);
    }
    return { id: api.id, version: version.id, environments };
  }

  const positions = async (api: Api) =>
    (await prisma.apiEnvironment.findMany({ where: { specification_id: api.id }, orderBy: { name: 'asc' } })).map((e) => e.position);

  beforeAll(async () => {
    await prisma.$connect();
    planId = (await prisma.plan.create({ data: { name: `Review plan ${randomUUID()}`, type: 'free' } })).id;
    ours = await company();
    theirs = await company();
  }, 60_000);

  afterAll(async () => {
    await prisma.teamMember.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.apiSpecification.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.team.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.plan.delete({ where: { id: planId } });
    await prisma.$disconnect();
  }, 60_000);

  it('the version id of another company finds nothing', async () => {
    expect(await repository.getOpenApiSpec(ours.id, theirs.version)).toBeNull();
    expect(await repository.getOpenApiSpec(ours.id, ours.version)).toMatchObject({ id: ours.version });
  });

  it.each<[string, () => string[]]>([
    ['only ids of another company', () => [theirs.environments[1], theirs.environments[0]]],
    ['own ids mixed with one of another company', () => [ours.environments[1], ours.environments[0], theirs.environments[0]]],
    ['an id nobody has', () => [ours.environments[1], randomUUID()]],
  ])('%s are refused and nothing moves', async (_name, ids) => {
    await expect(repository.reorderEnvironments(ours.id, ids())).rejects.toMatchObject({ status: 404 });

    expect(await positions(ours)).toEqual([0, 1]);
    expect(await positions(theirs)).toEqual([0, 1]);
  });

  it('the own order still changes', async () => {
    await repository.reorderEnvironments(ours.id, [ours.environments[1], ours.environments[0]]);

    expect(await positions(ours)).toEqual([1, 0]);
  });

  it('ALY-310 AC-07: the creator of a team is a member of it, and an unknown creator leaves no team behind', async () => {
    const teams = new TeamsRepository(prisma);
    const team = await teams.create(tenantIds[0], { name: 'Created', prefix: 'CRE' }, userIds[0]);
    expect(await prisma.teamMember.findMany({ where: { team_id: team.id }, select: { user_id: true, role: true } })).toEqual([
      { user_id: userIds[0], role: 'member' },
    ]);

    await expect(teams.create(tenantIds[0], { name: 'Lost', prefix: 'LOS' }, randomUUID())).rejects.toThrow();
    expect(await prisma.team.count({ where: { tenant_id: tenantIds[0], name: 'Lost' } })).toBe(0);
  });
});
