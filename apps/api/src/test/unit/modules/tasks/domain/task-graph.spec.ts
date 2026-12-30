import {
  assertValidBulk,
  buildTaskGraph,
  topoSortBulk,
  validateBulkReferences,
  wouldCreateCycle,
} from '../../../../../modules/tasks/domain/task-graph.js';

const item = (temp_id: string, deps: string[] = [], title = `Task ${temp_id}`) => ({ temp_id, title, depends_on_temp_ids: deps });

describe('task graph utilities', () => {
  describe('validateBulkReferences', () => {
    it('accepts a valid batch', () => {
      expect(validateBulkReferences([item('a'), item('b', ['a'])])).toEqual([]);
    });

    it('rejects empty and oversized batches', () => {
      expect(validateBulkReferences([])).toEqual([{ index: -1, temp_id: null, reason: 'tasks must contain at least 1 item' }]);
      const big = Array.from({ length: 51 }, (_, i) => item(`t${i}`));
      expect(validateBulkReferences(big)[0].reason).toBe('at most 50 tasks per request (got 51)');
    });

    it('rejects duplicate temp_id and title, unknown temp_id and self-dependency', () => {
      const problems = validateBulkReferences([
        item('a'),
        item('a', [], 'Other'),
        item('b', ['zzz'], ' Task a '),
        item('c', ['c']),
      ]);
      expect(problems).toEqual([
        { index: 1, temp_id: 'a', reason: 'duplicate temp_id (also at index 0)' },
        { index: 2, temp_id: 'b', reason: 'duplicate title (also at index 0)' },
        { index: 2, temp_id: 'b', reason: 'unknown depends_on_temp_id zzz' },
        { index: 3, temp_id: 'c', reason: 'a task cannot depend on itself' },
      ]);
    });

    it('treats a missing depends_on_temp_ids as no dependency', () => {
      expect(validateBulkReferences([{ temp_id: 'a', title: 'A' }])).toEqual([]);
    });
  });

  describe('assertValidBulk', () => {
    it('throws BULK_INVALID with every problem', () => {
      expect(() => assertValidBulk([item('a'), item('a', ['x'], 'B')])).toThrow(
        expect.objectContaining({
          status: 422,
          response: expect.objectContaining({
            code: 'BULK_INVALID',
            message: expect.stringContaining('item 1 (a): duplicate temp_id'),
            details: { items: expect.arrayContaining([expect.objectContaining({ reason: 'unknown depends_on_temp_id x' })]) },
          }),
        }),
      );
    });

    it('reports a batch-level problem without index', () => {
      expect(() => assertValidBulk([])).toThrow(expect.objectContaining({ response: expect.objectContaining({ message: 'invalid bulk request: tasks must contain at least 1 item' }) }));
    });

    it('passes a valid batch', () => {
      expect(() => assertValidBulk([item('a')])).not.toThrow();
    });
  });

  describe('topoSortBulk', () => {
    it('sorts dependencies first and keeps input order among ready items', () => {
      const sorted = topoSortBulk([item('c', ['b']), item('a'), item('b', ['a']), item('d')]);
      expect(sorted.map((i) => i.temp_id)).toEqual(['a', 'b', 'c', 'd']);
    });

    it('ignores duplicated dependency ids', () => {
      expect(topoSortBulk([item('b', ['a', 'a']), item('a')]).map((i) => i.temp_id)).toEqual(['a', 'b']);
    });

    it('detects a temp_id cycle and returns its path', () => {
      expect(() => topoSortBulk([item('x'), item('a', ['c']), item('b', ['a']), item('c', ['b']), item('d', ['c'])])).toThrow(
        expect.objectContaining({
          status: 422,
          response: expect.objectContaining({ code: 'DEPENDENCY_CYCLE', details: { path: ['a', 'c', 'b', 'a'] } }),
        }),
      );
    });

    it('handles items without depends_on_temp_ids', () => {
      expect(topoSortBulk([{ temp_id: 'a', title: 'A' }]).map((i) => i.temp_id)).toEqual(['a']);
    });
  });

  it('re-exports wouldCreateCycle for task dependencies', () => {
    expect(wouldCreateCycle([{ from: 'b', to: 'a' }], 'a', 'b')).toEqual(['a', 'b', 'a']);
  });

  describe('buildTaskGraph', () => {
    const node = (id: string, status: any) => ({
      id,
      key: `ALY-1.${id}`,
      title: id,
      status,
      priority: 'medium' as const,
      spec_id: 's1',
      spec_key: 'ALY-1',
      assignee_id: null,
    });

    it('edges point from dependency to dependent and nodes are marked blocked', () => {
      const tasks = [node('1', 'done'), node('2', 'todo'), node('3', 'todo')];
      // storage direction: from = dependent, to = dependency
      const deps = [
        { from: '2', to: '1' },
        { from: '3', to: '2' },
        { from: '3', to: 'hidden' },
        { from: '2', to: 'unknown' },
      ];
      const statuses = new Map<string, any>([
        ['1', 'done'],
        ['2', 'todo'],
        ['3', 'todo'],
        ['hidden', 'cancelled'],
      ]);
      const graph = buildTaskGraph(tasks, deps, statuses);
      expect(graph.edges).toEqual([
        { from: '1', to: '2' },
        { from: '2', to: '3' },
      ]);
      expect(graph.nodes.map((n) => [n.id, n.blocked])).toEqual([
        ['1', false],
        ['2', false],
        ['3', true],
      ]);
    });

    it('considers hidden unresolved dependencies for blocked', () => {
      const graph = buildTaskGraph([node('2', 'todo')], [{ from: '2', to: '1' }], new Map([['1', 'in_review' as any]]));
      expect(graph).toEqual({ nodes: [expect.objectContaining({ id: '2', blocked: true })], edges: [] });
    });
  });
});
