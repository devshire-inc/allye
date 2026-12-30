import { SpecStatus, TaskStatus } from '@prisma/client';
import {
  allowedTaskActions,
  assertTaskEditable,
  assertTaskTransition,
  blockersOf,
  isBlocked,
  TASK_ACTIONS,
  TaskAction,
} from '../../../../../modules/tasks/domain/task-state-machine.js';

const task = (status: TaskStatus) => ({ key: 'ALY-7.3', status });
const approved = { key: 'ALY-7', status: SpecStatus.approved };
const dep = (key: string, status: TaskStatus) => ({ id: `id-${key}`, key, title: `Task ${key}`, status });

/** Expected result of every (status, action) pair; null = TASK_INVALID_TRANSITION. */
const MATRIX: Record<TaskStatus, Record<TaskAction, TaskStatus | null>> = {
  todo: { start: 'in_progress', stop: null, submit: null, 'request-changes': null, complete: null, cancel: 'cancelled', reopen: null },
  in_progress: { start: null, stop: 'todo', submit: 'in_review', 'request-changes': null, complete: null, cancel: 'cancelled', reopen: null },
  in_review: { start: null, stop: null, submit: null, 'request-changes': 'in_progress', complete: 'done', cancel: 'cancelled', reopen: null },
  done: { start: null, stop: null, submit: null, 'request-changes': null, complete: null, cancel: null, reopen: 'in_progress' },
  cancelled: { start: null, stop: null, submit: null, 'request-changes': null, complete: null, cancel: null, reopen: 'todo' },
};

const cases = (Object.keys(MATRIX) as TaskStatus[]).flatMap((status) =>
  TASK_ACTIONS.map((action) => [status, action, MATRIX[status][action]] as const),
);

