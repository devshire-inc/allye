import { ProjectInsightsService } from '../../../../modules/tasks/project-insights.service.js';
import { createMockAccess, projectsCtx } from '../projects/projects-test-helpers.js';
import { createMockTasksRepository, TEST_EPIC_ID, TEST_PROJECT_ID, TEST_SPEC_ID } from './tasks-test-helpers.js';

describe('ProjectInsightsService', () => {
  let repository: Record<string, jest.Mock>;
  let tasksRepository: ReturnType<typeof createMockTasksRepository>;
  let epicsRepository: { specStatusesByEpic: jest.Mock };
  let access: ReturnType<typeof createMockAccess>;
  let service: ProjectInsightsService;

  beforeEach(() => {
    repository = {
      graphTasks: jest.fn(async () => []),
      taskStatuses: jest.fn(async () => new Map()),
      specCountsByStatus: jest.fn(async () => new Map()),
      taskCountsByStatus: jest.fn(async () => new Map()),
      specsDoneSince: jest.fn(async () => 0),
      avgApprovedToDoneDays: jest.fn(async () => null),
      epicsOfProject: jest.fn(async () => []),
    };
    tasksRepository = createMockTasksRepository();
    epicsRepository = { specStatusesByEpic: jest.fn(async () => new Map()) };
    access = createMockAccess();
    access.loadProjectOrFail.mockResolvedValue({ id: TEST_PROJECT_ID, key: 'ALY', team_id: 't' });
    service = new ProjectInsightsService({} as any, repository as any, tasksRepository as any, epicsRepository as any, access as any);
  });

  it('velocity counts last 28 days and percent excludes cancelled', async () => {
    repository.specCountsByStatus.mockResolvedValue(new Map([['done', 3], ['cancelled', 2], ['in_progress', 1], ['draft', 2]]));
    repository.taskCountsByStatus.mockResolvedValue(new Map([['done', 5], ['todo', 1]]));
    repository.specsDoneSince.mockResolvedValue(3);
    repository.avgApprovedToDoneDays.mockResolvedValue(2.345);
    repository.epicsOfProject.mockResolvedValue([{ id: TEST_EPIC_ID, key: 'ALY-1', title: 'E', status: 'in_progress' }, { id: 'e2', key: 'ALY-9', title: 'Empty', status: 'planned' }]);
    epicsRepository.specStatusesByEpic.mockResolvedValue(new Map([[TEST_EPIC_ID, ['done', 'in_progress', 'cancelled']]]));

    const before = Date.now();
    const overview = await service.overview(projectsCtx(), 'ALY');
    const after = Date.now();
    const since: Date = repository.specsDoneSince.mock.calls[0][2];
    expect(since.getTime()).toBeGreaterThanOrEqual(before - 28 * 86_400_000);
    expect(since.getTime()).toBeLessThanOrEqual(after - 28 * 86_400_000);
    expect(overview).toEqual({
      specs_count: 6,
      specs_cancelled: 2,
      specs_total: 8,
      specs_done: 3,
      tasks_total: 6,
      tasks_done: 5,
      specs_by_status: { draft: 2, in_review: 0, approved: 0, in_progress: 1, done: 3, cancelled: 2 },
      specs_done_percent: 50,
      velocity_specs_per_week: 0.8,
      avg_approved_to_done_days: 2.3,
      tasks_by_status: { todo: 1, in_progress: 0, in_review: 0, done: 5, cancelled: 0 },
      epics: [
        { id: TEST_EPIC_ID, key: 'ALY-1', title: 'E', status: 'in_progress', progress: { done: 1, total: 2, percent: 50 } },
        { id: 'e2', key: 'ALY-9', title: 'Empty', status: 'planned', progress: { done: 0, total: 0, percent: 0 } },
      ],
    });
  });

  it('empty project has zeros and null average', async () => {
    const overview = await service.overview(projectsCtx(), 'ALY');
    expect(overview).toMatchObject({ specs_count: 0, specs_cancelled: 0, specs_total: 0, specs_done_percent: 0, tasks_total: 0, velocity_specs_per_week: 0, avg_approved_to_done_days: null, epics: [] });
  });

  it('graph edges point from dependency to dependent and filters resolve within the project', async () => {
    const node = (id: string, status: string) => ({ id, key: id, title: id, status, priority: 'medium', spec_id: TEST_SPEC_ID, spec_key: 'ALY-2', assignee_id: null });
    repository.graphTasks.mockResolvedValue([node('a', 'done'), node('b', 'todo')]);
    tasksRepository.listProjectEdges.mockResolvedValue([{ from: 'b', to: 'a' }]);
    repository.taskStatuses.mockResolvedValue(new Map([['a', 'done'], ['b', 'todo']]));
    const graph = await service.taskGraph(projectsCtx(), 'ALY', { spec_id: 'ALY-2', epic_id: 'ALY-1', include_done: false });
    expect(repository.graphTasks).toHaveBeenCalledWith('test-tenant-id', TEST_PROJECT_ID, {
      spec_id: TEST_SPEC_ID,
      epic_id: TEST_EPIC_ID,
      include_done: false,
      include_cancelled: false,
    });
    expect(graph.edges).toEqual([{ from: 'a', to: 'b' }]);
    expect(graph.nodes.map((n) => n.blocked)).toEqual([false, false]);
  });

  it('graph 404 for a spec or epic of another project', async () => {
    tasksRepository.findSpec.mockResolvedValue({ id: 's', project_id: 'other' });
    await expect(service.taskGraph(projectsCtx(), 'ALY', { spec_id: 'OTH-2' })).rejects.toMatchObject({ response: { code: 'SPEC_NOT_FOUND' } });
    tasksRepository.findEpic.mockResolvedValue(null);
    await expect(service.taskGraph(projectsCtx(), 'ALY', { epic_id: 'ALY-404' })).rejects.toMatchObject({ response: { code: 'EPIC_NOT_FOUND' } });
  });
});
