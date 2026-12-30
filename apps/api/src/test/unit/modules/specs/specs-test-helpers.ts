import { Spec } from '@prisma/client';
import {
  createMockProjectApp,
  createMockSpec,
  TEST_EPIC_ID,
  TEST_PROJECT_ID,
  TEST_SPEC_ID,
  TEST_TEAM_ID,
  TEST_USER_ID,
} from '../../../factories.js';

export const OTHER_USER_ID = '77777777-7777-4777-8777-777777777777';
export const OTHER_EPIC_ID = '88888888-8888-4888-8888-888888888888';
export const OTHER_SPEC_ID = '99999999-9999-4999-8999-999999999999';

/** `team {id, name, prefix}` label of the project (ALY-15 BR-05). */
export const teamLabel = { id: TEST_TEAM_ID, name: 'Core', prefix: 'CORE' };

export const projectRef = { id: TEST_PROJECT_ID, key: 'ALY', name: 'Allye', team_id: TEST_TEAM_ID, status: 'active' as const, team: teamLabel };

/** Spec as returned by SpecsRepository.findByIdOrKey (with project). */
export const specWithProject = (overrides: Partial<Spec> = {}) => ({ ...createMockSpec(overrides), project: projectRef });

/** Spec as returned by SpecsRepository.findDetail. */
export const specDetailRecord = (overrides: Partial<Spec> = {}, relations: Record<string, unknown> = {}) => {
  const spec = createMockSpec(overrides);
  return {
    ...spec,
    project: projectRef,
    epic: spec.epic_id ? { id: spec.epic_id, key: 'ALY-1', title: 'Checkout', status: 'planned', description: 'Epic goal' } : null,
    owner: { id: spec.owner_id, name: 'Owner' },
    apps: [],
    reviewers: [],
    approvals: [],
    depends_on: [],
    consumers: [],
    ...relations,
  };
};

export const approvalRecord = (overrides: Record<string, unknown> = {}) => ({
  id: 'approval-1',
  spec_id: TEST_SPEC_ID,
  version: 1,
  user_id: TEST_USER_ID,
  comment: null,
  source: 'web',
  created_at: new Date('2026-10-01T00:00:00.000Z'),
  user: { id: TEST_USER_ID, name: 'Owner' },
  ...overrides,
});

export type MockFns = Record<string, jest.Mock<any, any>>;

export const createMockSpecsRepository = (): MockFns => ({
  findByIdOrKey: jest.fn(),
  findDetail: jest.fn(),
  findDetailByIdOrKey: jest.fn(),
  detailCoverageInputs: jest.fn(async () => ({ taskStats: undefined, anchors: [], tasks: [], comments: [] })),
  lockSpecChain: jest.fn(),
  lockEpics: jest.fn(),
  lockSpec: jest.fn(),
  lockProjectGraph: jest.fn(),
  create: jest.fn(async (_tx: unknown, data: any) => createMockSpec({ ...data, id: TEST_SPEC_ID })),
  update: jest.fn(async (_tx: unknown, _id: string, data: any) => createMockSpec(data)),
  list: jest.fn(async () => ({ items: [], total: 0 })),
  listWhere: jest.fn(),
  staleCandidateIds: jest.fn(async () => []),
  lastActivity: jest.fn(async () => new Map()),
  specIdsWithEventsSince: jest.fn(async () => new Set<string>()),
  approvalsOnCurrent: jest.fn(async () => new Map()),
  taskStats: jest.fn(async () => new Map()),
  cardStats: jest.fn(async () => new Map()),
  taskStatuses: jest.fn(async () => []),
  tasksOfSpec: jest.fn(async () => []),
  createVersion: jest.fn(),
  listVersions: jest.fn(async () => []),
  getVersion: jest.fn(),
  approvalsCountByVersion: jest.fn(async () => new Map()),
  usersByIds: jest.fn(async () => []),
  listAnchors: jest.fn(async () => []),
  applyAnchorSync: jest.fn(),
  addApproval: jest.fn(),
  findApproval: jest.fn(async () => null),
  deleteApproval: jest.fn(),
  countApprovals: jest.fn(async () => 0),
  approvalsOfVersion: jest.fn(async () => []),
  listReviewers: jest.fn(async () => []),
  addReviewers: jest.fn(async () => 0),
  removeReviewer: jest.fn(async () => 0),
  listDependencies: jest.fn(async () => ({ depends_on: [], consumers: [] })),
  projectSpecEdges: jest.fn(async () => []),
  addDependency: jest.fn(async () => 1),
  removeDependency: jest.fn(async () => 0),
  specKeysByIds: jest.fn(async () => new Map()),
  appsOfProject: jest.fn(async () => []),
  linkedAppIds: jest.fn(async () => []),
  linkApps: jest.fn(),
  unlinkApps: jest.fn(),
  linkedApps: jest.fn(async () => []),
  teamMemberIds: jest.fn(async (_c: unknown, _t: string, ids: string[]) => new Set(ids)),
  findEpic: jest.fn(),
});

export const createMockEpicRecalculator = (): MockFns => ({
  recalc: jest.fn(async (_tx: unknown, epicId: string) => ({ changed: false, epicId })),
});

export const archivedApp = (id: string, name: string) =>
  createMockProjectApp({ id, name, archived_at: new Date('2026-09-01T00:00:00.000Z') });

export { TEST_EPIC_ID, TEST_PROJECT_ID, TEST_SPEC_ID, TEST_TEAM_ID, TEST_USER_ID };
