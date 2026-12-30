import { resolveStatusWrite } from '../../../../modules/todo-items/todo-status-transition.js';
import { TodoStatus as S } from '../../../../modules/todo-items/dto/create-todo-item.dto.js';

const NOW = new Date('2026-10-18T09:00:00Z');

describe('resolveStatusWrite (ALY-144.5, AC-11, BR-04)', () => {
  // [current (null = create), next, expected columns]
  const table: Array<[S | null, S | undefined, Record<string, Date | null>]> = [
    // create
    [null, S.PENDING, { closed_at: null, completed_at: null }],
    [null, S.IN_PROGRESS, { closed_at: null, completed_at: null }],
    [null, S.COMPLETED, { closed_at: NOW, completed_at: NOW }],
    [null, S.CANCELLED, { closed_at: NOW, completed_at: null }],
    // into a closed status
    [S.PENDING, S.COMPLETED, { closed_at: NOW, completed_at: NOW }],
    [S.IN_PROGRESS, S.COMPLETED, { closed_at: NOW, completed_at: NOW }],
    [S.PENDING, S.CANCELLED, { closed_at: NOW, completed_at: null }],
    [S.IN_PROGRESS, S.CANCELLED, { closed_at: NOW, completed_at: null }],
    // closed <-> closed
    [S.COMPLETED, S.CANCELLED, { closed_at: NOW, completed_at: null }],
    [S.CANCELLED, S.COMPLETED, { closed_at: NOW, completed_at: NOW }],
    // reopen
    [S.COMPLETED, S.PENDING, { closed_at: null, completed_at: null }],
    [S.COMPLETED, S.IN_PROGRESS, { closed_at: null, completed_at: null }],
    [S.CANCELLED, S.PENDING, { closed_at: null, completed_at: null }],
    [S.CANCELLED, S.IN_PROGRESS, { closed_at: null, completed_at: null }],
    // open -> open (clears what is already null)
    [S.PENDING, S.IN_PROGRESS, { closed_at: null, completed_at: null }],
    [S.IN_PROGRESS, S.PENDING, { closed_at: null, completed_at: null }],
    [S.PENDING, S.PENDING, { closed_at: null, completed_at: null }],
    [S.IN_PROGRESS, S.IN_PROGRESS, { closed_at: null, completed_at: null }],
    // re-sending a closed status: idempotent, nothing to write
    [S.COMPLETED, S.COMPLETED, {}],
    [S.CANCELLED, S.CANCELLED, {}],
    // no status in the request
    [S.COMPLETED, undefined, {}],
    [null, undefined, {}],
  ];

  it.each(table)('%s -> %s', (current, next, expected) => {
    expect(resolveStatusWrite(current, next, NOW)).toEqual(expected);
  });

  it('covers every ordered pair of statuses', () => {
    const all = [S.PENDING, S.IN_PROGRESS, S.COMPLETED, S.CANCELLED];
    for (const a of all) for (const b of all) {
      expect(table.some(([c, n]) => c === a && n === b)).toBe(true);
    }
  });

  it('sets completed_at only for completed and closed_at exactly for closed statuses', () => {
    for (const next of [S.PENDING, S.IN_PROGRESS, S.COMPLETED, S.CANCELLED]) {
      const out = resolveStatusWrite(null, next, NOW);
      const closed = next === S.COMPLETED || next === S.CANCELLED;
      expect(out.closed_at !== null).toBe(closed);
      expect(out.completed_at !== null).toBe(next === S.COMPLETED);
    }
  });
});
