import { TasksRepository } from '../../../../../modules/tasks/infrastructure/tasks.repository.js';

describe('TasksRepository', () => {
  const tenant = 'tenant-1';
  let db: any;
  let repository: TasksRepository;

  beforeEach(() => {
    db = {
      task: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0), findFirst: jest.fn(async () => null) },
      spec: { update: jest.fn(async () => ({ key: 'ALY-7', next_task_number: 6 })) },
    };
    repository = new TasksRepository(db);
  });

  const conditions = (where: any) => where.AND as any[];

  it('list excludes cancelled by default and includes it with include_cancelled', () => {
    expect(conditions(repository.listWhere(tenant, { include_done: true, include_cancelled: false }))).toContainEqual({ status: { notIn: ['cancelled'] } });
    expect(conditions(repository.listWhere(tenant, { include_done: false, include_cancelled: false }))).toContainEqual({ status: { notIn: ['done', 'cancelled'] } });
    expect(conditions(repository.listWhere(tenant, { include_done: true, include_cancelled: true })).some((c) => 'status' in c)).toBe(false);
  });

  it('explicit status overrides include flags', () => {
    const where = conditions(repository.listWhere(tenant, { include_done: false, include_cancelled: false, statuses: ['cancelled'] }));
    expect(where).toContainEqual({ status: { in: ['cancelled'] } });
    expect(where).not.toContainEqual({ status: { notIn: ['done', 'cancelled'] } });
  });

  it('applies scope filters and the blocked subquery', () => {
    const where = conditions(
      repository.listWhere(tenant, { include_done: true, include_cancelled: true, project_id: 'p', spec_id: 's', epic_id: 'e', assignee_id: 'u', blocked: true }),
    );
    expect(where).toEqual([
      { tenant_id: tenant, spec: { deleted_at: null }, project: { deleted_at: null, team: { deleted_at: null } } },
      { project_id: 'p' },
      { spec_id: 's' },
      { spec: { epic_id: 'e' } },
      { assignee_id: 'u' },
      { depends_on: { some: { depends_on: { status: { notIn: ['done', 'cancelled'] } } } } },
    ]);
    expect(conditions(repository.listWhere(tenant, { include_done: true, include_cancelled: true, blocked: false }))).toContainEqual({
      NOT: { depends_on: { some: { depends_on: { status: { notIn: ['done', 'cancelled'] } } } } },
    });
  });

  it('ALY-24 D-11: the task load joins the project team in the same Prisma call (no N+1)', async () => {
    db.task.findFirst.mockResolvedValueOnce({ id: 't' });
    await repository.findByIdOrKey(db, tenant, '00000000-0000-4000-8000-000000000001');
    expect(db.task.findFirst).toHaveBeenCalledTimes(1);
    expect(db.task.findFirst.mock.calls[0][0].include.project.select).toEqual({
      id: true,
      key: true,
      team_id: true,
      status: true,
      team: { select: { id: true, name: true, prefix: true } },
    });
  });

  it('allocates consecutive task keys from the spec counter', async () => {
    expect(await repository.allocateTaskKeys({ spec: db.spec } as any, 'spec-1', 2)).toEqual(['ALY-7.4', 'ALY-7.5']);
    expect(db.spec.update).toHaveBeenCalledWith({
      where: { id: 'spec-1' },
      data: { next_task_number: { increment: 2 } },
      select: { key: true, next_task_number: true },
    });
    await expect(repository.allocateTaskKeys({ spec: db.spec } as any, 'spec-1', 0)).rejects.toThrow('count must be a positive integer');
  });

  it('next selects ready tasks of the user or unassigned, ordered by priority', async () => {
    await repository.findNext(tenant, { project_id: 'p', spec_id: 's', assignee_id: 'u' });
    const args = db.task.findFirst.mock.calls[0][0];
    expect(args.where.AND).toEqual(
      expect.arrayContaining([
        { tenant_id: tenant, status: 'todo' },
        { spec: { deleted_at: null, status: { in: ['approved', 'in_progress'] } } },
        { project: { deleted_at: null, team: { deleted_at: null }, status: 'active' } },
        { project_id: 'p' },
        { spec_id: 's' },
        { OR: [{ assignee_id: 'u' }, { assignee_id: null }] },
      ]),
    );
    expect(args.orderBy[0]).toEqual({ priority: 'asc' });
  });
  it('BR-04/NFR-01: list and next filter by the project team when team_ids is set (empty never drops it)', async () => {
    expect(conditions(repository.listWhere(tenant, { include_done: true, include_cancelled: true, team_ids: ['team-a'] }))).toContainEqual({
      project: { team_id: { in: ['team-a'] } },
    });
    expect(conditions(repository.listWhere(tenant, { include_done: true, include_cancelled: true, team_ids: [] }))).toContainEqual({
      project: { team_id: { in: [] } },
    });
    expect(
      conditions(repository.listWhere(tenant, { include_done: true, include_cancelled: true })).some((c) => c.project && 'team_id' in c.project),
    ).toBe(false);
    await repository.findNext(tenant, { team_ids: [] });
    expect(db.task.findFirst.mock.calls[0][0].where.AND).toContainEqual({ project: { team_id: { in: [] } } });
  });

  it('ALY-154 AC-11/NFR-01: a single-team scope is the same project.team_id index predicate, ANDed with addressed filters', async () => {
    const and = conditions(repository.listWhere(tenant, { include_done: true, include_cancelled: true, team_ids: ['team-a'], project_id: 'p1', spec_id: 's1' }));
    expect(and).toContainEqual({ project: { team_id: { in: ['team-a'] } } });
    expect(and).toContainEqual({ project_id: 'p1' });
    expect(and).toContainEqual({ spec_id: 's1' });
    await repository.findNext(tenant, { team_ids: ['team-a'], assignee_id: 'u' });
    expect(db.task.findFirst.mock.calls.at(-1)![0].where.AND).toContainEqual({ project: { team_id: { in: ['team-a'] } } });
  });

  it('filters by priorities', () => {
    expect(conditions(repository.listWhere(tenant, { include_done: true, include_cancelled: false, priorities: ['critical', 'high'] }))).toContainEqual({
      priority: { in: ['critical', 'high'] },
    });
  });

  it('list orders by the sort field, then the default task order', async () => {
    const page = { limit: 10, offset: 0 };
    await repository.list(tenant, { include_done: true, include_cancelled: false, sort: { field: 'updated_at', direction: 'desc' } }, page);
    expect(db.task.findMany.mock.calls[0][0].orderBy).toEqual([
      { updated_at: 'desc' },
      { spec: { created_at: 'asc' } },
      { position: 'asc' },
      { created_at: 'asc' },
      { id: 'asc' },
    ]);
    await repository.list(tenant, { include_done: true, include_cancelled: false }, page);
    expect(db.task.findMany.mock.calls[1][0].orderBy[0]).toEqual({ spec: { created_at: 'asc' } });
  });

  it('key sort is natural (ALY-2.9 < ALY-2.10) and paginated in memory', async () => {
    db.task.findMany
      .mockResolvedValueOnce([{ id: 'a', key: 'ALY-2.10' }, { id: 'b', key: 'ALY-2.9' }, { id: 'c', key: 'ALY-10.1' }])
      .mockResolvedValueOnce([{ id: 'a' }, { id: 'c' }]);
    const result = await repository.list(tenant, { include_done: true, include_cancelled: false, sort: { field: 'key', direction: 'desc' } }, { limit: 2, offset: 0 });
    expect(result).toEqual({ items: [{ id: 'c' }, { id: 'a' }], total: 3 });
    expect(db.task.findMany.mock.calls[1][0].where.AND[1]).toEqual({ id: { in: ['c', 'a'] } });
    // the page statement keeps the list predicate (tenant, deleted_at, team scope), never only the ids
    expect(db.task.findMany.mock.calls[1][0].where.AND[0]).toEqual(db.task.findMany.mock.calls[0][0].where);
    expect(db.task.count).not.toHaveBeenCalled();
  });
});
