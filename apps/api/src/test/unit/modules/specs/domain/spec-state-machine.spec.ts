import { SpecStatus, TaskStatus } from '@prisma/client';
import {
  allowedSpecActions,
  assertSpecEditable,
  assertSpecTransition,
  canCreateTasks,
  canStartTasks,
  MIN_APPROVALS,
  resolveAutoStatusFromTasks,
  resolveEditEffect,
  SPEC_ACTIONS,
  SpecAction,
} from '../../../../../modules/specs/domain/spec-state-machine.js';
import { ProjectsDomainError } from '../../../../../modules/projects/shared/projects-errors.js';

const STATUSES = Object.values(SpecStatus) as SpecStatus[];
const spec = (status: SpecStatus) => ({ key: 'ALY-7', status });

/** Expected outcome of every status × action with permissive guards (null = invalid). */
const MATRIX: Record<SpecStatus, Partial<Record<SpecAction, SpecStatus>>> = {
  draft: { submit: 'in_review', cancel: 'cancelled' },
  in_review: { 'back-to-draft': 'draft', approve: 'approved', 'remove-approval': 'in_review', cancel: 'cancelled' },
  approved: { 'remove-approval': 'approved', cancel: 'cancelled' },
  in_progress: { 'remove-approval': 'in_progress', cancel: 'cancelled' },
  done: { reopen: 'in_progress' },
  cancelled: { reopen: 'draft' },
};

const permissive = { content: 'body', openItems: [], approvalsOnCurrentAfter: 1, remainingOnCurrent: 1 };

const catchError = (fn: () => unknown): ProjectsDomainError => {
  try {
    fn();
  } catch (error) {
    return error as ProjectsDomainError;
  }
  throw new Error('expected an error');
};

