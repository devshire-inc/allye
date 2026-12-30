import { Test, TestingModule } from '@nestjs/testing';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { AuditConfigRepository } from '../../../../../modules/audit/infrastructure/audit-config.repository.js';
import { LoggerService } from '../../../../../common/logging/logger.service.js';

const mockDb = {
  auditConfig: {
    create: jest.fn(),
    findUnique: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
  },
};

const createMockConfig = (overrides: Record<string, any> = {}) => ({
  id: 'config-1',
  tenant_id: 'tenant-1',
  tenant_type: 'organization',
  is_enabled: true,
  retention_days: 90,
  log_level: 'all',
  created_at: new Date('2026-01-10T10:00:00Z'),
  ...overrides,
});

describe('AuditConfigRepository', () => {
  let repository: AuditConfigRepository;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(LoggerService, 'logInfo').mockImplementation();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuditConfigRepository,
        { provide: PrismaService, useValue: mockDb },
      ],
    }).compile();

    repository = module.get<AuditConfigRepository>(AuditConfigRepository);
  });

  // ─── create() ──────────────────────────────────────────────────────────

  describe('create()', () => {
    it('should create an audit config and return formatted result', async () => {
      const dto = {
        tenant_id: 'tenant-1',
        tenant_type: 'organization',
        is_enabled: true,
        retention_days: 90,
        log_level: 'all',
      };

      const dbRow = createMockConfig();
      mockDb.auditConfig.create.mockResolvedValue(dbRow);

      const result = await repository.create(dto as any);

      expect(mockDb.auditConfig.create).toHaveBeenCalledWith({
        data: {
          tenant_id: 'tenant-1',
          tenant_type: 'organization',
          is_enabled: true,
          retention_days: 90,
          log_level: 'all',
        },
      });

      expect(result).toEqual({
        id: 'config-1',
        tenant_id: 'tenant-1',
        tenant_type: 'organization',
        is_enabled: true,
        retention_days: 90,
        log_level: 'all',
        created_at: dbRow.created_at,
      });

      expect(LoggerService.logInfo).toHaveBeenCalled();
    });
  });

  // ─── findByTenant() ────────────────────────────────────────────────────

  describe('findByTenant()', () => {
    it('should find config by composite key and return formatted result', async () => {
      const dbRow = createMockConfig();
      mockDb.auditConfig.findUnique.mockResolvedValue(dbRow);

      const result = await repository.findByTenant('tenant-1', 'organization');

      expect(mockDb.auditConfig.findUnique).toHaveBeenCalledWith({
        where: {
          tenant_id_tenant_type: {
            tenant_id: 'tenant-1',
            tenant_type: 'organization',
          },
        },
      });

      expect(result).toEqual(expect.objectContaining({
        id: 'config-1',
        tenant_id: 'tenant-1',
      }));
    });

    it('should return null when config is not found', async () => {
      mockDb.auditConfig.findUnique.mockResolvedValue(null);

      const result = await repository.findByTenant('tenant-2', 'individual');

      expect(result).toBeNull();
    });
  });

  // ─── update() ──────────────────────────────────────────────────────────

  describe('update()', () => {
    it('should update config by composite key and return formatted result', async () => {
      const updated = createMockConfig({ retention_days: 180, is_enabled: false });
      mockDb.auditConfig.update.mockResolvedValue(updated);

      const result = await repository.update('tenant-1', 'organization', {
        retention_days: 180,
        is_enabled: false,
      } as any);

      expect(mockDb.auditConfig.update).toHaveBeenCalledWith({
        where: {
          tenant_id_tenant_type: {
            tenant_id: 'tenant-1',
            tenant_type: 'organization',
          },
        },
        data: {
          is_enabled: false,
          retention_days: 180,
          log_level: undefined,
        },
      });

      expect(result.retention_days).toBe(180);
      expect(result.is_enabled).toBe(false);
      expect(LoggerService.logInfo).toHaveBeenCalled();
    });
  });
});
