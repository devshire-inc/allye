import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { MembersRepository } from '../../../../../modules/members/infrastructure/members.repository.js';

const TEST_TENANT_ID = 'test-tenant-id';
const TEST_TEAM_ID = 'test-team-id';

const createMockTenantUser = (overrides: Record<string, any> = {}) => ({
  id: 'tu-1',
  user_id: 'user-1',
  name: 'Alice Smith',
  email: 'alice@example.com',
  ...overrides,
});

describe('MembersRepository', () => {
  let repository: MembersRepository;
  let mockPrisma: {
    tenantUser: {
      findMany: jest.Mock;
      count: jest.Mock;
    };
    $transaction: jest.Mock;
  };

  beforeEach(async () => {
    mockPrisma = {
      tenantUser: {
        findMany: jest.fn(),
        count: jest.fn(),
      },
      $transaction: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MembersRepository,
        { provide: PrismaService, useValue: mockPrisma },
      ],
    }).compile();

    repository = module.get<MembersRepository>(MembersRepository);
  });

  // ─── list() ───────────────────────────────────────────────────────────

  describe('list()', () => {
    it('should return mapped members with total count using default pagination', async () => {
      const rawData = [
        createMockTenantUser(),
        createMockTenantUser({
          id: 'tu-2',
          user_id: 'user-2',
          name: 'Bob Jones',
          email: 'bob@example.com',
        }),
      ];
      mockPrisma.$transaction.mockResolvedValue([rawData, 2]);

      const result = await repository.list(TEST_TENANT_ID);

      expect(result).toEqual({
        data: [
          { id: 'user-1', name: 'Alice Smith', email: 'alice@example.com' },
          { id: 'user-2', name: 'Bob Jones', email: 'bob@example.com' },
        ],
        total: 2,
      });

      // $transaction is called with the array of Prisma query promises
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('should apply teamId filter on user.team_members relation', async () => {
      mockPrisma.$transaction.mockResolvedValue([[], 0]);

      await repository.list(TEST_TENANT_ID, { teamId: TEST_TEAM_ID });

      // Verify the findMany and count were called (via $transaction array).
      // The transaction receives the Prisma query promises, so we verify
      // that the underlying model methods were invoked with correct where.
      expect(mockPrisma.tenantUser.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tenant_id: TEST_TENANT_ID,
            status: 'active',
            user: {
              team_members: {
                some: { team_id: TEST_TEAM_ID, team: { deleted_at: null } },
              },
            },
          }),
          select: {
            id: true,
            user_id: true,
            name: true,
            email: true,
          },
          orderBy: { name: 'asc' },
          take: 100,
          skip: 0,
        }),
      );
    });

    it('should apply query filter with OR on name and email', async () => {
      mockPrisma.$transaction.mockResolvedValue([[], 0]);

      await repository.list(TEST_TENANT_ID, { query: 'alice' });

      expect(mockPrisma.tenantUser.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            tenant_id: TEST_TENANT_ID,
            status: 'active',
            OR: [
              { name: { contains: 'alice', mode: 'insensitive' } },
              { email: { contains: 'alice', mode: 'insensitive' } },
            ],
          }),
        }),
      );
    });
  });
});
