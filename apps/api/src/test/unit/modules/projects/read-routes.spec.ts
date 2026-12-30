import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ClientModule, ModuleAction } from '@prisma/client';
import { ProjectsController } from '../../../../modules/projects/projects.controller.js';
import { ProjectAppsController } from '../../../../modules/projects/project-apps.controller.js';
import { ProjectsService } from '../../../../modules/projects/projects.service.js';
import { ProjectAppsService } from '../../../../modules/projects/project-apps.service.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import { notFound, ProjectsEntityName } from '../../../../modules/projects/shared/projects-errors.js';
import { EpicsController } from '../../../../modules/epics/epics.controller.js';
import { EpicsService } from '../../../../modules/epics/epics.service.js';
import { SpecsController } from '../../../../modules/specs/specs.controller.js';
import { SpecsService } from '../../../../modules/specs/specs.service.js';
import { SpecVersionsService } from '../../../../modules/specs/spec-versions.service.js';
import { SpecRelationsService } from '../../../../modules/specs/spec-relations.service.js';
import { SpecInsightsService } from '../../../../modules/specs/spec-insights.service.js';
import { SpecTasksController, TasksController } from '../../../../modules/tasks/tasks.controller.js';
import { TasksService } from '../../../../modules/tasks/tasks.service.js';
import { TaskDependenciesService } from '../../../../modules/tasks/task-dependencies.service.js';
import { ProjectInsightsController } from '../../../../modules/tasks/project-insights.controller.js';
import { ProjectInsightsService } from '../../../../modules/tasks/project-insights.service.js';
import { CommentsController } from '../../../../modules/comments/comments.controller.js';
import { CommentsService } from '../../../../modules/comments/comments.service.js';
import { ActivityEventsController } from '../../../../modules/activity-events/activity-events.controller.js';
import { ActivityEventsService } from '../../../../modules/activity-events/activity-events.service.js';
import { createMockEpic, createMockProject, createMockSpecVersion, TEST_TEAM_ID, TEST_TENANT_ID, TEST_USER_ID } from '../../../factories.js';
import { createMockPublisher, createMockRecorder, createTxPrisma } from './projects-test-helpers.js';
import { createMockEpicRecalculator, createMockSpecsRepository, specDetailRecord, specWithProject } from '../specs/specs-test-helpers.js';
import { createMockProgress, createMockTasksRepository } from '../tasks/tasks-test-helpers.js';

/**
 * ALY-15 AC-15 / AC-05 / BR-03 / D-18: every GET route of the Projects controllers is listed here, and
 * each project-entity read path (project, epic, spec, task — including list filters that name one)
 * calls the read assertion. A non-member without projects:manage gets the entity 404 identical to a
 * missing key; a member or a manager gets the data.
 *
 * ALY-15.4 adds the comments and activity-events controllers: their entity filters (entity_type +
 * entity_id) are read paths of the target (`project` is not commentable, convention C4).
 */

const TEAM_A = TEST_TEAM_ID;
/** entity_id of comment / activity filters (a UUID; those routes do not take keys). */
const TARGET = '11111111-1111-4111-8111-111111111111';
const team = { id: TEAM_A, name: 'Core' };

type World = ReturnType<typeof buildWorld>;
type Ctl = World['controllers'];
type Req = { user: { tenantId: string; userId: string; teamId: string | null; teamIds: string[] } };

/** One read path: the entity whose 404 a denied caller gets, the key it sent, and the handler call. */
interface ReadPath {
  entity: ProjectsEntityName;
  key: string;
  call: (c: Ctl, req: Req) => Promise<unknown>;
}

interface RouteEntry {
  /** Project-entity read paths of the route (for lists: the filters that name a project, epic or spec). */
  reads: ReadPath[];
  /** Unfiltered list team scoping is ALY-15.3 (labels / list scoping). */
  unfilteredListScoping?: 'ALY-15.3';
}

