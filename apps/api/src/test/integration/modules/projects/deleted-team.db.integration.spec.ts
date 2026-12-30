import { TestingModule } from '@nestjs/testing';
import { AgentRunBindingService } from '../../../../modules/agent-runs/agent-run-binding.service.js';
import { AgentRunBindingRepository } from '../../../../modules/agent-runs/infrastructure/agent-run-binding.repository.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { EpicsService } from '../../../../modules/epics/epics.service.js';
import { LiveRepository } from '../../../../modules/live/infrastructure/live.repository.js';
import { LiveReadService } from '../../../../modules/live/live-read.service.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import { ProjectAppsResolveService } from '../../../../modules/projects/project-apps-resolve.service.js';
import { ProjectAppsService } from '../../../../modules/projects/project-apps.service.js';
import { ProjectsService } from '../../../../modules/projects/projects.service.js';
import { SpecTransitionsService } from '../../../../modules/specs/spec-transitions.service.js';
import { SpecsService } from '../../../../modules/specs/specs.service.js';
import { TaskTransitionsService } from '../../../../modules/tasks/task-transitions.service.js';
import { TasksService } from '../../../../modules/tasks/tasks.service.js';
import { TodoSpecLinkResolver } from '../../../../modules/todo-items/todo-spec-link.resolver.js';
import {
  PrismaService,
  ProjectsDbSeed,
  asMember,
  cleanupProjectsTenant,
  createProjectsDbModule,
  describeDb,
  seedProjectsTenant,
} from './projects-db.harness.js';

/**
 * ALY-361 AC-03, AC-04, AC-05, AC-07 and AC-14 on real PostgreSQL with the real services. Both callers still name the
 * deleted team as theirs, like a request that began before the deletion: the project itself is closed, whatever the
 * identity says. A skipped run is never evidence.
 */
