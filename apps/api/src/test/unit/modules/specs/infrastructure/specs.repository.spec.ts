import { SpecsRepository, SpecListFilter } from '../../../../../modules/specs/infrastructure/specs.repository.js';

describe('SpecsRepository.listWhere', () => {
  const repository = new SpecsRepository({} as any);
  const base: SpecListFilter = { include_done: true, include_cancelled: false };
  const where = (filter: Partial<SpecListFilter> = {}, onlyIds?: string[]) =>
    repository.listWhere('tenant-1', { ...base, ...filter }, onlyIds) as any;

  it('scopes by tenant and non-deleted spec/project', () => {
    expect(where()).toMatchObject({ tenant_id: 'tenant-1', deleted_at: null, project: { deleted_at: null, team: { deleted_at: null } } });
  });

  it('list builds insensitive search on title/key/content', () => {
    expect(where({ q: 'card' }).OR).toEqual([
      { title: { contains: 'card', mode: 'insensitive' } },
      { key: { contains: 'card', mode: 'insensitive' } },
      { content: { contains: 'card', mode: 'insensitive' } },
    ]);
  });

  it('epic_id none maps to null', () => {
    expect(where({ epic_id: null }).epic_id).toBeNull();
    expect(where()).not.toHaveProperty('epic_id');
  });

  it('list excludes cancelled by default and includes it with include_cancelled', () => {
    expect(where().status).toEqual({ notIn: ['cancelled'] });
    expect(where({ include_cancelled: true })).not.toHaveProperty('status');
    expect(where({ include_done: false }).status).toEqual({ notIn: ['done', 'cancelled'] });
    expect(where({ include_done: false, include_cancelled: true }).status).toEqual({ notIn: ['done'] });
  });

  it('explicit status overrides include flags', () => {
    expect(where({ statuses: ['cancelled', 'draft'], include_cancelled: false }).status).toEqual({ in: ['cancelled', 'draft'] });
  });

  it('maps type, owner, app, project and id restrictions', () => {
    expect(where({ types: ['bugfix'], owner_id: 'u1', app_id: 'a1', project_id: 'p1' }, ['s1'])).toMatchObject({
      type: { in: ['bugfix'] },
      owner_id: 'u1',
      apps: { some: { app_id: 'a1' } },
      project_id: 'p1',
      id: { in: ['s1'] },
    });
  });

  it('BR-04/NFR-01: team_ids filters through the project team index; an empty list never drops the filter', () => {
    expect(where({ team_ids: ['team-a', 'team-b'] }).project).toEqual({ deleted_at: null, team: { deleted_at: null }, team_id: { in: ['team-a', 'team-b'] } });
    expect(where({ team_ids: [] }).project).toEqual({ deleted_at: null, team: { deleted_at: null }, team_id: { in: [] } });
    expect(where().project).toEqual({ deleted_at: null, team: { deleted_at: null } });
  });

  it('ALY-154 AC-11/NFR-01: a single-team scope keeps the same predicate and is ANDed with project_id', () => {
    const w = where({ team_ids: ['team-a'], project_id: 'p1' });
    expect(w.project).toEqual({ deleted_at: null, team: { deleted_at: null }, team_id: { in: ['team-a'] } });
    expect(w.project_id).toBe('p1');
  });

  it('stale_days restricts to in_progress specs not updated in N days', () => {
    const before = Date.now();
    const result = where({ stale_days: 7, statuses: ['draft'] });
    const after = Date.now();
    expect(result.status).toBe('in_progress');
    const cutoff = result.updated_at.lt.getTime();
    expect(cutoff).toBeGreaterThanOrEqual(before - 7 * 86_400_000);
    expect(cutoff).toBeLessThanOrEqual(after - 7 * 86_400_000);
  });
});