const READ_ROUTES: Record<string, RouteEntry> = {
  'GET /projects': { reads: [], unfilteredListScoping: 'ALY-15.3' },
  'GET /projects/:id': { reads: [{ entity: 'project', key: 'ALY', call: (c, r) => c.projects.get('ALY', r) }] },
  'GET /projects/:id/apps': { reads: [{ entity: 'project', key: 'ALY', call: (c, r) => c.apps.list('ALY', {}, r) }] },
  'GET /projects/:id/overview': { reads: [{ entity: 'project', key: 'ALY', call: (c, r) => c.projectInsights.overview('ALY', r) }] },
  'GET /projects/:id/task-graph': {
    reads: [{ entity: 'project', key: 'ALY', call: (c, r) => c.projectInsights.taskGraph('ALY', {}, r) }],
  },
  'GET /epics': { reads: [{ entity: 'project', key: 'ALY', call: (c, r) => c.epics.list({ project_id: 'ALY' } as any, r) }] },
  'GET /epics/:id': { reads: [{ entity: 'epic', key: 'ALY-1', call: (c, r) => c.epics.get('ALY-1', r) }] },
  'GET /specs': {
    reads: [
      { entity: 'project', key: 'ALY', call: (c, r) => c.specs.list({ project_id: 'ALY' } as any, r) },
      { entity: 'epic', key: 'ALY-1', call: (c, r) => c.specs.list({ epic_id: 'ALY-1' } as any, r) },
    ],
    unfilteredListScoping: 'ALY-15.3',
  },
  'GET /specs/:id': { reads: [{ entity: 'spec', key: 'ALY-2', call: (c, r) => c.specs.get('ALY-2', r) }] },
  'GET /specs/:id/versions': { reads: [{ entity: 'spec', key: 'ALY-2', call: (c, r) => c.specs.listVersions('ALY-2', r) }] },
  'GET /specs/:id/versions/:version': {
    reads: [{ entity: 'spec', key: 'ALY-2', call: (c, r) => c.specs.getVersion('ALY-2', 1, r) }],
  },
  'GET /specs/:id/versions/:from/diff/:to': {
    reads: [{ entity: 'spec', key: 'ALY-2', call: (c, r) => c.specs.diff('ALY-2', 1, 1, r) }],
  },
  'GET /specs/:id/reviewers': { reads: [{ entity: 'spec', key: 'ALY-2', call: (c, r) => c.specs.listReviewers('ALY-2', r) }] },
  'GET /specs/:id/anchors': { reads: [{ entity: 'spec', key: 'ALY-2', call: (c, r) => c.specs.anchors('ALY-2', {}, r) }] },
  'GET /specs/:id/coverage': { reads: [{ entity: 'spec', key: 'ALY-2', call: (c, r) => c.specs.coverage('ALY-2', r) }] },
  'GET /specs/:id/context': { reads: [{ entity: 'spec', key: 'ALY-2', call: (c, r) => c.specs.context('ALY-2', r) }] },
  'GET /specs/:id/dependencies': {
    reads: [{ entity: 'spec', key: 'ALY-2', call: (c, r) => c.specs.listDependencies('ALY-2', r) }],
  },
  'GET /tasks': {
    reads: [
      { entity: 'project', key: 'ALY', call: (c, r) => c.tasks.list({ project_id: 'ALY' } as any, r) },
      { entity: 'spec', key: 'ALY-2', call: (c, r) => c.tasks.list({ spec_id: 'ALY-2' } as any, r) },
      { entity: 'epic', key: 'ALY-1', call: (c, r) => c.tasks.list({ epic_id: 'ALY-1' } as any, r) },
    ],
    unfilteredListScoping: 'ALY-15.3',
  },
  'GET /tasks/next': {
    reads: [
      { entity: 'project', key: 'ALY', call: (c, r) => c.tasks.next({ project_id: 'ALY' } as any, r) },
      { entity: 'spec', key: 'ALY-2', call: (c, r) => c.tasks.next({ spec_id: 'ALY-2' } as any, r) },
    ],
    unfilteredListScoping: 'ALY-15.3',
  },
  'GET /tasks/:id': { reads: [{ entity: 'task', key: 'ALY-2.1', call: (c, r) => c.tasks.get('ALY-2.1', r) }] },
  'GET /tasks/:id/dependencies': {
    reads: [{ entity: 'task', key: 'ALY-2.1', call: (c, r) => c.tasks.listDependencies('ALY-2.1', r) }],
  },
  'GET /comments': {
    reads: (['epic', 'spec', 'task'] as const).map((entity) => ({
      entity,
      key: TARGET,
      call: (c: Ctl, r: Req) => c.comments.list({ entity_type: entity, entity_id: TARGET } as any, r),
    })),
  },
  'GET /activity-events': {
    reads: (['project', 'epic', 'spec', 'task'] as const).map((entity) => ({
      entity,
      key: TARGET,
      call: (c: Ctl, r: Req) => c.activity.getActivity({ entity_type: entity, entity_id: TARGET } as any, r),
    })),
  },
  'GET /activity-events/recent': { reads: [], unfilteredListScoping: 'ALY-15.3' },
};

