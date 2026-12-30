import { Task } from '@prisma/client';
import {
  createMockTask,
  TEST_EPIC_ID,
  TEST_PROJECT_ID,
  TEST_SPEC_ID,
  TEST_TASK_ID,
  TEST_TEAM_ID,
  TEST_USER_ID,
} from '../../../factories.js';
import { specWithProject, teamLabel } from '../specs/specs-test-helpers.js';

export type MockFns = Record<string, jest.Mock<any, any>>;

export const OTHER_TASK_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const THIRD_TASK_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const MEMBER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

export const taskProject = { id: TEST_PROJECT_ID, key: 'ALY', team_id: TEST_TEAM_ID, status: 'active' as const, team: teamLabel };
export const taskSpec = (overrides: Record<string, unknown> = {}) => ({
  id: TEST_SPEC_ID,
  key: 'ALY-2',
  title: 'Pay with card',
  status: 'approved' as const,
  epic_id: TEST_EPIC_ID,
  ...overrides,
});

/** Task as returned by TasksRepository.findByIdOrKey (with project and spec). */
export const taskWithContext = (overrides: Partial<Task> = {}, spec: Record<string, unknown> = {}) => ({
  ...createMockTask(overrides),
  project: taskProject,
  spec: taskSpec(spec),
});

/** Task as returned by TasksRepository.findDetail. */
export const taskDetailRecord = (overrides: Partial<Task> = {}, relations: Record<string, unknown> = {}) => ({
  ...createMockTask(overrides),
  spec: taskSpec(),
  project: { team: teamLabel },
  assignee: null,
  depends_on: [],
  blocks: [],
  ...relations,
});

export const createMockTasksRepository = (): MockFns => ({
  findByIdOrKey: jest.fn(async () => taskWithContext()),
  findDetail: jest.fn(async (_c: unknown, _t: string, id: string) => taskDetailRecord({ id })),
  findDetails: jest.fn(async (_c: unknown, _t: string, ids: string[]) => ids.map((id) => taskDetailRecord({ id }))),
  lockTask: jest.fn(),
  allocateTaskKeys: jest.fn(async (_tx: unknown, _s: string, count: number) => Array.from({ length: count }, (_, i) => `ALY-2.${i + 1}`)),
  nextPosition: jest.fn(async () => 0),
  create: jest.fn(async (_tx: unknown, data: any) => createMockTask({ ...data, id: TEST_TASK_ID })),
  createMany: jest.fn(),
  update: jest.fn(async (_tx: unknown, _id: string, data: any) => createMockTask(data)),
  list: jest.fn(async () => ({ items: [], total: 0 })),
  listWhere: jest.fn(),
  findNext: jest.fn(async () => null),
  findBySpecAndTitles: jest.fn(async () => []),
  findManyByIdsOrKeys: jest.fn(async () => []),
  listProjectEdges: jest.fn(async () => []),
  listDependencies: jest.fn(async () => ({ depends_on: [], blocks: [] })),
  dependenciesOf: jest.fn(async () => []),
  readyDependentsOf: jest.fn(async () => []),
  addDependencies: jest.fn(async (_tx: unknown, edges: unknown[]) => edges.length),
  removeDependency: jest.fn(async () => 0),
  taskKeysByIds: jest.fn(async (_c: unknown, ids: string[]) => new Map(ids.map((id) => [id, `KEY-${id.slice(0, 4)}`]))),
  specAnchors: jest.fn(async () => [
    { anchor: 'AC-01', text: 'First', deprecated: false },
    { anchor: 'AC-02', text: 'Second', deprecated: true },
    { anchor: 'BR-01', text: 'Rule', deprecated: false },
  ]),
  anchorsOfSpecs: jest.fn(async () => []),
  findSpec: jest.fn(async () => ({ id: TEST_SPEC_ID, key: 'ALY-2', title: 'Pay', status: 'approved', epic_id: TEST_EPIC_ID, project_id: TEST_PROJECT_ID })),
  findEpic: jest.fn(async () => ({ id: TEST_EPIC_ID, key: 'ALY-1', project_id: TEST_PROJECT_ID })),
});

export const createMockSpecsRepositoryForTasks = (): MockFns => ({
  lockSpecChain: jest.fn(),
  lockProjectGraph: jest.fn(),
});

export const createMockSpecsService = (spec = specWithProject({ status: 'approved' })): MockFns => ({
  loadOrFail: jest.fn(async () => spec),
  assertTeamMembers: jest.fn(),
});

export const createMockProgress = (): MockFns => ({
  recalcFromTasks: jest.fn(async () => ({})),
  publish: jest.fn(),
});

export { specWithProject, teamLabel, TEST_EPIC_ID, TEST_PROJECT_ID, TEST_SPEC_ID, TEST_TASK_ID, TEST_TEAM_ID, TEST_USER_ID };
