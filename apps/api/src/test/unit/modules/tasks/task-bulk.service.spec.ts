import { TaskBulkService } from '../../../../modules/tasks/task-bulk.service.js';
import { TasksService } from '../../../../modules/tasks/tasks.service.js';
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
  MEMBER_ID,
  OTHER_TASK_ID,
  specWithProject,
  TEST_PROJECT_ID,
  TEST_SPEC_ID,
  TEST_TEAM_ID,
  TEST_USER_ID,
} from './tasks-test-helpers.js';

const COVERAGE = { covered: [], uncovered: [{ anchor: 'AC-03', text: 'x' }], tasks_without_refs: [], deprecated_refs: [] };

describe('TaskBulkService', () => {
  let tx: any;
  let prisma: any;
  let repository: ReturnType<typeof createMockTasksRepository>;
  let specs: ReturnType<typeof createMockSpecsService>;
  let recorder: ReturnType<typeof createMockRecorder>;
  let publisher: ReturnType<typeof createMockPublisher>;
  let progress: ReturnType<typeof createMockProgress>;
  let insights: { coverage: jest.Mock };
  let service: TaskBulkService;

  const rows = () => repository.createMany.mock.calls[0][1] as Array<Record<string, any>>;

  beforeEach(() => {
    tx = {};
    prisma = createTxPrisma(tx);
    repository = createMockTasksRepository();
    const specsRepository = createMockSpecsRepositoryForTasks();
    specs = createMockSpecsService();
    recorder = createMockRecorder();
    publisher = createMockPublisher();
    progress = createMockProgress();
    insights = { coverage: jest.fn(async () => COVERAGE) };
    const tasks = new TasksService(
      prisma,
      repository as any,
      specsRepository as any,
      createMockAccess() as any,
      recorder as any,
      publisher as any,
      specs as any,
      progress as any,
    );
    service = new TaskBulkService(prisma, repository as any, specsRepository as any, recorder as any, publisher as any, progress as any, insights as any, tasks);
  });

  it('creates tasks in input order with keys, positions, temp_id dependencies and coverage', async () => {
    repository.nextPosition.mockResolvedValue(2);
    repository.findManyByIdsOrKeys.mockResolvedValue([{ id: OTHER_TASK_ID, key: 'ALY-2.9', title: 'Ext', status: 'done', project_id: TEST_PROJECT_ID }]);
    const result = await service.bulkCreate(projectsCtx(), 'ALY-2', {
      tasks: [
        { temp_id: 'b', title: 'B', depends_on_temp_ids: ['a'], depends_on_task_ids: ['ALY-2.9'], refs: ['AC-01'] },
        { temp_id: 'a', title: 'A', position: 9, assignee_id: MEMBER_ID },
      ],
    });

    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 15000 });
    expect(repository.allocateTaskKeys).toHaveBeenCalledWith(tx, TEST_SPEC_ID, 2);
    expect(rows().map((r) => [r.key, r.title, r.position, r.assignee_id])).toEqual([
      ['ALY-2.1', 'B', 2, null],
      ['ALY-2.2', 'A', 9, MEMBER_ID],
    ]);
    const [b, a] = rows();
    expect(result.temp_id_map).toEqual({ b: b.id, a: a.id });
    expect(repository.addDependencies).toHaveBeenCalledWith(tx, [
      { task_id: b.id, depends_on_task_id: a.id },
      { task_id: b.id, depends_on_task_id: OTHER_TASK_ID },
    ]);
    expect(recorder.recordInTx).toHaveBeenCalledTimes(2);
    expect(progress.recalcFromTasks).toHaveBeenCalledWith(tx, TEST_SPEC_ID, expect.anything(), { action: 'bulk-create' });
    expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'task.bulk_created', expect.objectContaining({
      id: TEST_SPEC_ID, spec_id: TEST_SPEC_ID, count: 2, task_ids: [b.id, a.id],
    }));
    expect(specs.assertTeamMembers).toHaveBeenCalledWith(TEST_TEAM_ID, [MEMBER_ID]);
    expect(result).toMatchObject({ existing: [], coverage: COVERAGE, warnings: { uncovered_acs: ['AC-03'] } });
    expect(result.created.map((t) => t.id)).toEqual([b.id, a.id]);
  });

  describe('default assignee for MCP-delegated creates (ALY-184)', () => {
    const tasksOf = (items: Array<Record<string, unknown>>) => ({ tasks: items.map((i, n) => ({ temp_id: `t${n}`, title: `T${n}`, ...i })) });

    it('AC-02: mcp assigns the caller to omitted items and keeps explicit ids and null', async () => {
      await service.bulkCreate(projectsCtx({ source: 'mcp' }), 'ALY-2', tasksOf([{}, { assignee_id: null }, { assignee_id: MEMBER_ID }]) as any);
      expect(rows().map((r) => r.assignee_id)).toEqual([TEST_USER_ID, null, MEMBER_ID]);
      expect(specs.assertTeamMembers).toHaveBeenCalledWith(TEST_TEAM_ID, [MEMBER_ID]);
    });

    it('AC-04: web source leaves omitted items unassigned', async () => {
      await service.bulkCreate(projectsCtx({ source: 'web' }), 'ALY-2', tasksOf([{}]) as any);
      expect(rows().map((r) => r.assignee_id)).toEqual([null]);
    });

    it('AC-05: mcp caller outside the project team gets unassigned items and no error', async () => {
      await service.bulkCreate(projectsCtx({ source: 'mcp', teamIds: ['other-team'] }), 'ALY-2', tasksOf([{}, {}]) as any);
      expect(rows().map((r) => r.assignee_id)).toEqual([null, null]);
    });
  });

  it('is idempotent by spec_id+title and maps temp_id of existing task for dependencies', async () => {
    repository.findBySpecAndTitles.mockResolvedValue([
      { id: 'cancelled-a', title: 'A', status: 'cancelled', created_at: new Date() },
      { id: 'existing-a', title: 'A', status: 'todo', created_at: new Date() },
    ]);
    const result = await service.bulkCreate(projectsCtx(), 'ALY-2', {
      tasks: [
        { temp_id: 'a', title: 'A', refs: ['AC-99'] },
        { temp_id: 'b', title: 'B', depends_on_temp_ids: ['a'] },
      ],
    });
    expect(repository.allocateTaskKeys).toHaveBeenCalledWith(tx, TEST_SPEC_ID, 1);
    expect(rows().map((r) => r.title)).toEqual(['B']);
    expect(repository.addDependencies).toHaveBeenCalledWith(tx, [{ task_id: rows()[0].id, depends_on_task_id: 'existing-a' }]);
    expect(result.temp_id_map.a).toBe('existing-a');
    expect(result.existing.map((t) => t.id)).toEqual(['existing-a']);
  });

  it('does not consume keys on full replay', async () => {
    repository.findBySpecAndTitles.mockResolvedValue([{ id: 'existing-a', title: 'A', status: 'done', created_at: new Date() }]);
    const result = await service.bulkCreate(projectsCtx(), 'ALY-2', { tasks: [{ temp_id: 'a', title: ' A ' }] });
    expect(repository.allocateTaskKeys).not.toHaveBeenCalled();
    expect(repository.createMany).not.toHaveBeenCalled();
    expect(progress.recalcFromTasks).not.toHaveBeenCalled();
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(result).toMatchObject({ created: [], temp_id_map: { a: 'existing-a' } });
  });

  it('rejects batch over 50', async () => {
    const tasks = Array.from({ length: 51 }, (_, i) => ({ temp_id: `t${i}`, title: `T${i}` }));
    await expect(service.bulkCreate(projectsCtx(), 'ALY-2', { tasks })).rejects.toMatchObject({
      status: 422,
      response: { code: 'BULK_INVALID', details: { items: [{ index: -1, temp_id: null, reason: 'at most 50 tasks per request (got 51)' }] } },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a temp_id cycle', async () => {
    await expect(
      service.bulkCreate(projectsCtx(), 'ALY-2', {
        tasks: [
          { temp_id: 'a', title: 'A', depends_on_temp_ids: ['b'] },
          { temp_id: 'b', title: 'B', depends_on_temp_ids: ['a'] },
        ],
      }),
    ).rejects.toMatchObject({ response: { code: 'DEPENDENCY_CYCLE', details: { path: ['a', 'b', 'a'] } } });
  });

  it('validates refs of new items all at once with per-item details', async () => {
    await expect(
      service.bulkCreate(projectsCtx(), 'ALY-2', {
        tasks: [
          { temp_id: 'a', title: 'A', refs: ['AC-01', 'AC-09'] },
          { temp_id: 'b', title: 'B', refs: ['AC-02', 'AC-09'] },
          { temp_id: 'c', title: 'C', refs: ['BR-01'] },
        ],
      }),
    ).rejects.toMatchObject({
      status: 422,
      response: {
        code: 'TASK_INVALID_REFS',
        details: {
          unknown: ['AC-09'],
          deprecated: ['AC-02'],
          valid: ['AC-01', 'BR-01'],
          items: [
            { index: 0, temp_id: 'a', unknown: ['AC-09'], deprecated: [] },
            { index: 1, temp_id: 'b', unknown: ['AC-09'], deprecated: ['AC-02'] },
          ],
        },
      },
    });
    expect(repository.createMany).not.toHaveBeenCalled();
  });

  it('rejects specs that do not accept tasks', async () => {
    specs.loadOrFail.mockResolvedValue(specWithProject({ status: 'cancelled' }));
    await expect(service.bulkCreate(projectsCtx(), 'ALY-2', { tasks: [{ temp_id: 'a', title: 'A' }] })).rejects.toMatchObject({
      response: { code: 'SPEC_NOT_ACCEPTING_TASKS' },
    });
  });
});
