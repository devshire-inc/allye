import { randomUUID } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { ClientModule, ModuleAction, PrismaClient } from '@prisma/client';
import { DatabaseModule } from '../../../../database/database.module.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { TenantSecurityGuard } from '../../../../access/permissions/guards/tenant-security.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { TeamScopeGuard } from '../../../../access/permissions/guards/team-scope.guard.js';
import { PermissionsModule } from '../../../../access/permissions/permissions.module.js';
import { ProjectsModule } from '../../../../modules/projects/projects.module.js';
import { EpicsModule } from '../../../../modules/epics/epics.module.js';
import { SpecsModule } from '../../../../modules/specs/specs.module.js';
import { TasksModule } from '../../../../modules/tasks/tasks.module.js';
import { TASK_PROGRESS_NOTIFIER } from '../../../../modules/projects/shared/project-events.publisher.js';
import { LIVE_BUS_CONFIG } from '../../../../modules/live/live-bus.js';
import { ProjectsRequestContext } from '../../../../modules/projects/shared/projects-request-context.js';
import { hasTestDatabase } from '../../../closed-database.js';

const { testDatabaseUrl } = require('../../../../../scripts/oauth-v2/fixtures.cjs');

/**
 * Real-Postgres tests for the Projects module. They need the disposable CI database
 * (DATABASE_URL = OAUTH_DATABASE_URL, loopback, *_oauth_test, schema pushed by
 * `node scripts/oauth-v2/database.cjs prepare`). Skipped locally without it; fail in CI without it.
 */
export const describeDb: jest.Describe = hasTestDatabase(process.env.OAUTH_DATABASE_URL)
  ? describe
  : process.env.CI
    ? (((name: string) =>
        describe(name, () => {
          it('requires OAUTH_DATABASE_URL in CI', () => {
            throw new Error('OAUTH_DATABASE_URL is required for Projects DB integration tests in CI');
          });
        })) as unknown as jest.Describe)
    : describe.skip;

export interface ProjectsDbSeed {
  tenantId: string;
  teamA: string;
  teamB: string;
  owner: string;
  reviewer: string;
  otherTeamUser: string;
  manager: string;
}

const ALL_PROJECT_ACTIONS: ModuleAction[] = [
  ModuleAction.select,
  ModuleAction.insert,
  ModuleAction.update,
  ModuleAction.delete,
];

/**
 * Seeds an isolated tenant: team A (owner, reviewer), team B (otherTeamUser, manager), a "Member"
 * group with projects select/insert/update/delete and a "Manager" group that also has manage.
 */
export async function seedProjectsTenant(prisma: PrismaClient, options: { unlimitedProjects?: boolean } = {}): Promise<ProjectsDbSeed> {
  testDatabaseUrl();
  const run = randomUUID().slice(0, 8);
  const seed: ProjectsDbSeed = {
    tenantId: randomUUID(),
    teamA: randomUUID(),
    teamB: randomUUID(),
    owner: randomUUID(),
    reviewer: randomUUID(),
    otherTeamUser: randomUUID(),
    manager: randomUUID(),
  };
  const users = [
    [seed.owner, 'owner'],
    [seed.reviewer, 'reviewer'],
    [seed.otherTeamUser, 'other'],
    [seed.manager, 'manager'],
  ] as const;
  for (const [id, label] of users) {
    await prisma.user.create({ data: { id, email: `projects-${label}-${run}@example.invalid`, name: label, type: 'enterprise' } });
  }
  const planName = options.unlimitedProjects ? 'projects-db-unlimited-plan' : 'projects-db-test-plan';
  const plan = await prisma.plan.upsert({ where: { name: planName }, update: {}, create: { name: planName, type: 'free' } });
  if (options.unlimitedProjects) {
    await prisma.planFeature.upsert({
      where: { plan_id_feature_name: { plan_id: plan.id, feature_name: 'max_projects' } },
      update: { limit_value: null, is_enabled: true },
      create: { plan_id: plan.id, feature_name: 'max_projects', limit_value: null, is_enabled: true },
    });
  }
  await prisma.tenant.create({
    data: { id: seed.tenantId, user_id: seed.owner, name: `Projects ${run}`, type: 'enterprise', plan_id: plan.id },
  });
  await prisma.team.create({ data: { id: seed.teamA, tenant_id: seed.tenantId, name: 'Team A', prefix: `A${run.slice(0, 4)}` } });
  await prisma.team.create({ data: { id: seed.teamB, tenant_id: seed.tenantId, name: 'Team B', prefix: `B${run.slice(0, 4)}` } });

  const member = await prisma.accessGroup.create({
    data: {
      tenant_id: seed.tenantId,
      name: 'Member',
      group_permissions: { create: ALL_PROJECT_ACTIONS.map((action) => ({ module: ClientModule.projects, action })) },
    },
  });
  const manager = await prisma.accessGroup.create({
    data: {
      tenant_id: seed.tenantId,
      name: 'Manager',
      group_permissions: {
        create: [...ALL_PROJECT_ACTIONS, ModuleAction.manage].map((action) => ({ module: ClientModule.projects, action })),
      },
    },
  });

  const memberships: Array<[string, string, string]> = [
    [seed.owner, seed.teamA, member.id],
    [seed.reviewer, seed.teamA, member.id],
    [seed.otherTeamUser, seed.teamB, member.id],
    [seed.manager, seed.teamB, manager.id],
  ];
  for (const [userId, teamId, groupId] of memberships) {
    const label = users.find(([id]) => id === userId)![1];
    const tenantUser = await prisma.tenantUser.create({
      data: { tenant_id: seed.tenantId, user_id: userId, email: `projects-${label}-${run}@example.invalid`, name: label },
    });
    await prisma.tenantUserAccessGroup.create({ data: { user_id: tenantUser.id, group_id: groupId } });
    await prisma.teamMember.create({ data: { user_id: userId, team_id: teamId } });
  }
  return seed;
}

