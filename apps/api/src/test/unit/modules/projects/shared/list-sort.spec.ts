import {
  compareKeys,
  pageByKey,
  parseListSort,
  SPEC_SORT_FIELDS,
  sortPattern,
  TASK_SORT_FIELDS,
} from '../../../../../modules/projects/shared/list-sort.js';

describe('list sort', () => {
  it('parses ascending and descending values', () => {
    expect(parseListSort(undefined)).toBeUndefined();
    expect(parseListSort('')).toBeUndefined();
    expect(parseListSort('priority')).toEqual({ field: 'priority', direction: 'asc' });
    expect(parseListSort('-updated_at')).toEqual({ field: 'updated_at', direction: 'desc' });
  });

  it('sortPattern accepts only the listed fields with an optional single -', () => {
    const tasks = sortPattern(TASK_SORT_FIELDS);
    expect(['key', '-key', 'created_at', '-priority'].every((v) => tasks.test(v))).toBe(true);
    expect(['--key', 'position', 'key,title', ' key', 'KEY'].some((v) => tasks.test(v))).toBe(false);
    expect(sortPattern(SPEC_SORT_FIELDS).test('created_at')).toBe(false);
  });

  it('spec sort accepts the three lifecycle timestamps and lists them in the 400 message source', () => {
    const specs = sortPattern(SPEC_SORT_FIELDS);
    for (const f of ['submitted_at', 'approved_at', 'done_at']) {
      expect(specs.test(f)).toBe(true);
      expect(specs.test(`-${f}`)).toBe(true);
      expect(SPEC_SORT_FIELDS).toContain(f);
    }
    for (const f of ['priority', 'key', 'title', 'status', 'updated_at']) expect(specs.test(f)).toBe(true);
    expect(specs.test('started_at')).toBe(false);
  });

  it('compares keys naturally', () => {
    expect(['ALY-10', 'ALY-9', 'ALY-2.10', 'ALY-2.9', 'ABC-1'].sort(compareKeys)).toEqual(['ABC-1', 'ALY-2.9', 'ALY-2.10', 'ALY-9', 'ALY-10']);
  });

  it('pageByKey sorts all rows then slices the page', () => {
    const rows = ['ALY-1.10', 'ALY-1.2', 'ALY-1.1', 'ALY-1.9'].map((key, i) => ({ id: `t${i}`, key }));
    expect(pageByKey(rows, 'asc', { limit: 2, offset: 1 })).toEqual(['t1', 't3']);
    expect(pageByKey(rows, 'desc', { limit: 10, offset: 0 })).toEqual(['t0', 't3', 't1', 't2']);
    expect(pageByKey(rows, 'asc', { limit: 10, offset: 10 })).toEqual([]);
  });
});