describe('SpecsRepository.cardStats and list sort', () => {
  let db: any;
  let repository: SpecsRepository;
  const base: SpecListFilter = { include_done: true, include_cancelled: false };
  const page = { limit: 2, offset: 0 };

  beforeEach(() => {
    db = {
      spec: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
      specAnchor: { findMany: jest.fn(async () => []) },
      task: { findMany: jest.fn(async () => []) },
      comment: { groupBy: jest.fn(async () => []) },
    };
    repository = new SpecsRepository(db);
  });

  it('computes stats for every spec with four batched queries', async () => {
    db.spec.findMany.mockResolvedValue([
      { id: 's1', content: '- [AC-01] a\n- [AC-02] b\n- [Q-01] q' },
      { id: 's2', content: '[NEEDS CLARIFICATION]' },
    ]);
    db.specAnchor.findMany.mockResolvedValue([
      { spec_id: 's1', anchor: 'AC-01' },
      { spec_id: 's1', anchor: 'AC-02' },
    ]);
    db.task.findMany.mockResolvedValue([
      { spec_id: 's1', status: 'done', refs: ['AC-01'] },
      { spec_id: 's1', status: 'todo', refs: [] },
      { spec_id: 's2', status: 'in_progress', refs: [] },
    ]);
    db.comment.groupBy.mockResolvedValue([{ entity_id: 's2', _count: { _all: 3 } }]);

    const stats = await repository.cardStats(db, 'tenant-1', ['s1', 's2', 's3']);

    expect(stats.get('s1')).toEqual({ ac_total: 2, ac_covered: 1, open_items: 1, comments_open: 0, tasks_total: 2, tasks_done: 1, has_content: true });
    expect(stats.get('s2')).toEqual({ ac_total: 0, ac_covered: 0, open_items: 1, comments_open: 3, tasks_total: 1, tasks_done: 0, has_content: true });
    expect(stats.get('s3')).toEqual({ ac_total: 0, ac_covered: 0, open_items: 0, comments_open: 0, tasks_total: 0, tasks_done: 0, has_content: false });
    expect(db.specAnchor.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { spec_id: { in: ['s1', 's2', 's3'] }, kind: 'AC', deprecated: false } }));
    expect(db.task.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenant_id: 'tenant-1', spec_id: { in: ['s1', 's2', 's3'] }, status: { not: 'cancelled' } },
    }));
    expect(db.comment.groupBy).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenant_id: 'tenant-1', entity_type: 'spec', entity_id: { in: ['s1', 's2', 's3'] }, resolved_at: null },
    }));
    for (const fn of [db.spec.findMany, db.specAnchor.findMany, db.task.findMany, db.comment.groupBy]) expect(fn).toHaveBeenCalledTimes(1);
  });

  it('skips the content query when contents are given, and every query for no ids', async () => {
    await repository.cardStats(db, 'tenant-1', ['s1'], new Map([['s1', '- [Q-01] q']]));
    expect(db.spec.findMany).not.toHaveBeenCalled();
    expect((await repository.cardStats(db, 'tenant-1', [])).size).toBe(0);
    expect(db.task.findMany).toHaveBeenCalledTimes(1);
  });

  it('orders by the sort field before the default order', async () => {
    await repository.list('tenant-1', { ...base, sort: { field: 'priority', direction: 'asc' } }, page);
    expect(db.spec.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: [{ priority: 'asc' }, { updated_at: 'desc' }, { id: 'asc' }] }));
    await repository.list('tenant-1', base, page);
    expect(db.spec.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ orderBy: [{ updated_at: 'desc' }, { id: 'asc' }] }));
  });

  it.each(['submitted_at', 'approved_at', 'done_at'] as const)('%s sorts nulls last in both directions with the unique id tie-break', async (field) => {
    for (const direction of ['asc', 'desc'] as const) {
      await repository.list('tenant-1', { ...base, sort: { field, direction } }, page);
      expect(db.spec.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ orderBy: [{ [field]: { sort: direction, nulls: 'last' } }, { updated_at: 'desc' }, { id: 'asc' }] }),
      );
    }
  });

  it('keeps the plain order objects of the previous sorts and selects the three timestamps', async () => {
    await repository.list('tenant-1', { ...base, sort: { field: 'updated_at', direction: 'desc' } }, page);
    expect(db.spec.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ orderBy: [{ updated_at: 'desc' }, { updated_at: 'desc' }, { id: 'asc' }] }));
    const select = db.spec.findMany.mock.calls.at(-1)![0].select;
    expect(select).toMatchObject({ submitted_at: true, approved_at: true, done_at: true });
  });

  it('key sort is natural and paginated in memory', async () => {
    db.spec.findMany
      .mockResolvedValueOnce([{ id: 'a', key: 'ALY-10' }, { id: 'b', key: 'ALY-9' }, { id: 'c', key: 'ALY-2' }])
      .mockResolvedValueOnce([{ id: 'b', key: 'ALY-9' }, { id: 'c', key: 'ALY-2' }]);
    const result = await repository.list('tenant-1', { ...base, sort: { field: 'key', direction: 'asc' } }, page);
    expect(result.total).toBe(3);
    expect(result.items.map((s: any) => s.id)).toEqual(['c', 'b']);
    expect(db.spec.findMany.mock.calls.at(-1)![0].where.AND[1]).toEqual({ id: { in: ['c', 'b'] } });
    // the page statement keeps the list predicate (tenant, deleted_at, team scope), never only the ids
    expect(db.spec.findMany.mock.calls.at(-1)![0].where.AND[0]).toEqual(db.spec.findMany.mock.calls[0][0].where);
    expect(db.spec.count).not.toHaveBeenCalled();
  });
});