describe('task state machine', () => {
  it.each(cases)('%s + %s → %s', (status, action, expected) => {
    const run = () => assertTaskTransition(task(status), action, { spec: approved, dependencies: [] });
    if (expected === null) {
      expect(run).toThrow(expect.objectContaining({ status: 409 }));
      try {
        run();
      } catch (error: any) {
        expect(error.response).toMatchObject({
          code: 'TASK_INVALID_TRANSITION',
          details: { from: status, action, allowed_actions: allowedTaskActions(status) },
        });
      }
    } else {
      expect(run()).toEqual({ to: expected });
    }
  });

  it('complete from in_progress is invalid (must pass in_review, D-19)', () => {
    expect(() => assertTaskTransition(task('in_progress'), 'complete')).toThrow(
      expect.objectContaining({ response: expect.objectContaining({ code: 'TASK_INVALID_TRANSITION' }) }),
    );
  });

  it('lists the allowed actions per status', () => {
    expect(allowedTaskActions('todo')).toEqual(['start', 'cancel']);
    expect(allowedTaskActions('in_review')).toEqual(['request-changes', 'complete', 'cancel']);
    expect(allowedTaskActions('done')).toEqual(['reopen']);
  });

  describe('start guards', () => {
    it.each(['draft', 'in_review', 'done', 'cancelled'] as SpecStatus[])('rejects a spec in %s with TASK_SPEC_NOT_STARTABLE', (specStatus) => {
      expect(() => assertTaskTransition(task('todo'), 'start', { spec: { key: 'ALY-7', status: specStatus } })).toThrow(
        expect.objectContaining({
          status: 422,
          response: expect.objectContaining({
            code: 'TASK_SPEC_NOT_STARTABLE',
            message: `cannot start task ALY-7.3: spec ALY-7 is ${specStatus}; it must be approved or in_progress`,
            details: { spec_key: 'ALY-7', spec_status: specStatus },
          }),
        }),
      );
    });

    it('rejects when the spec is unknown', () => {
      expect(() => assertTaskTransition(task('todo'), 'start')).toThrow(
        expect.objectContaining({ response: expect.objectContaining({ code: 'TASK_SPEC_NOT_STARTABLE', details: { spec_key: null, spec_status: null } }) }),
      );
    });

    it('allows an in_progress spec', () => {
      expect(assertTaskTransition(task('todo'), 'start', { spec: { key: 'ALY-7', status: 'in_progress' } })).toEqual({ to: 'in_progress' });
    });

    it('blocks on open dependencies with an actionable message', () => {
      const dependencies = [dep('ALY-7.1', 'in_progress'), dep('ALY-7.2', 'done'), dep('ALY-6.1', 'in_review')];
      expect(() => assertTaskTransition(task('todo'), 'start', { spec: approved, dependencies })).toThrow(
        expect.objectContaining({
          status: 422,
          response: {
            code: 'TASK_BLOCKED',
            message: 'task ALY-7.3 blocked by ALY-7.1 (in_progress), ALY-6.1 (in_review)',
            details: {
              blocked_by: [
                { id: 'id-ALY-7.1', key: 'ALY-7.1', title: 'Task ALY-7.1', status: 'in_progress' },
                { id: 'id-ALY-6.1', key: 'ALY-6.1', title: 'Task ALY-6.1', status: 'in_review' },
              ],
            },
          },
        }),
      );
    });

    it('cancelled and done dependencies do not block (D-18)', () => {
      const dependencies = [dep('ALY-7.1', 'cancelled'), dep('ALY-7.2', 'done')];
      expect(assertTaskTransition(task('todo'), 'start', { spec: approved, dependencies })).toEqual({ to: 'in_progress' });
    });
  });

  describe('reopen guards', () => {
    it('rejects reopening a task of a cancelled spec with SPEC_READ_ONLY', () => {
      expect(() => assertTaskTransition(task('done'), 'reopen', { spec: { key: 'ALY-7', status: 'cancelled' } })).toThrow(
        expect.objectContaining({
          status: 409,
          response: expect.objectContaining({ code: 'SPEC_READ_ONLY', details: { status: 'cancelled', allowed_actions: ['reopen'] } }),
        }),
      );
    });

    it('reopens without a spec guard', () => {
      expect(assertTaskTransition(task('cancelled'), 'reopen')).toEqual({ to: 'todo' });
      expect(assertTaskTransition(task('done'), 'reopen', { spec: { key: 'ALY-7', status: 'done' } })).toEqual({ to: 'in_progress' });
    });
  });

  describe('blocked helpers', () => {
    it('isBlocked is true only with an unresolved dependency', () => {
      expect(isBlocked([])).toBe(false);
      expect(isBlocked(['done', 'cancelled'])).toBe(false);
      expect(isBlocked(['done', 'todo'])).toBe(true);
    });

    it('blockersOf keeps unresolved dependencies', () => {
      expect(blockersOf([dep('A-1.1', 'todo'), dep('A-1.2', 'cancelled')]).map((d) => d.key)).toEqual(['A-1.1']);
    });
  });

  describe('assertTaskEditable (D-20)', () => {
    it.each(['todo', 'in_progress', 'in_review'] as TaskStatus[])('allows any field while %s', (status) => {
      expect(() => assertTaskEditable(task(status), ['title', 'refs'])).not.toThrow();
    });

    it.each(['done', 'cancelled'] as TaskStatus[])('only accepts branch_name and pr_url while %s', (status) => {
      expect(() => assertTaskEditable(task(status), ['branch_name', 'pr_url'])).not.toThrow();
      expect(() => assertTaskEditable(task(status), [])).not.toThrow();
      expect(() => assertTaskEditable(task(status), ['pr_url', 'title'])).toThrow(
        expect.objectContaining({
          status: 409,
          response: expect.objectContaining({
            code: 'TASK_READ_ONLY',
            details: { status, allowed_fields: ['branch_name', 'pr_url'], rejected_fields: ['title'] },
          }),
        }),
      );
    });
  });
});