const CONTROLLERS = [
  ProjectsController,
  ProjectAppsController,
  ProjectInsightsController,
  EpicsController,
  SpecsController,
  TasksController,
  SpecTasksController,
  CommentsController,
  ActivityEventsController,
];

const joinPath = (...parts: string[]) =>
  '/' +
  parts
    .flatMap((p) => p.split('/'))
    .filter(Boolean)
    .join('/');

/** `GET <controller path>/<handler path>` of every GET handler, from Nest metadata. */
function registeredGetRoutes(controllers: readonly any[]): string[] {
  const routes: string[] = [];
  for (const controller of controllers) {
    const base: string = Reflect.getMetadata(PATH_METADATA, controller) ?? '';
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      if (name === 'constructor') continue;
      const handler = controller.prototype[name];
      if (Reflect.getMetadata(METHOD_METADATA, handler) !== RequestMethod.GET) continue;
      const paths = ([] as string[]).concat(Reflect.getMetadata(PATH_METADATA, handler) ?? '');
      for (const path of paths) routes.push(`GET ${joinPath(base, path)}`);
    }
  }
  return routes.sort();
}

/** Real services and access rule over mocked repositories; every entity lives in a project of TEAM_A. */
function buildWorld(grants: Set<string>) {
  const prisma: any = createTxPrisma({});
  prisma.project = { findFirst: jest.fn(async () => createMockProject()) };
  prisma.specAnchor = { findMany: jest.fn(async () => []) };
  const inProject = () => jest.fn(async () => ({ project: createMockProject() }));
  prisma.task = { findMany: jest.fn(async () => []), findFirst: inProject() };
  prisma.epic = { findFirst: inProject() };
  prisma.spec = { findFirst: inProject() };
  const permissions = {
    hasPermission: jest.fn(async (_u: string, _t: string, m: ClientModule, a: ModuleAction) => grants.has(`${m}:${a}`)),
  };
  const access = new ProjectAccessService(prisma, permissions as any);
  const readSpy = jest.spyOn(access, 'assertCanRead');
  const recorder = createMockRecorder() as any;
  const publisher = createMockPublisher() as any;

  const projectsRepository: any = {
    findDetail: jest.fn(async () => ({ ...createMockProject(), team, apps: [] })),
    statsFor: jest.fn(async () => new Map()),
    listApps: jest.fn(async () => []),
  };
  const epicsRepository: any = {
    list: jest.fn(async () => ({ items: [], total: 0 })),
    findByIdOrKey: jest.fn(async () => ({ ...createMockEpic(), project: { ...createMockProject(), team } })),
    specStatusesByEpic: jest.fn(async () => new Map()),
    specsOfEpic: jest.fn(async () => []),
  };
  const specsRepository = createMockSpecsRepository();
  specsRepository.findByIdOrKey.mockResolvedValue(specWithProject());
  specsRepository.findDetail.mockImplementation(async () => specDetailRecord());
  specsRepository.findDetailByIdOrKey.mockImplementation(async () => specDetailRecord());
  specsRepository.getVersion.mockResolvedValue(createMockSpecVersion());
  specsRepository.findEpic.mockResolvedValue({ ...createMockEpic(), status: 'planned' });
  const tasksRepository = createMockTasksRepository();
  const insightsRepository: any = {
    graphTasks: jest.fn(async () => []),
    taskStatuses: jest.fn(async () => new Map()),
    specCountsByStatus: jest.fn(async () => new Map()),
    taskCountsByStatus: jest.fn(async () => new Map()),
    specsDoneSince: jest.fn(async () => 0),
    avgApprovedToDoneDays: jest.fn(async () => null),
    epicsOfProject: jest.fn(async () => []),
  };

  const specInsights = new SpecInsightsService(prisma, specsRepository as any, access);
  const specs = new SpecsService(
    prisma,
    specsRepository as any,
    access,
    recorder,
    publisher,
    createMockEpicRecalculator() as any,
    specInsights,
  );
  const tasks = new TasksService(
    prisma,
    tasksRepository as any,
    specsRepository as any,
    access,
    recorder,
    publisher,
    specs,
    createMockProgress() as any,
  );
  const controllers = {
    projects: new ProjectsController(new ProjectsService(prisma, projectsRepository, access, recorder, publisher, { assertWithinLimit: jest.fn() } as any)),
    apps: new ProjectAppsController(new ProjectAppsService(prisma, projectsRepository, access, recorder, publisher)),
    projectInsights: new ProjectInsightsController(
      new ProjectInsightsService(prisma, insightsRepository, tasksRepository as any, epicsRepository, access),
    ),
    epics: new EpicsController(new EpicsService(prisma, epicsRepository, access, recorder, publisher)),
    specs: new SpecsController(
      specs,
      {} as any,
      new SpecVersionsService(prisma, specsRepository as any, specs, access),
      new SpecRelationsService(prisma, specsRepository as any, access, recorder, publisher, specs),
      specInsights,
    ),
    comments: new CommentsController(
      new CommentsService({ findByEntity: jest.fn(async () => []) } as any, {} as any, {} as any, prisma, access, { deleteAttachmentsForEntity: jest.fn() } as any),
    ),
    activity: new ActivityEventsController(
      new ActivityEventsService({ findByEntity: jest.fn(async () => []) } as any, {} as any, access),
    ),
    tasks: new TasksController(
      tasks,
      {} as any,
      new TaskDependenciesService(prisma, tasksRepository as any, specsRepository as any, recorder, publisher, tasks),
      {} as any,
    ),
  };
  return { controllers, readSpy };
}

