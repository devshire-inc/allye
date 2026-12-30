import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PLAN_FEATURES, type PlanFeatureName } from '../../../common/plan-limits/plan-limits.constants.js';
import { answerPlanBusy, PlanLimitsService } from '../../../common/plan-limits/plan-limits.service.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { cleanupHookSeeds, createHookSeedTracker, describeDb, seedUserTenantMembership } from '../access/hook-credentials-db.harness.js';

/**
 * ALY-342 AC-01, AC-07, AC-13, AC-16, BR-04 to BR-12, BR-14 on real PostgreSQL: what counts, for each limit, and
 * the guard. Needs the disposable loopback *_oauth_test database; a skipped run is never evidence.
 */
const MB = 1048576;
const now = new Date();

// ciOnly
describeDb('plan usage and the plan guard (ALY-342)', () => {
  const prisma = new PrismaService();
  const tracker = createHookSeedTracker();
  const cloud = new PlanLimitsService(prisma, 'cloud');
  const ownServer = new PlanLimitsService(prisma, 'self_hosted');
  const planIds: string[] = [];
  let org: string;
  let owner: string;
  let team: string;
  let project: string;

  type Features = Partial<Record<PlanFeatureName, number | [number, 'per person'] | null>>;
  /** Puts the organization on a plan of its own with these limits. */
  const onPlan = async (features: Features) => {
    const id = randomUUID();
    planIds.push(id);
    await prisma.plan.create({ data: { id, name: `plan-usage ${id}`, type: 'free' } });
    for (const [feature_name, value] of Object.entries(features)) {
      const perPerson = Array.isArray(value);
      await prisma.planFeature.create({ data: { plan_id: id, feature_name, limit_value: perPerson ? value[0] : value, is_per_member: perPerson } });
    }
    await prisma.tenant.update({ where: { id: org }, data: { plan_id: id } });
  };
  const newTeam = async (deleted = false) =>
    (await prisma.team.create({ data: { tenant_id: org, name: randomUUID(), prefix: randomUUID().slice(0, 8), deleted_at: deleted ? now : null } })).id;
  /** A deleted team that still has its member rows. */
  const goneTeamOf = async (...members: string[]) => {
    const team_id = await newTeam(true);
    for (const user_id of members) await prisma.teamMember.create({ data: { user_id, team_id } });
    return team_id;
  };
  const newProject = async (team_id: string, extra: { deleted_at?: Date; status?: 'active' | 'archived' } = {}) =>
    (await prisma.project.create({ data: { tenant_id: org, team_id, name: randomUUID(), key: randomUUID().slice(0, 8), created_by: owner, ...extra } })).id;
  const person = async (status: 'active' | 'invited' | 'suspended' | 'inactive') => {
    const id = randomUUID();
    const email = `${id}@example.invalid`;
    await prisma.user.create({ data: { id, email, name: 'P', type: 'enterprise' } });
    tracker.userIds.add(id);
    await prisma.tenantUser.create({ data: { tenant_id: org, user_id: id, email, name: 'P', status } });
    return id;
  };
  const memory = (extra: { user_id?: string; scope?: string; team_id?: string; archived_at?: Date; invalidated_at?: Date; tenant_id?: string } = {}) =>
    prisma.memory.create({ data: { user_id: owner, tenant_id: org, content: 'x', ...extra } });
  const skill = (data: { scope: 'personal' | 'team' | 'organization' | 'marketplace'; tenant_id?: string; team_id?: string; author_id?: string; is_active?: boolean }) =>
    prisma.skill.create({ data: { author_id: owner, name: 'S', slug: randomUUID(), ...data } });
  const space = (data: { kind: 'company' | 'project' | 'personal'; project_id?: string; owner_user_id?: string; orphaned_at?: Date; deleted_at?: Date }) =>
    prisma.kbSpace.create({ data: { tenant_id: org, ...data } });
  const page = async (space_id: string, deleted = false) =>
    (
      await prisma.kbPage.create({
        data: { tenant_id: org, space_id, position: 'a', short_id: randomUUID().slice(0, 10), created_by: owner, updated_by: owner, deleted_at: deleted ? now : null },
      })
    ).id;
  const kbFile = (page_id: string, size_bytes: number, status: 'pending' | 'ready' = 'ready') =>
    prisma.kbAttachment.create({
      data: {
        tenant_id: org, page_id, filename: 'f', mime_type: 'image/png', size_bytes, status, created_by: owner,
        ...(status === 'ready' ? { storage_key: randomUUID(), sha256: 'a'.repeat(64) } : { staging_key: randomUUID(), token_expires_at: now }),
      },
    });
  const file = (entity_type: string, entity_id: string, size_bytes: number, storage_path: string = randomUUID()) =>
    prisma.attachment.create({ data: { tenant_id: org, team_id: team, entity_type, entity_id, storage_path, filename: 'f', mime_type: 'image/png', size_bytes, created_by: owner } });

  const used = async (service = cloud) => Object.fromEntries((await service.readUsage(org, owner)).map((line) => [line.feature, line.used]));
  const limits = async (service = cloud) => Object.fromEntries((await service.readUsage(org, owner)).map((line) => [line.feature, line.limit]));
  const refusal = (promise: Promise<unknown>) =>
    promise.then(() => 'accepted', (error) => (error?.getResponse?.() as { details?: unknown })?.details ?? error);

  beforeAll(() => prisma.$connect());

  beforeEach(async () => {
    jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    ({ tenantId: org, userId: owner } = await seedUserTenantMembership(prisma, tracker));
    team = await newTeam();
    project = await newProject(team);
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    const mine = { tenant_id: { in: [...tracker.tenantIds] } };
    await prisma.kbAttachment.deleteMany({ where: mine });
    await prisma.kbPage.deleteMany({ where: mine });
    // once the knowledge base SQL is applied (another suite may do it), a space is deleted only under this setting
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('kb.purge', 'on', true)`;
      await tx.kbSpace.deleteMany({ where: mine });
    });
    await prisma.attachment.deleteMany({ where: mine });
    await prisma.comment.deleteMany({ where: mine });
    await prisma.memory.deleteMany({ where: mine });
    await prisma.skill.deleteMany({ where: { author_id: { in: [...tracker.userIds] } } });
    await prisma.authPat.deleteMany({ where: { user_id: { in: [...tracker.userIds] } } });
    await prisma.project.deleteMany({ where: mine });
    await prisma.teamMember.deleteMany({ where: { team: mine } });
    await prisma.team.deleteMany({ where: mine });
    await cleanupHookSeeds(prisma, tracker);
    await prisma.planFeature.deleteMany({ where: { plan_id: { in: planIds } } });
    await prisma.plan.deleteMany({ where: { id: { in: planIds } } });
    await prisma.$disconnect();
  });

  it('counts teams, people, projects and the tokens of one person', async () => {
    const goneTeam = await newTeam(true);
    await newProject(team, { status: 'archived' });
    await newProject(team, { deleted_at: now });
    await newProject(goneTeam); // closed for everyone (ALY-361)
    const colleague = await person('active');
    await person('invited');
    await person('suspended');
    await person('inactive');
    const token = (user_id: string, expires_at: Date | null) =>
      prisma.authPat.create({ data: { user_id, tenant_id: org, name: randomUUID(), prefix: randomUUID(), hash: 'x', expires_at } });
    await token(owner, null);
    await token(owner, new Date(Date.now() + 3_600_000));
    await token(owner, new Date(Date.now() - 3_600_000));
    await token(colleague, null);

    expect(await used()).toMatchObject({ max_teams: 1, max_members: 3, max_projects: 1, max_pats: 2 });
  });

  it('AC-07, BR-14: counts current memories that somebody can reach', async () => {
    const left = await person('suspended');
    const other = await seedUserTenantMembership(prisma, tracker, { userId: owner });
    await memory();
    await memory({ scope: 'team', team_id: team });
    await memory({ scope: 'team', team_id: team, user_id: left }); // the team still has it
    await memory({ archived_at: now });
    await memory({ invalidated_at: now });
    await memory({ user_id: left });
    await memory({ scope: 'team', team_id: await goneTeamOf(owner) }); // closed, also to its active author (ALY-361)
    await memory({ tenant_id: other.tenantId });

    expect((await used()).max_memories).toBe(3);
  });

  it('BR-06, BR-14: counts the skills of the organization, its teams and its active people', async () => {
    const colleague = await person('active');
    const left = await person('inactive');
    await skill({ scope: 'organization', tenant_id: org });
    await skill({ scope: 'team', tenant_id: org, team_id: team });
    await skill({ scope: 'personal' });
    await skill({ scope: 'personal', author_id: colleague });
    await skill({ scope: 'personal', author_id: left });
    await skill({ scope: 'personal', is_active: false });
    await skill({ scope: 'marketplace' });
    await skill({ scope: 'team', tenant_id: org, team_id: await goneTeamOf(owner) }); // closed (ALY-361)

    expect((await used()).max_skills).toBe(4);
  });

  it('BR-07, BR-08, BR-14: counts pages and files that can still be reached, and one size per project file', async () => {
    const goneProject = await newProject(team, { deleted_at: now });
    const projectOfGoneTeam = await newProject(await newTeam(true));
    const open = [
      await space({ kind: 'company' }),
      await space({ kind: 'personal', owner_user_id: owner }),
      await space({ kind: 'project', project_id: project }),
    ];
    const closed = [
      await space({ kind: 'personal', owner_user_id: await person('inactive'), orphaned_at: now }),
      await space({ kind: 'project', project_id: goneProject }),
      await space({ kind: 'project', project_id: projectOfGoneTeam }), // closes with the team
      await space({ kind: 'project', project_id: await newProject(team), deleted_at: now }),
    ];
    for (const { id } of open) await kbFile(await page(id), MB);
    for (const { id } of closed) await kbFile(await page(id), 100 * MB);
    const trashed = await page(open[0].id, true);
    await kbFile(trashed, 2 * MB); // counts until the page is deleted forever
    await kbFile(trashed, 4 * MB, 'pending');

    const comment = (entity_id: string) =>
      prisma.comment.create({ data: { tenant_id: org, team_id: team, entity_type: 'project', entity_id, created_by: owner, content: 'c' } });
    await file('project', project, 10 * MB, 'shared');
    await file('project', project, 10 * MB, 'shared');
    await file('comment', (await comment(project)).id, 20 * MB);
    await file('project', goneProject, 100 * MB);
    await file('comment', (await comment(goneProject)).id, 100 * MB);

    await file('project', projectOfGoneTeam, 30 * MB); // closed, but still stored (ALY-361 D-06)

    // 3 + 2 + 4 of the knowledge base, 10 + 20 + 30 of the projects
    expect(await used()).toMatchObject({ max_kb_pages: 3, storage_mb: 69 });
    await file('project', project, 1);
    expect((await used()).storage_mb).toBe(70);
  });

  it('AC-13, AC-16: Paid is multiplied by the people on our cloud; an own server limits only people and teams', async () => {
    await person('active');
    await person('invited');
    await onPlan({ max_teams: 1, max_members: null, storage_mb: [10240, 'per person'], max_memories: [10000, 'per person'], max_pats: null, max_projects: null, max_skills: null, max_kb_pages: null });

    expect(await limits()).toMatchObject({ storage_mb: 30720, max_memories: 30000, max_skills: null });
    expect((await cloud.readUsage(org, owner)).map((line) => line.feature)).toEqual(Object.values(PLAN_FEATURES));

    await onPlan({}); // no rows: the Free limits
    expect(await limits(ownServer)).toEqual({
      max_teams: 1, max_members: 1, max_projects: null, max_pats: null, storage_mb: null, max_memories: null, max_skills: null, max_kb_pages: null,
    });
    const ask = (service: PlanLimitsService, feature: PlanFeatureName, increment?: number) =>
      refusal(prisma.$transaction((tx) => service.assertRoom(tx, { tenantId: org, feature, increment, userId: owner })));
    expect(await ask(cloud, 'max_memories', 501)).toEqual({ feature: 'max_memories', limit: 500, current: 0, requested: 501 });
    expect(await ask(ownServer, 'max_memories', 501)).toBe('accepted');
    expect(await ask(ownServer, 'max_teams')).toEqual({ feature: 'max_teams', limit: 1, current: 1 });
  });

  it('BR-12: of two creations for the last place exactly one works', async () => {
    await onPlan({ max_memories: 1 });
    const save = () =>
      prisma.$transaction(async (tx) => {
        await cloud.assertRoom(tx, { tenantId: org, feature: 'max_memories' });
        // the other one is waiting for the lock by now
        await tx.$executeRaw`SELECT pg_sleep(0.2)`;
        await tx.memory.create({ data: { user_id: owner, tenant_id: org, content: 'last place' } });
      });

    const answers = await Promise.all([refusal(save()), refusal(save())]);

    expect(answers).toEqual(expect.arrayContaining(['accepted', { feature: 'max_memories', limit: 1, current: 1 }]));
    expect(await prisma.memory.count({ where: { tenant_id: org } })).toBe(1);
  });

  it('refuses to count in a transaction stricter than READ COMMITTED', async () => {
    await onPlan({ max_skills: 5 });
    const strict = prisma.$transaction((tx) => cloud.assertRoom(tx, { tenantId: org, feature: 'max_skills' }), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
    await expect(strict).rejects.toThrow('The plan lock needs a READ COMMITTED transaction');
  });

  it('waits at most the lock time, answers busy, uses only the connection of the caller, and skips the lock when unlimited', async () => {
    await onPlan({ max_skills: 5, max_kb_pages: null });
    const ask = (feature: PlanFeatureName) => (tx: Parameters<PlanLimitsService['assertRoom']>[0]) => cloud.assertRoom(tx, { tenantId: org, feature });

    await prisma.$transaction(
      async (holder) => {
        await ask('max_skills')(holder);
        await ask('max_kb_pages')(holder);
        const second = (feature: PlanFeatureName) =>
          answerPlanBusy(() =>
            prisma.$transaction(async (tx) => {
              await tx.$executeRaw`SELECT set_config('lock_timeout', '100ms', true)`;
              await ask(feature)(tx);
            }),
          );
        await expect(second('max_skills')).rejects.toMatchObject({ status: 503, response: { code: 'PLAN_LIMIT_BUSY' } });
        await expect(second('max_kb_pages')).resolves.toBeUndefined();
        // a guard that read through the pool instead of the caller's transaction would not see this row
        await holder.skill.create({ data: { author_id: owner, name: 'S', slug: randomUUID(), scope: 'organization', tenant_id: org } });
        expect(await refusal(cloud.assertRoom(holder, { tenantId: org, feature: 'max_skills', increment: 5 }))).toEqual({
          feature: 'max_skills', limit: 5, current: 1, requested: 5,
        });
      },
      { timeout: 15_000 },
    );
  });
});