/** Deletes everything the tenant owns, children first. */
export async function cleanupProjectsTenant(prisma: PrismaClient, seed: ProjectsDbSeed | undefined): Promise<void> {
  if (!seed) return;
  const tenant_id = seed.tenantId;
  const userIds = [seed.owner, seed.reviewer, seed.otherTeamUser, seed.manager];
  const tasks = { task: { tenant_id } };
  const specs = { spec: { tenant_id } };
  await prisma.taskDependency.deleteMany({ where: tasks });
  await prisma.task.deleteMany({ where: { tenant_id } });
  await prisma.specApp.deleteMany({ where: specs });
  await prisma.specDependency.deleteMany({ where: specs });
  await prisma.specAnchor.deleteMany({ where: specs });
  await prisma.specReviewer.deleteMany({ where: specs });
  await prisma.specApproval.deleteMany({ where: specs });
  await prisma.specVersion.deleteMany({ where: specs });
  await prisma.spec.deleteMany({ where: { tenant_id } });
  await prisma.epic.deleteMany({ where: { tenant_id } });
  await prisma.projectApp.deleteMany({ where: { tenant_id } });
  await prisma.project.deleteMany({ where: { tenant_id } });
  await prisma.activityEvent.deleteMany({ where: { tenant_id } });
  await prisma.sseEvent.deleteMany({ where: { tenant_id } });
  await prisma.comment.deleteMany({ where: { tenant_id } });
  await prisma.teamMember.deleteMany({ where: { team: { tenant_id } } });
  await prisma.tenantUserAccessGroup.deleteMany({ where: { user: { tenant_id } } });
  await prisma.accessGroupPermission.deleteMany({ where: { group: { tenant_id } } });
  await prisma.accessGroup.deleteMany({ where: { tenant_id } });
  await prisma.tenantUser.deleteMany({ where: { tenant_id } });
  await prisma.team.deleteMany({ where: { tenant_id } });
  await prisma.tenant.deleteMany({ where: { id: tenant_id } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

/** Real ProjectsModule + EpicsModule + SpecsModule + TasksModule + PermissionsModule on the test database. */
export async function createProjectsDbModule(): Promise<TestingModule> {
  const allow = { canActivate: () => true };
  const moduleRef = await Test.createTestingModule({
    imports: [DatabaseModule, PermissionsModule, ProjectsModule, EpicsModule, SpecsModule, TasksModule],
  })
    // Services are exercised directly; HTTP guards are covered by the *.http integration specs.
    // ProjectsModule imports LiveModule: no real notifier and no bus listener (no URL, so no pg connection) in these suites.
    .overrideProvider(TASK_PROGRESS_NOTIFIER)
    .useValue({ onTaskStatusChanged: () => undefined })
    .overrideProvider(LIVE_BUS_CONFIG)
    .useValue({ url: undefined, production: false })
    .overrideGuard(AuthGuard)
    .useValue(allow)
    .overrideGuard(TenantSecurityGuard)
    .useValue(allow)
    .overrideGuard(PermissionsGuard)
    .useValue(allow)
    .overrideGuard(TeamScopeGuard)
    .useValue(allow)
    .compile();
  await moduleRef.init();
  return moduleRef;
}

export function asUser(
  seed: ProjectsDbSeed,
  userId: string,
  teamId: string,
  options: { mcp?: boolean } = {},
): ProjectsRequestContext {
  return { tenantId: seed.tenantId, userId, teamId, teamIds: [teamId], source: options.mcp ? 'mcp' : 'web' };
}

/** A member of several teams: `teamId` is the active one (header), `teamIds` every membership (ALY-154). */
export function asMember(
  seed: ProjectsDbSeed,
  userId: string,
  teamId: string,
  teamIds: string[],
  options: { mcp?: boolean } = {},
): ProjectsRequestContext {
  return { tenantId: seed.tenantId, userId, teamId, teamIds, source: options.mcp ? 'mcp' : 'web' };
}

export { PrismaService };
