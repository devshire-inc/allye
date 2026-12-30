import { ForbiddenException } from '@nestjs/common';
import { TaskTransitionsService } from '../../../../modules/tasks/task-transitions.service.js';
import { TasksService } from '../../../../modules/tasks/tasks.service.js';
import { TaskAction } from '../../../../modules/tasks/domain/task-state-machine.js';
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
  taskWithContext,
  TEST_EPIC_ID,
  TEST_SPEC_ID,
  TEST_TASK_ID,
  TEST_TEAM_ID,
  TEST_USER_ID,
} from './tasks-test-helpers.js';

describe('TaskTransitionsService', () => {
  let tx: any;
  let prisma: any;
  let repository: ReturnType<typeof createMockTasksRepository>;
  let specsRepository: ReturnType<typeof createMockSpecsRepositoryForTasks>;
  let access: ReturnType<typeof createMockAccess>;
  let recorder: ReturnType<typeof createMockRecorder>;
  let publisher: ReturnType<typeof createMockPublisher>;
  let progress: ReturnType<typeof createMockProgress>;
  let insights: { uncoveredAcKeys: jest.Mock };
  let service: TaskTransitionsService;

  const arrange = (overrides: any = {}, spec: any = {}) => repository.findByIdOrKey.mockResolvedValue(taskWithContext(overrides, spec));
  const changes = () => recorder.recordInTx.mock.calls[0][2] as Array<Record<string, any>>;
  const updateData = () => repository.update.mock.calls[0][2];

  beforeEach(() => {
    tx = {};
    prisma = createTxPrisma(tx);
    repository = createMockTasksRepository();
    specsRepository = createMockSpecsRepositoryForTasks();
    access = createMockAccess();
    recorder = createMockRecorder();
    publisher = createMockPublisher();
    progress = createMockProgress();
    insights = { uncoveredAcKeys: jest.fn(async () => ['AC-03']) };
    const tasks = new TasksService(
      prisma,
      repository as any,
      specsRepository as any,
      access as any,
      recorder as any,
      publisher as any,
      createMockSpecsService() as any,
      progress as any,
    );
    service = new TaskTransitionsService(
      prisma,
      repository as any,
      specsRepository as any,
      recorder as any,
      publisher as any,
      progress as any,
      insights as any,
      tasks,
    );
  });

  it('start locks epic → spec → task, assigns the caller when unassigned and returns warnings', async () => {
    arrange({ status: 'todo' });
    progress.recalcFromTasks.mockResolvedValue({
      spec: { id: TEST_SPEC_ID, key: 'ALY-2', from: 'approved', to: 'in_progress' },
      epic: { changed: true, epicId: TEST_EPIC_ID, key: 'ALY-1', from: 'planned', to: 'in_progress' },
    });
    const result = await service.start(projectsCtx({ source: 'mcp' }), 'ALY-2.1');

    const lockOrder = [specsRepository.lockSpecChain.mock.invocationCallOrder[0], repository.lockTask.mock.invocationCallOrder[0]];
    expect(lockOrder[0]).toBeLessThan(lockOrder[1]);
    expect(specsRepository.lockSpecChain).toHaveBeenCalledWith(tx, TEST_SPEC_ID);
    expect(repository.dependenciesOf).toHaveBeenCalledWith(tx, TEST_TASK_ID);
    expect(updateData()).toEqual({ status: 'in_progress', started_at: expect.any(Date), assignee_id: TEST_USER_ID });
    expect(changes()).toEqual([
      { event_type: 'status_changed', field: 'status', old_value: 'todo', new_value: 'in_progress', metadata: { action: 'start' } },
      { event_type: 'assignment_changed', field: 'assignee_id', old_value: null, new_value: TEST_USER_ID, metadata: { automatic: true, action: 'start' } },
    ]);
    expect(progress.recalcFromTasks).toHaveBeenCalledWith(tx, TEST_SPEC_ID, expect.objectContaining({ source: 'mcp' }), { task_key: 'ALY-2.1', action: 'start' });
    expect(publisher.publish).toHaveBeenCalledWith(expect.anything(), TEST_TEAM_ID, 'task.status_changed', expect.objectContaining({
      id: TEST_TASK_ID, key: 'ALY-2.1', from: 'todo', to: 'in_progress', action: 'start', spec_id: TEST_SPEC_ID, epic_id: TEST_EPIC_ID,
    }));
    expect(progress.publish).toHaveBeenCalled();
    expect(result).toMatchObject({
      transition: { action: 'start', from: 'todo', to: 'in_progress' },
      spec_transition: { key: 'ALY-2', from: 'approved', to: 'in_progress' },
      epic_transition: { key: 'ALY-1', from: 'planned', to: 'in_progress' },
      warnings: { uncovered_acs: ['AC-03'] },
    });
  });

  it('start keeps an existing assignee and started_at', async () => {
    arrange({ status: 'todo', assignee_id: MEMBER_ID, started_at: new Date('2026-09-01') });
    const result = await service.start(projectsCtx(), 'ALY-2.1');
    expect(updateData()).toEqual({ status: 'in_progress' });
    expect(changes()).toHaveLength(1);
    expect(result.spec_transition).toBeUndefined();
    expect(result.epic_transition).toBeUndefined();
  });

  it('start blocked by open dependency with actionable message', async () => {
    arrange({ status: 'todo' });
    repository.dependenciesOf.mockResolvedValue([{ id: 'd1', key: 'ALY-2.3', title: 'Base', status: 'in_progress' }]);
    await expect(service.start(projectsCtx(), 'ALY-2.1')).rejects.toMatchObject({
      status: 422,
      response: { code: 'TASK_BLOCKED', message: 'task ALY-2.1 blocked by ALY-2.3 (in_progress)' },
    });
    expect(repository.update).not.toHaveBeenCalled();
  });

  it('start not blocked by cancelled dependency', async () => {
    arrange({ status: 'todo' });
    repository.dependenciesOf.mockResolvedValue([{ id: 'd1', key: 'ALY-2.3', title: 'Base', status: 'cancelled' }]);
    await expect(service.start(projectsCtx(), 'ALY-2.1')).resolves.toMatchObject({ transition: { to: 'in_progress' } });
  });

  it('start rejected when spec is in_review', async () => {
    arrange({ status: 'todo' }, { status: 'in_review' });
    await expect(service.start(projectsCtx(), 'ALY-2.1')).rejects.toMatchObject({ status: 422, response: { code: 'TASK_SPEC_NOT_STARTABLE' } });
  });

  it('omits uncovered_acs when the spec is cancelled', async () => {
    arrange({ status: 'todo' }, { status: 'cancelled' });
    const result = await service.cancel(projectsCtx(), 'ALY-2.1');
    expect(result.transition).toMatchObject({ action: 'cancel', to: 'cancelled' });
    expect(result.warnings).toEqual({});
  });

  it('start succeeds with uncovered ACs and returns warning (D-29)', async () => {
    arrange({ status: 'todo' });
    insights.uncoveredAcKeys.mockResolvedValue(['AC-01', 'AC-02']);
    const result = await service.start(projectsCtx(), 'ALY-2.1');
    expect(result.warnings).toEqual({ uncovered_acs: ['AC-01', 'AC-02'] });
  });

  it('complete sets completed_at and records the comment', async () => {
    arrange({ status: 'in_review' });
    await service.complete(projectsCtx(), 'ALY-2.1', { comment: 'LGTM' });
    expect(updateData()).toEqual({ status: 'done', completed_at: expect.any(Date) });
    expect(changes()[0].metadata).toEqual({ action: 'complete', comment: 'LGTM' });
  });

  it('complete returns the dependents that became ready as unblocked', async () => {
    arrange({ status: 'in_review' });
    repository.readyDependentsOf.mockResolvedValue([{ id: 't-2', key: 'ALY-2.2', title: 'Next' }]);
    const result = await service.complete(projectsCtx(), 'ALY-2.1');
    expect(result.unblocked).toEqual([{ id: 't-2', key: 'ALY-2.2', title: 'Next' }]);
    expect(repository.readyDependentsOf).toHaveBeenCalledWith(prisma, expect.any(String), TEST_TASK_ID);
  });

  it('complete without ready dependents returns unblocked: []; start has no unblocked', async () => {
    arrange({ status: 'in_review' });
    expect((await service.complete(projectsCtx(), 'ALY-2.1')).unblocked).toEqual([]);
    repository.findByIdOrKey.mockReset();
    arrange({ status: 'todo' });
    const started = await service.start(projectsCtx(), 'ALY-2.1');
    expect(started).not.toHaveProperty('unblocked');
  });

  it('complete of last task finishes spec and epic', async () => {
    arrange({ status: 'in_review' });
    progress.recalcFromTasks.mockResolvedValue({
      spec: { key: 'ALY-2', from: 'in_progress', to: 'done' },
      epic: { changed: true, epicId: TEST_EPIC_ID, key: 'ALY-1', from: 'in_progress', to: 'done' },
    });
    const result = await service.complete(projectsCtx(), 'ALY-2.1');
    expect(result.spec_transition).toEqual({ key: 'ALY-2', from: 'in_progress', to: 'done' });
    expect(result.epic_transition).toEqual({ key: 'ALY-1', from: 'in_progress', to: 'done' });
  });

  it('complete from in_progress is rejected (must pass in_review)', async () => {
    arrange({ status: 'in_progress' });
    await expect(service.complete(projectsCtx(), 'ALY-2.1')).rejects.toMatchObject({
      status: 409,
      response: { code: 'TASK_INVALID_TRANSITION', details: { from: 'in_progress', action: 'complete', allowed_actions: ['stop', 'submit', 'cancel'] } },
    });
  });

  it('reopen done task clears completed_at (spec reopen comes from the recalculator)', async () => {
    arrange({ status: 'done', completed_at: new Date() }, { status: 'done' });
    progress.recalcFromTasks.mockResolvedValue({ spec: { key: 'ALY-2', from: 'done', to: 'in_progress' }, epic: { changed: false, epicId: TEST_EPIC_ID } });
    const result = await service.reopen(projectsCtx(), 'ALY-2.1');
    expect(updateData()).toEqual({ status: 'in_progress', completed_at: null });
    expect(result).toMatchObject({ transition: { from: 'done', to: 'in_progress' }, spec_transition: { from: 'done', to: 'in_progress' } });
    expect(result.epic_transition).toBeUndefined();
  });

  it('reopen cancelled task → todo', async () => {
    arrange({ status: 'cancelled' });
    const result = await service.reopen(projectsCtx(), 'ALY-2.1');
    expect(result.transition).toEqual({ action: 'reopen', from: 'cancelled', to: 'todo' });
  });

  it.each<[TaskAction, string, string]>([
    ['stop', 'in_progress', 'todo'],
    ['submit', 'in_progress', 'in_review'],
    ['request-changes', 'in_review', 'in_progress'],
    ['cancel', 'todo', 'cancelled'],
    ['cancel', 'in_progress', 'cancelled'],
    ['cancel', 'in_review', 'cancelled'],
  ])('%s from %s → %s', async (action, from, to) => {
    arrange({ status: from });
    const method = { stop: 'stop', submit: 'submit', 'request-changes': 'requestChanges', cancel: 'cancel' }[action as string] as keyof TaskTransitionsService;
    const result = await (service[method] as any)(projectsCtx(), 'ALY-2.1');
    expect(result.transition).toEqual({ action, from, to });
    expect(updateData()).toEqual({ status: to });
  });

  it('cancel allowed from todo/in_progress/in_review only', async () => {
    arrange({ status: 'done' });
    await expect(service.cancel(projectsCtx(), 'ALY-2.1')).rejects.toMatchObject({ response: { code: 'TASK_INVALID_TRANSITION' } });
  });

  it('any team member can transition (no owner/assignee rule) and other teams get 403', async () => {
    arrange({ status: 'todo', assignee_id: MEMBER_ID, created_by: MEMBER_ID });
    await expect(service.start(projectsCtx({ userId: 'someone-else' }), 'ALY-2.1')).resolves.toBeDefined();
    access.assertCanWrite.mockRejectedValue(new ForbiddenException());
    await expect(service.start(projectsCtx({ teamId: 'other-team' }), 'ALY-2.1')).rejects.toBeInstanceOf(ForbiddenException);
  });
});