const reqOf = (teamIds: string[]): Req => ({
  user: { tenantId: TEST_TENANT_ID, userId: TEST_USER_ID, teamId: teamIds[0] ?? null, teamIds },
});

const READ_PATHS = Object.entries(READ_ROUTES).flatMap(([route, entry]) =>
  entry.reads.map((read) => [`${route} (${read.entity} ${read.key})`, read] as [string, ReadPath]),
);

describe('Projects read routes — membership (ALY-15 AC-15 / AC-05 / BR-03)', () => {
  const SELECT = `${ClientModule.projects}:${ModuleAction.select}`;
  const MANAGE = `${ClientModule.projects}:${ModuleAction.manage}`;

  it('the route table lists exactly the GET routes registered on the Projects controllers', () => {
    expect(registeredGetRoutes(CONTROLLERS)).toEqual(Object.keys(READ_ROUTES).sort());
  });

  it('every route that is not an unfiltered list has at least one project-entity read path', () => {
    const withoutReads = Object.entries(READ_ROUTES)
      .filter(([, entry]) => !entry.unfilteredListScoping && entry.reads.length === 0)
      .map(([route]) => route);
    expect(withoutReads).toEqual([]);
  });

  it.each(READ_PATHS)('%s: a member gets 200 and the read assertion runs on the project of TEAM_A', async (_name, read) => {
    const world = buildWorld(new Set([SELECT]));
    await expect(read.call(world.controllers, reqOf([TEAM_A]))).resolves.toBeDefined();
    expect(world.readSpy).toHaveBeenCalledWith(
      expect.objectContaining({ teamIds: [TEAM_A] }),
      expect.objectContaining({ team_id: TEAM_A }),
      { entity: read.entity, idOrKey: read.key },
    );
  });

  it.each(READ_PATHS)('%s: a non-member without manage gets the 404 of a missing key', async (_name, read) => {
    const world = buildWorld(new Set([SELECT]));
    const denied = await read.call(world.controllers, reqOf(['team-c'])).then(
      () => null,
      (e) => e,
    );
    const missing = notFound(read.entity, read.key);
    expect(denied).not.toBeNull();
    expect(denied.getStatus()).toBe(404);
    expect(denied.getResponse()).toEqual(missing.getResponse());
    expect(JSON.stringify(denied.getResponse())).not.toContain(TEAM_A);
  });

  it.each(READ_PATHS)('%s: a non-member with projects:manage gets 200', async (_name, read) => {
    const world = buildWorld(new Set([SELECT, MANAGE]));
    await expect(read.call(world.controllers, reqOf(['team-c']))).resolves.toBeDefined();
  });
});
