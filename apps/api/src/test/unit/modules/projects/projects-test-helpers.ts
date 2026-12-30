import { ProjectsRequestContext } from '../../../../modules/projects/shared/projects-request-context.js';
import { TEST_TEAM_ID, TEST_TENANT_ID, TEST_USER_ID } from '../../../factories.js';

export const projectsCtx = (overrides: Partial<ProjectsRequestContext> = {}): ProjectsRequestContext => ({
  tenantId: TEST_TENANT_ID,
  userId: TEST_USER_ID,
  teamId: TEST_TEAM_ID,
  teamIds: [TEST_TEAM_ID],
  source: 'web',
  ...overrides,
});

/** Prisma mock whose interactive $transaction runs the callback with `tx`. */
export const createTxPrisma = (tx: Record<string, any> = {}) => {
  const prisma: Record<string, any> = { ...tx };
  prisma.$transaction = jest.fn(async (cb: (client: any) => Promise<unknown>) => cb(tx));
  return prisma;
};

export const createMockAccess = () => ({
  loadProjectOrFail: jest.fn(),
  assertCanRead: jest.fn().mockResolvedValue(undefined),
  assertCanReadProjectId: jest.fn().mockResolvedValue(undefined),
  assertCanWrite: jest.fn().mockResolvedValue(undefined),
  assertCanCreate: jest.fn().mockResolvedValue(undefined),
  assertCanCreateIn: jest.fn().mockResolvedValue(undefined),
  assertNotArchived: jest.fn(),
});

export const createMockRecorder = () => ({
  recordInTx: jest.fn(async (_tx: unknown, base: any, changes: unknown[]) =>
    changes.length ? { batchId: 'batch-1', entityType: base.entityType, entityId: base.entityId, count: changes.length } : null,
  ),
});

export const createMockPublisher = () => ({
  publish: jest.fn(),
  publishActivity: jest.fn(),
});
