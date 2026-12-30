import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { TenantsRepository } from '../../../../../modules/tenants/infrastructure/tenants.repository.js';
import { CreateTenantDto, TenantType } from '../../../../../modules/tenants/dto/create-tenant.dto.js';

const TEST_OWNER_ID = 'owner-abc-123';
const TEST_TENANT_ID = 'tenant-xyz-456';

const mockDb = {
  tenant: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    create: jest.fn(),
  },
};

describe('TenantsRepository', () => {
  let repository: TenantsRepository;

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TenantsRepository,
        { provide: PrismaService, useValue: mockDb },
      ],
    }).compile();

    repository = module.get<TenantsRepository>(TenantsRepository);
  });

  // ─── list() ────────────────────────────────────────────────────────────

  describe('list()', () => {
    it('should list tenants for owner ordered by created_at desc', () => {
      mockDb.tenant.findMany.mockResolvedValue([]);

      repository.list(TEST_OWNER_ID);

      expect(mockDb.tenant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { user_id: TEST_OWNER_ID },
          orderBy: { created_at: 'desc' },
        }),
      );
    });

    it('should include updated_at in select when returnDescription is true', () => {
      mockDb.tenant.findMany.mockResolvedValue([]);

      repository.list(TEST_OWNER_ID, true);

      expect(mockDb.tenant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            id: true,
            user_id: true,
            name: true,
            description: true,
            type: true,
            status: true,
            created_at: true,
            updated_at: true,
          }),
        }),
      );
    });

    it('should not include updated_at in select when returnDescription is false', () => {
      mockDb.tenant.findMany.mockResolvedValue([]);

      repository.list(TEST_OWNER_ID, false);

      const call = mockDb.tenant.findMany.mock.calls[0][0];
      expect(call.select).not.toHaveProperty('updated_at');
      expect(call.select.id).toBe(true);
      expect(call.select.name).toBe(true);
    });
  });

  // ─── get() ─────────────────────────────────────────────────────────────

  describe('get()', () => {
    it('should find tenant by id and ownerId', async () => {
      const tenant = {
        id: TEST_TENANT_ID,
        user_id: TEST_OWNER_ID,
        name: 'My Org',
        type: TenantType.ENTERPRISE,
        status: 'active',
      };
      mockDb.tenant.findFirst.mockResolvedValue(tenant);

      const result = await repository.get(TEST_OWNER_ID, TEST_TENANT_ID);

      expect(result).toEqual(tenant);
      expect(mockDb.tenant.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: TEST_TENANT_ID, user_id: TEST_OWNER_ID },
        }),
      );
    });

    it('should include updated_at when returnDescription is true', async () => {
      mockDb.tenant.findFirst.mockResolvedValue(null);

      await repository.get(TEST_OWNER_ID, TEST_TENANT_ID, true);

      expect(mockDb.tenant.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            updated_at: true,
          }),
        }),
      );
    });
  });

  // ─── create() ──────────────────────────────────────────────────────────

  describe('create()', () => {
    it('should create tenant with correct data mapping', () => {
      const dto: CreateTenantDto = {
        name: 'New Org',
        description: 'A new organization',
        type: TenantType.ENTERPRISE,
        planId: 'plan-free-001',
        status: undefined,
      };
      const created = { id: TEST_TENANT_ID, ...dto };
      mockDb.tenant.create.mockResolvedValue(created);

      repository.create(TEST_OWNER_ID, dto);

      expect(mockDb.tenant.create).toHaveBeenCalledWith({
        data: {
          user_id: TEST_OWNER_ID,
          name: 'New Org',
          description: 'A new organization',
          type: TenantType.ENTERPRISE,
          status: 'active',
          plan_id: 'plan-free-001',
        },
      });
    });

    it('should default description to empty string when not provided', () => {
      const dto: CreateTenantDto = {
        name: 'Minimal Org',
        type: TenantType.INDIVIDUAL,
        planId: 'plan-123',
      };
      mockDb.tenant.create.mockResolvedValue({ id: TEST_TENANT_ID });

      repository.create(TEST_OWNER_ID, dto);

      expect(mockDb.tenant.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          description: '',
          status: 'active',
        }),
      });
    });
  });
});