// ciOnly
describeDb('the projects of a deleted team are closed for everyone (ALY-361)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let seed: ProjectsDbSeed;
  let access: ProjectAccessService;
  const REPOSITORY = 'https://github.com/example/deleted-team';
  const key: Record<'project' | 'app' | 'epic' | 'spec' | 'task', string> = { project: '', app: 'api', epic: '', spec: '', task: '' };
  let specId: string;

  const get = <T>(type: new (...args: any[]) => T): T => moduleRef.get(type, { strict: false });
  const member = () => asMember(seed, seed.owner, seed.teamA, [seed.teamA]);
  const manager = () => asMember(seed, seed.manager, seed.teamA, [seed.teamA, seed.teamB]);
  const deleteTeamA = (deleted_at: Date | null) => prisma.team.update({ where: { id: seed.teamA }, data: { deleted_at } });

  /** Every row of the project, as stored. */
  const rows = async () => {
    const where = { tenant_id: seed.tenantId };
    return {
      project: await prisma.project.findMany({ where }),
      app: await prisma.projectApp.findMany({ where }),
      epic: await prisma.epic.findMany({ where }),
      spec: await prisma.spec.findMany({ where, include: { anchors: true, versions: true, apps: true } }),
      task: await prisma.task.findMany({ where }),
      activity: await prisma.activityEvent.count({ where }),
    };
  };

  /** Everything the lists and searches answer for the caller: how many items of the project, and the totals. */
  const listed = async (ctx: ReturnType<typeof member>) => {
    const projects = await get(ProjectsService).list(ctx, {} as never);
    const specs = await get(SpecsService).list(ctx, {} as never);
    const tasks = await get(TasksService).list(ctx, {} as never);
    return {
      projects: [projects.items.length, projects.total],
      specs: [specs.items.length, specs.total],
      tasks: [tasks.items.length, tasks.total],
      next: (await get(TasksService).next(ctx, {} as never)).task?.key ?? null,
      app: (await get(ProjectAppsResolveService).resolve(ctx, REPOSITORY)).status,
    };
  };

  /** Name of the request, the item it must not find, and the call. */
  const requests = (ctx: ReturnType<typeof member>): Array<[string, string, () => Promise<unknown>]> => [
    ['open the project', 'PROJECT', () => get(ProjectsService).get(ctx, key.project)],
    ['rename the project', 'PROJECT', () => get(ProjectsService).update(ctx, key.project, { name: 'Changed' } as never)],
    ['archive the project', 'PROJECT', () => get(ProjectsService).archive(ctx, key.project)],
    ['list the apps', 'PROJECT', () => get(ProjectAppsService).list(ctx, key.project)],
    ['create an app', 'PROJECT', () => get(ProjectAppsService).create(ctx, key.project, { name: 'web' } as never)],
    ['change the app', 'PROJECT', () => get(ProjectAppsService).update(ctx, key.project, key.app, { name: 'web' } as never)],
    ['list the epics', 'PROJECT', () => get(EpicsService).list(ctx, { project_id: key.project } as never)],
    ['open the epic', 'EPIC', () => get(EpicsService).get(ctx, key.epic)],
    ['change the epic', 'EPIC', () => get(EpicsService).update(ctx, key.epic, { title: 'Changed' } as never)],
    ['create an epic', 'PROJECT', () => get(EpicsService).create(ctx, { project_id: key.project, title: 'New' } as never)],
    ['list the specs of the project', 'PROJECT', () => get(SpecsService).list(ctx, { project_id: key.project } as never)],
    ['list the specs of the epic', 'EPIC', () => get(SpecsService).list(ctx, { epic_id: key.epic } as never)],
    ['open the spec', 'SPEC', () => get(SpecsService).get(ctx, key.spec)],
    ['change the spec', 'SPEC', () => get(SpecsService).update(ctx, key.spec, { title: 'Changed', change_note: 'x' } as never)],
    ['cancel the spec', 'SPEC', () => get(SpecTransitionsService).cancel(ctx, key.spec)],
    ['create a spec', 'PROJECT', () => get(SpecsService).create(ctx, { project_id: key.project, title: 'New' } as never)],
    ['list the tasks of the spec', 'SPEC', () => get(TasksService).list(ctx, { spec_id: key.spec } as never)],
    ['list the tasks of the epic', 'EPIC', () => get(TasksService).list(ctx, { epic_id: key.epic } as never)],
    ['open the task', 'TASK', () => get(TasksService).get(ctx, key.task)],
    ['change the task', 'TASK', () => get(TasksService).update(ctx, key.task, { title: 'Changed' } as never)],
    ['start the task', 'TASK', () => get(TaskTransitionsService).start(ctx, key.task)],
    ['create a task', 'SPEC', () => get(TasksService).create(ctx, { spec_id: key.spec, title: 'New' } as never)],
  ];

  beforeAll(async () => {
    moduleRef = await createProjectsDbModule();
    prisma = moduleRef.get(PrismaService);
    access = get(ProjectAccessService);
    seed = await seedProjectsTenant(prisma);

    const suffix = seed.tenantId.replace(/[^A-Z0-9]/gi, '').toUpperCase();
    key.project = (await get(ProjectsService).create(member(), { name: 'Closed', key: `DT${suffix}`.slice(0, 8), team_id: seed.teamA } as never)).key;
    await get(ProjectAppsService).create(member(), key.project, { name: key.app, repository_url: REPOSITORY } as never);
    key.epic = (await get(EpicsService).create(member(), { project_id: key.project, title: 'Epic' } as never)).key;
    const spec = await get(SpecsService).create(member(), {
      project_id: key.project, epic_id: key.epic, title: 'Secret title', content: '## Rules\n- [BR-01] rule\n- [AC-01] criterion',
    } as never);
    key.spec = spec.key;
    specId = spec.id;
    await get(SpecTransitionsService).submit(member(), key.spec);
    await get(SpecTransitionsService).approve(asMember(seed, seed.reviewer, seed.teamA, [seed.teamA]), key.spec);
    key.task = (await get(TasksService).create(member(), { spec_id: key.spec, title: 'Task', refs: ['AC-01'] } as never)).key;
  });

  afterEach(async () => {
    if (prisma && seed) await deleteTeamA(null);
  });

  afterAll(async () => {
    if (prisma) await cleanupProjectsTenant(prisma, seed);
    await moduleRef?.close();
  });

  it('AC-03, AC-04, AC-14: every request answers 404, every list is empty, and nothing changes', async () => {
    const everything = { projects: [1, 1], specs: [1, 1], tasks: [1, 1], next: key.task, app: 'resolved' };
    const nothing = { projects: [0, 0], specs: [0, 0], tasks: [0, 0], next: null, app: 'not_found' };
    for (const ctx of [member(), manager()]) expect(await listed(ctx)).toEqual(everything);
    const before = await rows();

    await deleteTeamA(new Date());
    for (const [who, ctx] of [['member', member()], ['manager', manager()]] as const) {
      expect(await listed(ctx)).toEqual(nothing);
      for (const [request, entity, run] of requests(ctx)) {
        const answer = await run().then(() => 'answered', (error) => `${error.status} ${error.response?.code}`);
        expect([who, request, answer]).toEqual([who, request, `404 ${entity}_NOT_FOUND`]);
      }
    }

    await deleteTeamA(null);
    expect(await rows()).toEqual(before);
    for (const ctx of [member(), manager()]) expect(await listed(ctx)).toEqual(everything);
    await expect(get(SpecsService).get(member(), key.spec)).resolves.toMatchObject({ title: 'Secret title' });
  });

  it('AC-07: a to-do link, a Live run and a hook event show a manager nothing of the spec', async () => {
    const who = { tenantId: seed.tenantId, userId: seed.manager, teamIds: [seed.teamA, seed.teamB] };
    const links = new TodoSpecLinkResolver(prisma, access);
    const live = new LiveRepository(prisma);
    const liveRead = new LiveReadService(live, access, get(PermissionsService));
    const binding = new AgentRunBindingService(new AgentRunBindingRepository(prisma), access);
    const seen = async () => ({
      link: (await links.resolveForRead(who, [specId])).get(specId),
      live: await liveRead.canReadSpec(who as never, (await live.findSpecs(seed.tenantId, [specId]))[0]),
      bySpec: (await binding.resolve(who as never, { spec: key.spec })).bound,
      byTask: (await binding.resolve(who as never, { task: key.task })).bound,
    });
    expect(await seen()).toMatchObject({ link: { state: 'ok', title: 'Secret title' }, live: true, bySpec: true, byTask: true });

    await deleteTeamA(new Date());
    expect(await seen()).toEqual({ link: { state: 'unavailable' }, live: false, bySpec: false, byTask: false });
    await expect(links.resolveForWrite(who, key.spec)).rejects.toMatchObject({ status: 404 });
  });
});