describe('SpecsRepository.applyAnchorSync query count (AC-01)', () => {
  const buildTx = () => {
    const fns: jest.Mock[] = [];
    const fn = () => {
      const f = jest.fn(async () => 0);
      fns.push(f);
      return f;
    };
    const tx: any = {
      $executeRaw: fn(),
      $executeRawUnsafe: fn(),
      $queryRaw: fn(),
      $queryRawUnsafe: fn(),
      specAnchor: {
        upsert: fn(),
        updateMany: fn(),
        update: fn(),
        create: fn(),
        createMany: fn(),
        deleteMany: fn(),
        findMany: fn(),
      },
    };
    const totalCalls = () => fns.reduce((sum, f) => sum + f.mock.calls.length, 0);
    return { tx, totalCalls };
  };

  const planOf = (upserts: number, deprecations: number) => ({
    upserts: Array.from({ length: upserts }, (_, i) => ({ anchor: `AC-${i + 1}`, kind: 'AC', text: `t${i}`, version: 2 })),
    deprecations: Array.from({ length: deprecations }, (_, i) => `BR-${i + 1}`),
    reactivations: [],
  });

  const callsFor = async (upserts: number, deprecations: number) => {
    const { tx, totalCalls } = buildTx();
    await new SpecsRepository({} as any).applyAnchorSync(tx, 'spec-1', planOf(upserts, deprecations) as any);
    return totalCalls();
  };

  it('issues the same number of tx calls for 200 upserts + 50 deprecations as for 1 + 1', async () => {
    const small = await callsFor(1, 1);
    const large = await callsFor(200, 50);
    expect(small).toBeGreaterThan(0);
    expect(large).toBe(small);
  });

  const run = async (plan: any) => {
    const { tx } = buildTx();
    await new SpecsRepository({} as any).applyAnchorSync(tx, 'spec-1', plan);
    return tx;
  };

  it('binds specId and per-anchor arrays to a single $executeRaw, with deprecated=false in the statement', async () => {
    const tx = await run({
      upserts: [
        { anchor: 'BR-01', kind: 'BR', text: 'a', version: 3 },
        { anchor: 'AC-01', kind: 'AC', text: 'b', version: 4 },
      ],
      deprecations: [],
      reactivations: [],
    });
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = tx.$executeRaw.mock.calls[0];
    const sql = strings.join('?');
    expect(sql).toContain('ON CONFLICT (spec_id, anchor) DO UPDATE');
    expect(sql).toContain('deprecated = false');
    const [ids, ...rest] = values.slice(1);
    expect(values[0]).toBe('spec-1');
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(rest).toEqual([['BR-01', 'AC-01'], ['BR', 'AC'], ['a', 'b'], [3, 4]]);
    expect(tx.specAnchor.updateMany).not.toHaveBeenCalled();
    expect(tx.specAnchor.upsert).not.toHaveBeenCalled();
  });

  it('dedupes duplicate anchors, last wins', async () => {
    const tx = await run({
      upserts: [
        { anchor: 'BR-01', kind: 'BR', text: 'old', version: 1 },
        { anchor: 'BR-01', kind: 'BR', text: 'new', version: 2 },
      ],
      deprecations: [],
      reactivations: [],
    });
    const values = tx.$executeRaw.mock.calls[0].slice(1);
    expect(values[1]).toHaveLength(1);
    expect(values.slice(2)).toEqual([['BR-01'], ['BR'], ['new'], [2]]);
  });

  it('skips the raw statement when there are no upserts and only deprecates via updateMany', async () => {
    const tx = await run({ upserts: [], deprecations: ['BR-9'], reactivations: [] });
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.specAnchor.updateMany).toHaveBeenCalledWith({
      where: { spec_id: 'spec-1', anchor: { in: ['BR-9'] } },
      data: { deprecated: true },
    });
  });

  it('issues nothing for an empty plan and never uses Unsafe variants', async () => {
    const empty = await run({ upserts: [], deprecations: [], reactivations: [] });
    expect(empty.$executeRaw).not.toHaveBeenCalled();
    expect(empty.specAnchor.updateMany).not.toHaveBeenCalled();
    const full = await run(planOf(3, 2));
    expect(full.$executeRawUnsafe).not.toHaveBeenCalled();
    expect(full.$queryRawUnsafe).not.toHaveBeenCalled();
  });
});

// ALY-332 AC-25; which people this leaves out is proven on PostgreSQL in admin-account-limit.db.integration.spec.ts
describe('SpecsRepository.teamMemberIds', () => {
  const repository = new SpecsRepository({} as any);

  it('asks once for the members of the team who have no pending invite to its organization', async () => {
    const findMany = jest.fn(async (_args: unknown) => [{ user_id: 'u1' }]);

    await expect(repository.teamMemberIds({ teamMember: { findMany } } as any, 'team-1', ['u1', 'u2', 'u1'])).resolves.toEqual(new Set(['u1']));

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        team_id: 'team-1',
        user_id: { in: ['u1', 'u2'] },
        user: {
          tenant_users: { none: {
            tenant: { teams: { some: { id: 'team-1' } } },
            OR: [
              { status: 'active', user: { status: 'invited' } },
              { status: 'invited', user: { tenant_users: { none: { tenant: { teams: { some: { id: 'team-1' } } }, status: 'active' } } } },
            ],
          } },
        },
      },
      select: { user_id: true },
    });
  });

  it('asks nothing for nobody', async () => {
    await expect(repository.teamMemberIds({} as any, 'team-1', [])).resolves.toEqual(new Set());
  });
});
