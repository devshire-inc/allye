import { ForbiddenException } from '@nestjs/common';
import { TaskBulkUpdateService, toBulkError } from '../../../../modules/tasks/task-bulk-update.service.js';
import { TaskTransitionsService } from '../../../../modules/tasks/task-transitions.service.js';
import { TasksService } from '../../../../modules/tasks/tasks.service.js';
import { domainError } from '../../../../modules/projects/shared/projects-errors.js';
import { createMockProject } from '../../../factories.js';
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
  taskWithContext,
  TEST_PROJECT_ID,
  TEST_TASK_ID,
  TEST_TEAM_ID,
  THIRD_TASK_ID,
} from './tasks-test-helpers.js';

describe('TaskBulkUpdateService', () => {
  let repository: ReturnType<typeof createMockTasksRepository>;
  let access: ReturnType<typeof createMockAccess>;
  let recorder: ReturnType<typeof createMockRecorder>;
  let publisher: ReturnType<typeof createMockPublisher>;
  let specs: ReturnType<typeof createMockSpecsService>;
  let service: TaskBulkUpdateService;

  /** Tasks by id: ALY-2.1 todo, ALY-2.2 done, ALY-2.3 in_review. */
  const tasks: Record<string, ReturnType<typeof taskWithContext>> = {};

  beforeEach(() => {
    const tx = {};
    const prisma: any = createTxPrisma(tx);
    repository = createMockTasksRepository();
    access = createMockAccess();
    recorder = createMockRecorder();
    publisher = createMockPublisher();
    specs = createMockSpecsService();
    const progress = createMockProgress();
    const specsRepository = createMockSpecsRepositoryForTasks();

    tasks[TEST_TASK_ID] = taskWithContext({ id: TEST_TASK_ID, key: 'ALY-2.1', status: 'todo' });
    tasks[OTHER_TASK_ID] = taskWithContext({ id: OTHER_TASK_ID, key: 'ALY-2.2', status: 'done' });
    tasks[THIRD_TASK_ID] = taskWithContext({ id: THIRD_TASK_ID, key: 'ALY-2.3', status: 'in_review' });
    repository.findByIdOrKey.mockImplementation(async (_c: unknown, _t: string, ref: string) =>
      Object.values(tasks).find((t) => t.id === ref || t.key === ref.toUpperCase()) ?? null,
    );
    repository.findManyByIdsOrKeys.mockImplementation(async (_c: unknown, _t: string, refs: string[]) =>
      Object.values(tasks)
        .filter((t) => refs.some((r) => r.toLowerCase() === t.id || r.toUpperCase() === t.key))
        .map((t) => ({ id: t.id, key: t.key, title: t.title, status: t.status, project_id: t.project_id })),
    );
    access.loadProjectOrFail.mockResolvedValue(createMockProject({ id: TEST_PROJECT_ID, team_id: TEST_TEAM_ID }));

    const tasksService = new TasksService(
      prisma,
      repository as any,
      specsRepository as any,
      access as any,
      recorder as any,
      publisher as any,
      specs as any,
      progress as any,
    );
    const transitions = new TaskTransitionsService(
      prisma,
      repository as any,
      specsRepository as any,
      recorder as any,
      publisher as any,
      progress as any,
      { uncoveredAcKeys: jest.fn(async () => []) } as any,
      tasksService,
    );
    service = new TaskBulkUpdateService(prisma, repository as any, access as any, tasksService, transitions);
  });

  it('set: applies per task, done tasks fail with TASK_READ_ONLY, unknown refs with TASK_NOT_FOUND (200, not all-or-nothing)', async () => {
    const result = await service.bulkUpdate(projectsCtx({ source: 'mcp' }), {
      task_ids: ['ALY-2.1', 'aly-2.2', 'ALY-9.9', TEST_TASK_ID],
      set: { priority: 'high' },
    });

    expect(result.results).toEqual([
      expect.objectContaining({ ref: 'ALY-2.1', id: TEST_TASK_ID, key: 'ALY-2.1', ok: true, task: expect.objectContaining({ id: TEST_TASK_ID }) }),
      expect.objectContaining({ ref: 'aly-2.2', id: OTHER_TASK_ID, key: 'ALY-2.2', ok: false, error: expect.objectContaining({ code: 'TASK_READ_ONLY' }) }),
      { ref: 'ALY-9.9', id: null, key: null, ok: false, error: { code: 'TASK_NOT_FOUND', message: 'task ALY-9.9 not found', details: { id: 'ALY-9.9' } } },
    ]);
    // Same task by key and by UUID is applied once.
    expect(repository.update).toHaveBeenCalledTimes(1);
    expect(repository.update).toHaveBeenCalledWith(expect.anything(), TEST_TASK_ID, { priority: 'high' });
    expect(recorder.recordInTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ entityId: TEST_TASK_ID, source: 'mcp' }),
      [expect.objectContaining({ event_type: 'priority_changed', old_value: 'medium', new_value: 'high' })],
    );
    expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'task.updated', expect.objectContaining({ id: TEST_TASK_ID, fields: ['priority'] }));
    expect(access.assertCanWrite).toHaveBeenCalled();
    expect(access.assertNotArchived).toHaveBeenCalled();
  });

  it('transition: runs the single-task transition per task with its guards', async () => {
    const result = await service.bulkUpdate(projectsCtx(), { task_ids: ['ALY-2.1', 'ALY-2.3'], transition: 'complete' });
    expect(result.results[0]).toMatchObject({ key: 'ALY-2.1', ok: false, error: { code: 'TASK_INVALID_TRANSITION', details: { from: 'todo', action: 'complete' } } });
    expect(result.results[1]).toMatchObject({ key: 'ALY-2.3', ok: true, task: { id: THIRD_TASK_ID } });
    expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'task.status_changed', expect.objectContaining({ id: THIRD_TASK_ID, from: 'in_review', to: 'done', action: 'complete' }));
  });

  it('checks a new assignee once against the team; null unassigns', async () => {
    await service.bulkUpdate(projectsCtx(), { task_ids: ['ALY-2.1'], set: { assignee_id: MEMBER_ID.toUpperCase() } });
    expect(specs.assertTeamMembers).toHaveBeenCalledWith(TEST_TEAM_ID, [MEMBER_ID]);
    specs.assertTeamMembers.mockClear();
    tasks[TEST_TASK_ID] = taskWithContext({ id: TEST_TASK_ID, key: 'ALY-2.1', assignee_id: MEMBER_ID });
    const result = await service.bulkUpdate(projectsCtx(), { task_ids: ['ALY-2.1'], set: { assignee_id: null } });
    expect(result.results[0].ok).toBe(true);
    expect(repository.update).toHaveBeenLastCalledWith(expect.anything(), TEST_TASK_ID, { assignee_id: null });
    expect(specs.assertTeamMembers).not.toHaveBeenCalled();
  });

  it.each([
    [{ task_ids: ['ALY-2.1'] }, 'exactly one'],
    [{ task_ids: ['ALY-2.1'], set: { priority: 'low' }, transition: 'start' }, 'exactly one'],
    [{ task_ids: ['ALY-2.1'], set: {} }, 'assignee_id and/or priority'],
    [{ task_ids: [], transition: 'start' }, 'between 1 and 100'],
    [{ task_ids: [' '], transition: 'start' }, 'between 1 and 100'],
    [{ task_ids: Array.from({ length: 101 }, (_, i) => `ALY-2.${i + 1}`), transition: 'start' }, 'between 1 and 100'],
  ])('422 BULK_INVALID for %j', async (dto, message) => {
    await expect(service.bulkUpdate(projectsCtx(), dto as any)).rejects.toMatchObject({ code: 'BULK_INVALID', message: expect.stringContaining(message) });
    expect(repository.findManyByIdsOrKeys).not.toHaveBeenCalled();
  });

  it('100 distinct refs are accepted (duplicates do not count)', async () => {
    const ids = [...Array.from({ length: 100 }, (_, i) => `ALY-3.${i + 1}`), 'aly-3.1'];
    const result = await service.bulkUpdate(projectsCtx(), { task_ids: ids, transition: 'start' });
    expect(result.results).toHaveLength(100);
    expect(result.results.every((r) => !r.ok && r.error.code === 'TASK_NOT_FOUND')).toBe(true);
  });

  it('rejects tasks of several projects as a whole', async () => {
    tasks[OTHER_TASK_ID] = taskWithContext({ id: OTHER_TASK_ID, key: 'OPS-1.1', project_id: 'other-project' });
    await expect(service.bulkUpdate(projectsCtx(), { task_ids: ['ALY-2.1', 'OPS-1.1'], transition: 'start' })).rejects.toMatchObject({
      code: 'BULK_INVALID',
      details: { project_ids: [TEST_PROJECT_ID, 'other-project'] },
    });
    expect(repository.update).not.toHaveBeenCalled();
  });

  it('D-24: tasks of a project the caller cannot see come back as TASK_NOT_FOUND, like missing refs (no project leak)', async () => {
    tasks[OTHER_TASK_ID] = taskWithContext({ id: OTHER_TASK_ID, key: 'OPS-1.1', project_id: 'other-project' });
    access.loadProjectOrFail.mockImplementation(async (_c: unknown, _t: string, id: string) =>
      createMockProject({ id, team_id: id === 'other-project' ? 'team-c' : TEST_TEAM_ID }),
    );
    access.assertCanRead.mockImplementation(async (_ctx: unknown, project: { team_id: string }, target: { entity: string; idOrKey: string }) => {
      if (project.team_id === 'team-c') throw domainError('TASK_NOT_FOUND', `task ${target.idOrKey} not found`);
    });
    const result = await service.bulkUpdate(projectsCtx(), { task_ids: ['ALY-2.1', 'OPS-1.1'], set: { priority: 'high' } });
    expect(result.results).toEqual([
      expect.objectContaining({ ref: 'ALY-2.1', ok: true }),
      { ref: 'OPS-1.1', id: null, key: null, ok: false, error: { code: 'TASK_NOT_FOUND', message: 'task OPS-1.1 not found', details: { id: 'OPS-1.1' } } },
    ]);
    expect(repository.update).toHaveBeenCalledTimes(1);
  });

  it('a non-404 error from the visibility check fails the whole request', async () => {
    access.assertCanRead.mockRejectedValueOnce(new ForbiddenException({ code: 'MISSING_PERMISSION', message: 'no' }));
    await expect(service.bulkUpdate(projectsCtx(), { task_ids: ['ALY-2.1'], transition: 'start' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('permission, archived project and non-member assignee fail the whole request', async () => {
    access.assertCanWrite.mockRejectedValueOnce(new ForbiddenException({ code: 'FORBIDDEN_TEAM', message: 'no' }));
    await expect(service.bulkUpdate(projectsCtx(), { task_ids: ['ALY-2.1'], transition: 'start' })).rejects.toBeInstanceOf(ForbiddenException);
    access.assertNotArchived.mockImplementationOnce(() => {
      throw domainError('PROJECT_ARCHIVED', 'archived');
    });
    await expect(service.bulkUpdate(projectsCtx(), { task_ids: ['ALY-2.1'], transition: 'start' })).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED' });
    specs.assertTeamMembers.mockRejectedValueOnce(domainError('USER_NOT_TEAM_MEMBER', 'not a member'));
    await expect(service.bulkUpdate(projectsCtx(), { task_ids: ['ALY-2.1'], set: { assignee_id: MEMBER_ID } })).rejects.toMatchObject({ code: 'USER_NOT_TEAM_MEMBER' });
    expect(repository.update).not.toHaveBeenCalled();
  });

  it('an unexpected error only fails its task', async () => {
    repository.update.mockRejectedValueOnce(new Error('boom'));
    const result = await service.bulkUpdate(projectsCtx(), { task_ids: ['ALY-2.1', 'ALY-2.3'], transition: 'cancel' });
    expect(result.results.map((r) => r.ok)).toEqual([false, true]);
    expect(result.results[0]).toMatchObject({ error: { code: 'INTERNAL_ERROR' } });
  });

  it('toBulkError keeps { code, message, details } of HttpExceptions', () => {
    expect(toBulkError(domainError('TASK_READ_ONLY', 'ro', { status: 'done' }))).toEqual({ code: 'TASK_READ_ONLY', message: 'ro', details: { status: 'done' } });
    expect(toBulkError(new ForbiddenException({ code: 'MISSING_PERMISSION', message: 'm' }))).toEqual({ code: 'MISSING_PERMISSION', message: 'm' });
    expect(toBulkError(new ForbiddenException('plain'))).toMatchObject({ code: 'HTTP_403' });
  });
});
