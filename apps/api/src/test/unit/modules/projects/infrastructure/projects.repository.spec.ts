import { ProjectsRepository } from '../../../../../modules/projects/infrastructure/projects.repository.js';

describe('ProjectsRepository', () => {
  const db: any = {
    project: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
    projectApp: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
    spec: { groupBy: jest.fn() },
    task: { groupBy: jest.fn() },
    team: { findFirstOrThrow: jest.fn().mockResolvedValue({ id: 'team-a', name: 'A', prefix: 'TA' }) },
  };
  const repository = new ProjectsRepository(db);

  beforeEach(() => jest.clearAllMocks());

  it('lists projects of the tenant with an insensitive name search', async () => {
    await repository.list('t1', { team_id: 'team-a', q: 'ally' }, { limit: 10, offset: 5 });
    expect(db.project.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenant_id: 't1', deleted_at: null, team: { deleted_at: null }, team_id: 'team-a', name: { contains: 'ally', mode: 'insensitive' } },
      take: 10,
      skip: 5,
    }));
  });

  it('BR-04/NFR-01: team_ids scopes through the (tenant_id, team_id) index, intersected with team_id; labels carry prefix', async () => {
    await repository.list('t1', { team_ids: ['team-a', 'team-b'] }, { limit: 10, offset: 0 });
    expect(db.project.findMany.mock.calls[0][0].where).toEqual({ tenant_id: 't1', deleted_at: null, team: { deleted_at: null }, team_id: { in: ['team-a', 'team-b'] } });
    expect(db.project.findMany.mock.calls[0][0].include).toEqual({ team: { select: { id: true, name: true, prefix: true } } });
    await repository.list('t1', { team_id: 'team-c', team_ids: ['team-a'] }, { limit: 10, offset: 0 });
    expect(db.project.findMany.mock.calls[1][0].where).toEqual({ tenant_id: 't1', deleted_at: null, team: { deleted_at: null }, team_id: { in: [] } });
    await repository.list('t1', { team_ids: [] }, { limit: 10, offset: 0 });
    expect(db.project.findMany.mock.calls[2][0].where).toEqual({ tenant_id: 't1', deleted_at: null, team: { deleted_at: null }, team_id: { in: [] } });
  });

  it('NFR-02/BR-10: resolve matches in SQL by tenant and normalized URL, on live apps of active projects of the given teams', async () => {
    await repository.findAppsByNormalizedUrl('t1', 'github.com/org/repo', ['team-a']);
    const args = db.projectApp.findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      tenant_id: 't1',
      repository_url_normalized: 'github.com/org/repo',
      archived_at: null,
      project: { tenant_id: 't1', deleted_at: null, team: { deleted_at: null }, status: 'active', team_id: { in: ['team-a'] } },
    });
    expect(args.select).toEqual({
      id: true,
      name: true,
      repository_url: true,
      default_branch: true,
      project: { select: { id: true, key: true, name: true, team: { select: { id: true, name: true, prefix: true } } } },
    });

    await repository.findAppsByNormalizedUrl('t1', 'github.com/org/repo', []);
    expect(db.projectApp.findMany.mock.calls[1][0].where.project.team_id).toEqual({ in: [] });

    await repository.findAppsByNormalizedUrl('t1', 'github.com/org/repo', null);
    expect(db.projectApp.findMany.mock.calls[2][0].where.project).toEqual({ tenant_id: 't1', deleted_at: null, team: { deleted_at: null }, status: 'active' });
  });

  it('computes stats with one groupBy per entity, excluding cancelled from percentages', async () => {
    db.spec.groupBy.mockResolvedValue([
      { project_id: 'p1', status: 'done', _count: { _all: 2 } },
      { project_id: 'p1', status: 'draft', _count: { _all: 1 } },
      { project_id: 'p1', status: 'cancelled', _count: { _all: 1 } },
    ]);
    db.task.groupBy.mockResolvedValue([
      { project_id: 'p1', status: 'done', _count: { _all: 3 } },
      { project_id: 'p1', status: 'todo', _count: { _all: 1 } },
      { project_id: 'p1', status: 'cancelled', _count: { _all: 5 } },
    ]);

    const stats = await repository.statsFor('t1', ['p1', 'p2']);

    expect(db.spec.groupBy).toHaveBeenCalledTimes(1);
    expect(db.task.groupBy).toHaveBeenCalledTimes(1);
    expect(stats.get('p1')).toEqual({ specs_count: 3, specs_total: 4, specs_done: 2, specs_done_percent: 67, tasks_total: 4, tasks_done: 3 });
    expect(stats.get('p2')).toBeUndefined();
  });

  it('cancelled specs and tasks never count in the progress denominators', async () => {
    db.spec.groupBy.mockResolvedValue([{ project_id: 'p1', status: 'cancelled', _count: { _all: 2 } }]);
    db.task.groupBy.mockResolvedValue([{ project_id: 'p1', status: 'cancelled', _count: { _all: 3 } }]);

    const stats = await repository.statsFor('t1', ['p1']);

    expect(stats.get('p1')).toEqual({ specs_count: 0, specs_total: 2, specs_done: 0, specs_done_percent: 0, tasks_total: 0, tasks_done: 0 });
  });

  it('skips stats queries for an empty page', async () => {
    await expect(repository.statsFor('t1', [])).resolves.toEqual(new Map());
    expect(db.spec.groupBy).not.toHaveBeenCalled();
  });

  it('excludes archived apps unless asked', async () => {
    await repository.listApps('p1', false);
    expect(db.projectApp.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { project_id: 'p1', archived_at: null } }));
    await repository.listApps('p1', true);
    expect(db.projectApp.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { project_id: 'p1' } }));
  });

  it('finds an app by UUID or by name', async () => {
    await repository.findApp('p1', '22222222-2222-4222-8222-222222222222');
    expect(db.projectApp.findFirst).toHaveBeenLastCalledWith({
      where: { project_id: 'p1', id: '22222222-2222-4222-8222-222222222222' },
    });
    await repository.findApp('p1', 'allye-api');
    expect(db.projectApp.findFirst).toHaveBeenLastCalledWith({ where: { project_id: 'p1', name: 'allye-api' } });
  });

  it('ALY-24 AC-12: findTeamLabel loads {id,name,prefix} of a project team by tenant, soft-deleted teams included', async () => {
    await expect(repository.findTeamLabel('t1', 'team-a')).resolves.toEqual({ id: 'team-a', name: 'A', prefix: 'TA' });
    expect(db.team.findFirstOrThrow).toHaveBeenCalledWith({
      where: { id: 'team-a', tenant_id: 't1' },
      select: { id: true, name: true, prefix: true },
    });
  });
});
