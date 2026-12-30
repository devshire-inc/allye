import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { OrganizationRepository } from '../../../../../modules/organization/infrastructure/organization.repository.js';

const TEST_TENANT_ID = 'test-tenant-id';

const createMockTenantSettings = (overrides: Record<string, any> = {}) => ({
  id: 'settings-1',
  tenant_id: TEST_TENANT_ID,
  cascade_status_move: false,
  created_at: new Date('2026-01-10T10:00:00Z'),
  updated_at: new Date('2026-01-10T10:00:00Z'),
  ...overrides,
});

const createMockTenant = (overrides: Record<string, any> = {}) => ({
  id: TEST_TENANT_ID,
  name: 'Test Organization',
  description: 'A test organization',
  type: 'individual',
  status: 'active',
  mfa_required: false,
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-01T00:00:00Z'),
  ...overrides,
});

describe('OrganizationRepository', () => {
  let repository: OrganizationRepository;
  let mockDb: {
    tenantSettings: {
      findUnique: jest.Mock;
      upsert: jest.Mock;
    };
    tenant: {
      findUnique: jest.Mock;
      update: jest.Mock;
    };
  };

  beforeEach(async () => {
    mockDb = {
      tenantSettings: {
        findUnique: jest.fn(),
        upsert: jest.fn(),
      },
      tenant: {
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrganizationRepository,
        { provide: PrismaService, useValue: mockDb },
      ],
    }).compile();

    repository = module.get<OrganizationRepository>(OrganizationRepository);
  });

  // ─── findByTenantId() ─────────────────────────────────────────────────

  describe('findByTenantId()', () => {
    it('should return tenant settings by tenantId', async () => {
      const settings = createMockTenantSettings();
      mockDb.tenantSettings.findUnique.mockResolvedValue(settings);

      const result = await repository.findByTenantId(TEST_TENANT_ID);

      expect(result).toEqual(settings);
      expect(mockDb.tenantSettings.findUnique).toHaveBeenCalledWith({
        where: { tenant_id: TEST_TENANT_ID },
      });
    });

    it('should return null when settings do not exist', async () => {
      mockDb.tenantSettings.findUnique.mockResolvedValue(null);

      const result = await repository.findByTenantId('nonexistent');

      expect(result).toBeNull();
    });
  });

  // ─── upsert() ─────────────────────────────────────────────────────────

  describe('upsert()', () => {
    it('should upsert tenant settings with correct create and update data', async () => {
      const data = { cascade_status_move: true };
      const upserted = createMockTenantSettings({ cascade_status_move: true });
      mockDb.tenantSettings.upsert.mockResolvedValue(upserted);

      const result = await repository.upsert(TEST_TENANT_ID, data);

      expect(result).toEqual(upserted);
      expect(mockDb.tenantSettings.upsert).toHaveBeenCalledWith({
        where: { tenant_id: TEST_TENANT_ID },
        create: {
          tenant_id: TEST_TENANT_ID,
          ...data,
        },
        update: {
          ...data,
          updated_at: expect.any(Date),
        },
      });
    });
  });

  // ─── findTenantById() ─────────────────────────────────────────────────

  describe('findTenantById()', () => {
    it('should return tenant with selected fields', async () => {
      const tenant = createMockTenant();
      mockDb.tenant.findUnique.mockResolvedValue(tenant);

      const result = await repository.findTenantById(TEST_TENANT_ID);

      expect(result).toEqual(tenant);
      expect(mockDb.tenant.findUnique).toHaveBeenCalledWith({
        where: { id: TEST_TENANT_ID },
        select: {
          id: true,
          name: true,
          description: true,
          type: true,
          status: true,
          mfa_required: true,
          created_at: true,
          updated_at: true,
        },
      });
    });
  });

  // ─── updateTenant() ───────────────────────────────────────────────────

  describe('updateTenant()', () => {
    it('should update tenant and return selected fields', async () => {
      const data = { name: 'Updated Org', mfa_required: true };
      const updated = createMockTenant({ name: 'Updated Org', mfa_required: true });
      mockDb.tenant.update.mockResolvedValue(updated);

      const result = await repository.updateTenant(TEST_TENANT_ID, data);

      expect(result).toEqual(updated);
      expect(mockDb.tenant.update).toHaveBeenCalledWith({
        where: { id: TEST_TENANT_ID },
        data: {
          ...data,
          updated_at: expect.any(Date),
        },
        select: {
          id: true,
          name: true,
          description: true,
          type: true,
          status: true,
          mfa_required: true,
          created_at: true,
          updated_at: true,
        },
      });
    });
  });
});
