import { TaskDependenciesService } from '../../../../modules/tasks/task-dependencies.service.js';
import { TasksService } from '../../../../modules/tasks/tasks.service.js';
import { ProjectAccessService } from '../../../../modules/projects/shared/project-access.service.js';
import {
  createMockAccess,
  createMockPublisher,
  createMockRecorder,
  createTxPrisma,
  projectsCtx,
} from '../projects/projects-test-helpers.js';
import {
  createMockProgress,
  createMockSpecsRepositoryForTasks,
  createMockSpecsService,
  createMockTasksRepository,
  OTHER_TASK_ID,
  taskProject,
  taskWithContext,
  teamLabel,
  TEST_PROJECT_ID,
  TEST_TASK_ID,
  TEST_TEAM_ID,
  THIRD_TASK_ID,
} from './tasks-test-helpers.js';

describe('TaskDependenciesService', () => {
  let tx: any;
  let repository: ReturnType<typeof createMockTasksRepository>;
  let specsRepository: ReturnType<typeof createMockSpecsRepositoryForTasks>;
  let recorder: ReturnType<typeof createMockRecorder>;
  let publisher: ReturnType<typeof createMockPublisher>;
  let service: TaskDependenciesService;

  const target = { id: OTHER_TASK_ID, key: 'ALY-2.2', title: 'Base', status: 'todo', project_id: TEST_PROJECT_ID };

  beforeEach(() => {
    tx = {};
    const prisma = createTxPrisma(tx);
    repository = createMockTasksRepository();
    specsRepository = createMockSpecsRepositoryForTasks();
    recorder = createMockRecorder();
    publisher = createMockPublisher();
    const tasks = new TasksService(
      prisma as any,
      repository as any,
      specsRepository as any,
      createMockAccess() as any,
      recorder as any,
      publisher as any,
      createMockSpecsService() as any,
      createMockProgress() as any,
    );
    service = new TaskDependenciesService(prisma as any, repository as any, specsRepository as any, recorder as any, publisher as any, tasks);
    repository.findManyByIdsOrKeys.mockResolvedValue([target]);
  });

  it('adds a dependency under the project graph lock and returns sorted lists', async () => {
    repository.listDependencies.mockResolvedValue({
      depends_on: [
        { id: 'x', key: 'ALY-2.10', title: 'x', status: 'todo' },
        { id: 'y', key: 'ALY-2.2', title: 'y', status: 'todo' },
      ],
      blocks: [],
    });
    const result = await service.add(projectsCtx(), 'ALY-2.1', 'ALY-2.2');
    expect(specsRepository.lockProjectGraph).toHaveBeenCalledWith(tx, TEST_PROJECT_ID);
    expect(repository.addDependencies).toHaveBeenCalledWith(tx, [{ task_id: TEST_TASK_ID, depends_on_task_id: OTHER_TASK_ID }]);
    expect(recorder.recordInTx.mock.calls[0][2]).toEqual([
      { event_type: 'dependency_added', field: 'depends_on', new_value: 'ALY-2.2', metadata: { depends_on_task_id: OTHER_TASK_ID, depends_on_key: 'ALY-2.2' } },
    ]);
    expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'task.dependencies_changed', expect.objectContaining({ action: 'added', depends_on_key: 'ALY-2.2' }));
    expect(result.depends_on.map((d) => d.key)).toEqual(['ALY-2.2', 'ALY-2.10']);
  });

  it('idempotent add', async () => {
    repository.listProjectEdges.mockResolvedValue([{ from: TEST_TASK_ID, to: OTHER_TASK_ID }]);
    await service.add(projectsCtx(), 'ALY-2.1', OTHER_TASK_ID);
    expect(repository.addDependencies).not.toHaveBeenCalled();
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('rejects cycle with key path', async () => {
    repository.listProjectEdges.mockResolvedValue([
      { from: OTHER_TASK_ID, to: THIRD_TASK_ID },
      { from: THIRD_TASK_ID, to: TEST_TASK_ID },
    ]);
    repository.taskKeysByIds.mockResolvedValue(new Map([[TEST_TASK_ID, 'ALY-2.1'], [OTHER_TASK_ID, 'ALY-2.2'], [THIRD_TASK_ID, 'ALY-2.3']]));
    await expect(service.add(projectsCtx(), 'ALY-2.1', 'ALY-2.2')).rejects.toMatchObject({
      status: 422,
      response: { code: 'DEPENDENCY_CYCLE', message: 'dependency would create a cycle: ALY-2.1 → ALY-2.2 → ALY-2.3 → ALY-2.1', details: { path: ['ALY-2.1', 'ALY-2.2', 'ALY-2.3', 'ALY-2.1'] } },
    });
  });

  it('rejects other project', async () => {
    repository.findManyByIdsOrKeys.mockResolvedValue([{ ...target, key: 'OTH-1.1', project_id: 'other-project' }]);
    await expect(service.add(projectsCtx(), 'ALY-2.1', 'oth-1.1')).rejects.toMatchObject({
      response: { code: 'DEPENDENCY_CROSS_PROJECT', details: { task_key: 'ALY-2.1', depends_on_key: 'OTH-1.1' } },
    });
  });

  it('removes a link idempotently', async () => {
    repository.findByIdOrKey.mockResolvedValueOnce(taskWithContext()).mockResolvedValueOnce(taskWithContext({ id: OTHER_TASK_ID, key: 'ALY-2.2' }));
    repository.removeDependency.mockResolvedValue(1);
    await service.remove(projectsCtx(), 'ALY-2.1', 'ALY-2.2');
    expect(recorder.recordInTx.mock.calls[0][2][0]).toMatchObject({ event_type: 'dependency_removed', old_value: 'ALY-2.2' });
    expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'task.dependencies_changed', expect.objectContaining({ action: 'removed' }));

    publisher.publish.mockClear();
    recorder.recordInTx.mockClear();
    repository.removeDependency.mockResolvedValue(0);
    await service.remove(projectsCtx(), 'ALY-2.1', 'ALY-2.2');
    expect(recorder.recordInTx).not.toHaveBeenCalled();
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  it('remove 404 when the target does not exist; list returns both directions', async () => {
    repository.findByIdOrKey.mockResolvedValueOnce(taskWithContext()).mockResolvedValueOnce(null);
    await expect(service.remove(projectsCtx(), 'ALY-2.1', 'ALY-2.99')).rejects.toMatchObject({ response: { code: 'TASK_NOT_FOUND' } });
    repository.listDependencies.mockResolvedValue({ depends_on: [], blocks: [{ id: 'b', key: 'ALY-2.5', title: 'b', status: 'todo' }] });
    expect(await service.list(projectsCtx(), 'ALY-2.1')).toEqual({ depends_on: [], blocks: [{ id: 'b', key: 'ALY-2.5', title: 'b', status: 'todo' }], team: teamLabel });
  });

  describe('ALY-24 AC-11 / BR-05: responses carry the team label of the task project', () => {
    const expectedTeam = { id: TEST_TEAM_ID, name: 'Core', prefix: 'CORE' };

    beforeEach(() => {
      repository.findByIdOrKey.mockReset();
      repository.findByIdOrKey.mockImplementation(async (_c: unknown, _t: string, idOrKey: string) =>
        idOrKey === 'ALY-2.2' ? taskWithContext({ id: OTHER_TASK_ID, key: 'ALY-2.2' }) : taskWithContext(),
      );
    });

    it('GET list includes team {id,name,prefix} next to the existing lists', async () => {
      repository.listDependencies.mockResolvedValue({ depends_on: [], blocks: [{ id: 'b', key: 'ALY-2.5', title: 'b', status: 'todo' }] });
      expect(await service.list(projectsCtx(), 'ALY-2.1')).toEqual({
        depends_on: [],
        blocks: [{ id: 'b', key: 'ALY-2.5', title: 'b', status: 'todo' }],
        team: expectedTeam,
      });
    });

    it('add includes the team label', async () => {
      const result = await service.add(projectsCtx(), 'ALY-2.1', 'ALY-2.2');
      expect(result.team).toEqual(expectedTeam);
    });

    it('remove includes the team label (also when nothing was removed)', async () => {
      repository.removeDependency.mockResolvedValue(0);
      const result = await service.remove(projectsCtx(), 'ALY-2.1', 'ALY-2.2');
      expect(result.team).toEqual(expectedTeam);
    });

    it('returns only id, name and prefix of the team', async () => {
      repository.findByIdOrKey.mockImplementation(async () => ({ ...taskWithContext(), project: { ...taskProject, team: { ...teamLabel, tenant_id: 'secret' } } }));
      expect((await service.list(projectsCtx(), 'ALY-2.1')).team).toEqual(expectedTeam);
    });
  });
});

/**
 * ALY-15 BR-03 / D-18: a dependency target in a project the caller cannot read
 * behaves exactly like a missing task (TASK_NOT_FOUND with the caller's key), never
 * DEPENDENCY_CROSS_PROJECT. Real ProjectAccessService; the caller is a member of TEST_TEAM_ID only.
 */
describe('TaskDependenciesService — targets in another team (ALY-15)', () => {
  let grants: Set<string>;
  let prisma: any;
  let repository: ReturnType<typeof createMockTasksRepository>;
  let service: TaskDependenciesService;
  let tasks: TasksService;
  const foreignProject = { id: 'other-project', key: 'OTH', team_id: 'team-b', status: 'active' as const };
  const ctx = () => projectsCtx({ teamIds: [TEST_TEAM_ID] });

  beforeEach(() => {
    grants = new Set(['projects:select', 'projects:update']);
    prisma = createTxPrisma({});
    prisma.project = { findFirst: jest.fn(async () => ({ team_id: 'team-b' })) };
    repository = createMockTasksRepository();
    repository.findManyByIdsOrKeys.mockResolvedValue([
      { id: OTHER_TASK_ID, key: 'OTH-1.1', title: 'x', status: 'todo', project_id: foreignProject.id },
    ]);
    repository.findByIdOrKey.mockImplementation(async (_c: unknown, _t: string, idOrKey: string) =>
      idOrKey === 'OTH-1.1' ? { ...taskWithContext({ id: OTHER_TASK_ID, key: 'OTH-1.1' }), project: foreignProject } : taskWithContext(),
    );
    const permissions = { hasPermission: jest.fn(async (_u: string, _t: string, m: string, a: string) => grants.has(`${m}:${a}`)) };
    const access = new ProjectAccessService(prisma, permissions as any);
    jest.spyOn(access, 'assertCanWrite').mockResolvedValue(undefined);
    tasks = new TasksService(
      prisma,
      repository as any,
      createMockSpecsRepositoryForTasks() as any,
      access,
      createMockRecorder() as any,
      createMockPublisher() as any,
      createMockSpecsService() as any,
      createMockProgress() as any,
    );
    service = new TaskDependenciesService(prisma, repository as any, createMockSpecsRepositoryForTasks() as any, createMockRecorder() as any, createMockPublisher() as any, tasks);
  });

  it('add: an unreadable target gets TASK_NOT_FOUND with the key the caller sent', async () => {
    await expect(service.add(ctx(), 'ALY-2.1', 'oth-1.1')).rejects.toMatchObject({
      status: 404,
      response: { code: 'TASK_NOT_FOUND', details: { id: 'oth-1.1' } },
    });
  });

  it('remove: an unreadable target gets TASK_NOT_FOUND and nothing is removed', async () => {
    await expect(service.remove(ctx(), 'ALY-2.1', 'OTH-1.1')).rejects.toMatchObject({
      status: 404,
      response: { code: 'TASK_NOT_FOUND', details: { id: 'OTH-1.1' } },
    });
    expect(repository.removeDependency).not.toHaveBeenCalled();
  });

  it('a manager still gets DEPENDENCY_CROSS_PROJECT', async () => {
    grants.add('projects:manage');
    await expect(service.add(ctx(), 'ALY-2.1', 'oth-1.1')).rejects.toMatchObject({
      response: { code: 'DEPENDENCY_CROSS_PROJECT', details: { depends_on_key: 'OTH-1.1' } },
    });
  });

  describe('several refs: one ordered pass, so the named key never depends on another team', () => {
    const unreadable = { id: OTHER_TASK_ID, key: 'OTH-1.1', title: 'u', status: 'todo', project_id: 'other-project' };
    const readableForeign = { id: THIRD_TASK_ID, key: 'MNG-1.1', title: 'r', status: 'todo', project_id: 'readable-project' };
    const resolve = (refs: string[]) => tasks.resolveDependencyTargets(ctx(), TEST_PROJECT_ID, refs, 'ALY-2.1');
    const notFoundFor = (id: string) => ({ status: 404, response: { code: 'TASK_NOT_FOUND', details: { id } } });

    beforeEach(() => {
      repository.findManyByIdsOrKeys.mockResolvedValue([unreadable, readableForeign]);
      prisma.project.findFirst.mockImplementation(async ({ where }: any) =>
        where.id === 'readable-project' ? { team_id: TEST_TEAM_ID } : { team_id: 'team-b' },
      );
    });

    it('[unreadable, missing] names the unreadable ref, exactly as if it were missing', async () => {
      await expect(resolve(['OTH-1.1', 'NOPE-9.9'])).rejects.toMatchObject(notFoundFor('OTH-1.1'));
    });

    it('[missing, unreadable] names the missing ref', async () => {
      await expect(resolve(['NOPE-9.9', 'OTH-1.1'])).rejects.toMatchObject(notFoundFor('NOPE-9.9'));
    });

    it('mixed foreign targets: an unreadable ref wins over a readable foreign one, in any order', async () => {
      await expect(resolve(['MNG-1.1', 'OTH-1.1'])).rejects.toMatchObject(notFoundFor('OTH-1.1'));
      await expect(resolve(['OTH-1.1', 'MNG-1.1'])).rejects.toMatchObject(notFoundFor('OTH-1.1'));
    });

    it('a readable foreign ref alone still gets DEPENDENCY_CROSS_PROJECT', async () => {
      await expect(resolve(['MNG-1.1'])).rejects.toMatchObject({
        response: { code: 'DEPENDENCY_CROSS_PROJECT', details: { depends_on_key: 'MNG-1.1' } },
      });
    });
  });
});
