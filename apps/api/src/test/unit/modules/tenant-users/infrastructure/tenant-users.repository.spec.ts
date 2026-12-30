import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { TenantUsersRepository } from '../../../../../modules/tenant-users/infrastructure/tenant-users.repository.js';
import { CreateTenantUserDto } from '../../../../../modules/tenant-users/dto/create-tenant-user.dto.js';

const TEST_TENANT_ID = 'tenant-abc-123';
const TEST_USER_ID = 'user-xyz-456';

const mockDb = {
  tenantUser: {
    create: jest.fn(),
    findFirst: jest.fn(),
    findMany: jest.fn(),
  },
};

describe('TenantUsersRepository', () => {
  let repository: TenantUsersRepository;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TenantUsersRepository,
        { provide: PrismaService, useValue: mockDb },
      ],
    }).compile();

    repository = module.get<TenantUsersRepository>(TenantUsersRepository);
  });

  // ─── create() ──────────────────────────────────────────────────────────

  describe('create()', () => {
    it('should create a tenant user with correct data mapping', async () => {
      const dto: CreateTenantUserDto = {
        userId: TEST_USER_ID,
        email: 'user@company.com',
        name: 'John Doe',
        status: undefined,
      };
      const created = {
        id: 'tu-1',
        tenant_id: TEST_TENANT_ID,
        user_id: TEST_USER_ID,
        email: 'user@company.com',
        name: 'John Doe',
        status: 'active',
      };
      mockDb.tenantUser.create.mockResolvedValue(created);

      const result = await repository.create(TEST_TENANT_ID, dto);

      expect(result).toEqual(created);
      expect(mockDb.tenantUser.create).toHaveBeenCalledWith({
        data: {
          tenant_id: TEST_TENANT_ID,
          user_id: TEST_USER_ID,
          email: 'user@company.com',
          name: 'John Doe',
          status: 'active',
        },
      });
    });

    it('should use provided status when explicitly set', async () => {
      const dto: CreateTenantUserDto = {
        userId: TEST_USER_ID,
        email: 'invited@company.com',
        name: 'Jane Doe',
        status: 'invited' as any,
      };
      mockDb.tenantUser.create.mockResolvedValue({ id: 'tu-2' });

      await repository.create(TEST_TENANT_ID, dto);

      expect(mockDb.tenantUser.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: 'invited',
        }),
      });
    });
  });

  // ─── findByEmail() ────────────────────────────────────────────────────

  describe('findByEmail()', () => {
    it('should find tenant user by tenantId and email', async () => {
      const tenantUser = {
        id: 'tu-1',
        tenant_id: TEST_TENANT_ID,
        email: 'user@company.com',
        name: 'John Doe',
      };
      mockDb.tenantUser.findFirst.mockResolvedValue(tenantUser);

      const result = await repository.findByEmail(TEST_TENANT_ID, 'user@company.com');

      expect(result).toEqual(tenantUser);
      expect(mockDb.tenantUser.findFirst).toHaveBeenCalledWith({
        where: {
          tenant_id: TEST_TENANT_ID,
          email: 'user@company.com',
        },
      });
    });

    it('should return null when no user found with email', async () => {
      mockDb.tenantUser.findFirst.mockResolvedValue(null);

      const result = await repository.findByEmail(TEST_TENANT_ID, 'nonexistent@company.com');

      expect(result).toBeNull();
    });
  });

  // ─── list() ────────────────────────────────────────────────────────────

  describe('list()', () => {
    it('should list tenant users with user and access_groups includes', async () => {
      const users = [
        {
          id: 'tu-1',
          tenant_id: TEST_TENANT_ID,
          user: { id: TEST_USER_ID, name: 'John' },
          access_groups: [
            {
              group: {
                id: 'grp-1',
                name: 'Admin',
                group_permissions: [{ id: 'perm-1', action: 'read' }],
              },
            },
          ],
        },
      ];
      mockDb.tenantUser.findMany.mockResolvedValue(users);

      const result = await repository.list(TEST_TENANT_ID);

      expect(result).toEqual(users);
      expect(mockDb.tenantUser.findMany).toHaveBeenCalledWith({
        where: { tenant_id: TEST_TENANT_ID },
        include: {
          user: true,
          access_groups: {
            include: {
              group: {
                include: {
                  group_permissions: true,
                },
              },
            },
          },
        },
      });
    });
  });
});