describe('spec state machine', () => {
  it('fixes MIN_APPROVALS at 1 (D-28)', () => {
    expect(MIN_APPROVALS).toBe(1);
  });

  describe('assertSpecTransition matrix', () => {
    const cases = STATUSES.flatMap((status) => SPEC_ACTIONS.map((action) => [status, action] as const));

    it.each(cases)('%s × %s', (status, action) => {
      const expected = MATRIX[status][action];
      if (expected) {
        const outcome = assertSpecTransition(spec(status), action, permissive);
        expect(outcome).toEqual({ to: expected, changed: expected !== status });
      } else {
        const error = catchError(() => assertSpecTransition(spec(status), action, permissive));
        expect(error).toBeInstanceOf(ProjectsDomainError);
        expect(error.getStatus()).toBe(409);
        expect(error.getResponse()).toEqual({
          code: 'SPEC_INVALID_TRANSITION',
          message: `cannot ${action} spec ALY-7 in status ${status} (allowed actions: ${allowedSpecActions(status).join(', ')})`,
          details: { from: status, action, allowed_actions: allowedSpecActions(status) },
        });
      }
    });

    it('uses API action names in allowed_actions', () => {
      expect(allowedSpecActions('in_review')).toEqual(['back-to-draft', 'approve', 'remove-approval', 'cancel']);
      expect(allowedSpecActions('draft')).toEqual(['submit', 'cancel']);
    });
  });

  describe('submit guards', () => {
    it('rejects empty content with SPEC_EMPTY_CONTENT (422)', () => {
      const error = catchError(() => assertSpecTransition(spec('draft'), 'submit', { content: '  \n ' }));
      expect(error.getStatus()).toBe(422);
      expect(error.code).toBe('SPEC_EMPTY_CONTENT');
      expect(catchError(() => assertSpecTransition(spec('draft'), 'submit')).code).toBe('SPEC_EMPTY_CONTENT');
    });

    it('rejects open items with an actionable message', () => {
      const openItems = [
        { type: 'question' as const, anchor: 'Q-02', line: 4 },
        { type: 'needs_clarification' as const, line: 41 },
      ];
      const error = catchError(() => assertSpecTransition(spec('draft'), 'submit', { content: 'x', openItems }));
      expect(error.getStatus()).toBe(422);
      expect(error.getResponse()).toEqual({
        code: 'SPEC_HAS_OPEN_ITEMS',
        message: 'spec ALY-7 has open items: Q-02, [NEEDS CLARIFICATION] at line 41',
        details: { open_items: openItems },
      });
    });

    it('passes with content and without open items', () => {
      expect(assertSpecTransition(spec('draft'), 'submit', { content: 'x' })).toEqual({ to: 'in_review', changed: true });
    });
  });

  describe('approval guards', () => {
    it('stays in_review while approvals are below the minimum', () => {
      expect(assertSpecTransition(spec('in_review'), 'approve', { approvalsOnCurrentAfter: 0 })).toEqual({ to: 'in_review', changed: false });
      expect(assertSpecTransition(spec('in_review'), 'approve')).toEqual({ to: 'in_review', changed: false });
    });

    it('moves approved back to in_review when the last approval is removed', () => {
      expect(assertSpecTransition(spec('approved'), 'remove-approval', { remainingOnCurrent: 0 })).toEqual({ to: 'in_review', changed: true });
      expect(assertSpecTransition(spec('approved'), 'remove-approval')).toEqual({ to: 'in_review', changed: true });
    });

    it('keeps in_progress when approvals are removed', () => {
      expect(assertSpecTransition(spec('in_progress'), 'remove-approval', { remainingOnCurrent: 0 })).toEqual({ to: 'in_progress', changed: false });
    });
  });

  describe('resolveEditEffect', () => {
    it.each([
      ['draft', { createsVersion: true, nextStatus: 'draft', highlight: false }],
      ['in_review', { createsVersion: true, nextStatus: 'in_review', highlight: false }],
      ['approved', { createsVersion: true, nextStatus: 'in_review', highlight: false }],
    ] as const)('content edit in %s', (status, effect) => {
      expect(resolveEditEffect(spec(status), { contentOrTitleChanged: true, hasChangeNote: false })).toEqual(effect);
    });

    it('requires a change_note in in_progress (422 SPEC_CHANGE_NOTE_REQUIRED)', () => {
      const error = catchError(() => resolveEditEffect(spec('in_progress'), { contentOrTitleChanged: true, hasChangeNote: false }));
      expect(error.getStatus()).toBe(422);
      expect(error.code).toBe('SPEC_CHANGE_NOTE_REQUIRED');
    });

    it('keeps status and highlights an in_progress amendment (D-27)', () => {
      expect(resolveEditEffect(spec('in_progress'), { contentOrTitleChanged: true, hasChangeNote: true })).toEqual({
        createsVersion: true,
        nextStatus: 'in_progress',
        highlight: true,
      });
    });

    it.each(['done', 'cancelled'] as const)('%s is read-only (409 SPEC_READ_ONLY)', (status) => {
      for (const contentOrTitleChanged of [true, false]) {
        const error = catchError(() => resolveEditEffect(spec(status), { contentOrTitleChanged, hasChangeNote: true }));
        expect(error.getStatus()).toBe(409);
        expect(error.getResponse()).toEqual(expect.objectContaining({
          code: 'SPEC_READ_ONLY',
          details: { status, allowed_actions: ['reopen'] },
        }));
      }
    });

    it.each(['draft', 'in_review', 'approved', 'in_progress'] as const)('metadata-only edit in %s creates no version', (status) => {
      expect(resolveEditEffect(spec(status), { contentOrTitleChanged: false, hasChangeNote: false })).toEqual({
        createsVersion: false,
        nextStatus: status,
        highlight: false,
      });
      expect(() => assertSpecEditable(spec(status))).not.toThrow();
    });
  });

  describe('resolveAutoStatusFromTasks', () => {
    const T = TaskStatus;
    it.each([
      ['approved', [], 'approved'],
      ['approved', [T.todo, T.cancelled], 'approved'],
      ['approved', [T.in_progress, T.todo], 'in_progress'],
      ['approved', [T.in_review], 'in_progress'],
      ['approved', [T.done, T.todo], 'in_progress'],
      ['approved', [T.done, T.cancelled], 'done'],
      ['in_progress', [], 'in_progress'],
      ['in_progress', [T.cancelled, T.cancelled], 'in_progress'],
      ['in_progress', [T.done, T.in_review], 'in_progress'],
      ['in_progress', [T.done, T.done, T.cancelled], 'done'],
      ['done', [T.done, T.cancelled], 'done'],
      ['done', [T.cancelled], 'done'],
      ['done', [], 'done'],
      ['done', [T.done, T.in_progress], 'in_progress'],
      ['done', [T.done, T.todo], 'in_progress'],
      ['draft', [T.done], 'draft'],
      ['in_review', [T.in_progress], 'in_review'],
      ['cancelled', [T.done], 'cancelled'],
    ] as Array<[SpecStatus, TaskStatus[], SpecStatus]>)('%s with %j → %s', (status, tasks, expected) => {
      expect(resolveAutoStatusFromTasks(status, tasks)).toBe(expected);
    });
  });

  it.each(STATUSES)('canCreateTasks / canStartTasks for %s', (status) => {
    expect(canCreateTasks(status)).toBe(['draft', 'in_review', 'approved', 'in_progress'].includes(status));
    expect(canStartTasks(status)).toBe(['approved', 'in_progress'].includes(status));
  });
});
