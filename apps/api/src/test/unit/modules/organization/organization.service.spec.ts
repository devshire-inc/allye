import { Test, TestingModule } from '@nestjs/testing';
import { OrganizationService } from '../../../../modules/organization/organization.service.js';
import { PLAN_FEATURES } from '../../../../common/plan-limits/plan-limits.constants.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { OrganizationRepository } from '../../../../modules/organization/infrastructure/organization.repository.js';
import { TEST_TENANT_ID, createMockTenant } from '../../../factories.js';

describe('OrganizationService', () => {
  let service: OrganizationService;
  let mockRepository: Record<string, jest.Mock>;

  const planLimits = { readPlan: jest.fn(), readUsage: jest.fn() };

  const mockSettings = {
    id: 'settings-id',
    tenant_id: TEST_TENANT_ID,
    cascade_status_move: false,
    created_at: new Date(),
    updated_at: new Date(),
  };

  const mockTenant = createMockTenant();

  beforeEach(async () => {
    mockRepository = {
      findByTenantId: jest.fn(),
      upsert: jest.fn(),
      findTenantById: jest.fn(),
      updateTenant: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrganizationService,
        { provide: OrganizationRepository, useValue: mockRepository },
        { provide: PlanLimitsService, useValue: planLimits },
      ],
    }).compile();

    service = module.get<OrganizationService>(OrganizationService);
  });

  describe('getSettings', () => {
    it('should return existing settings when found', async () => {
      mockRepository.findByTenantId.mockResolvedValue(mockSettings);

      const result = await service.getSettings(TEST_TENANT_ID);

      expect(result).toEqual(mockSettings);
      expect(mockRepository.findByTenantId).toHaveBeenCalledWith(TEST_TENANT_ID);
      expect(mockRepository.upsert).not.toHaveBeenCalled();
    });

    it('should create default settings when none exist', async () => {
      mockRepository.findByTenantId.mockResolvedValue(null);
      const defaultSettings = { ...mockSettings, cascade_status_move: false };
      mockRepository.upsert.mockResolvedValue(defaultSettings);

      const result = await service.getSettings(TEST_TENANT_ID);

      expect(result).toEqual(defaultSettings);
      expect(mockRepository.findByTenantId).toHaveBeenCalledWith(TEST_TENANT_ID);
      expect(mockRepository.upsert).toHaveBeenCalledWith(TEST_TENANT_ID, {});
    });
  });

  describe('getUsage', () => {
    it('AC-19, D-02: names the plan and gives scope and unit to all eight limits, in their order', async () => {
      planLimits.readPlan.mockResolvedValue({ name: 'Free', type: 'free' });
      planLimits.readUsage.mockResolvedValue(Object.values(PLAN_FEATURES).map((feature) => ({ feature, used: 1, limit: null })));

      const usage = await service.getUsage(TEST_TENANT_ID, 'user-1');

      expect(planLimits.readUsage).toHaveBeenCalledWith(TEST_TENANT_ID, 'user-1');
      expect(usage.plan).toEqual({ name: 'Free', type: 'free' });
      expect(usage.limits).toEqual(
        [
          ['max_teams', 'organization', 'count'],
          ['max_members', 'organization', 'count'],
          ['max_projects', 'organization', 'count'],
          ['max_pats', 'user', 'count'],
          ['storage_mb', 'organization', 'mb'],
          ['max_memories', 'organization', 'count'],
          ['max_skills', 'organization', 'count'],
          ['max_kb_pages', 'organization', 'count'],
        ].map(([feature, scope, unit]) => ({ feature, scope, unit, used: 1, limit: null })),
      );
    });
  });

  describe('updateSettings', () => {
    it('should update settings with provided dto', async () => {
      const dto = { cascade_status_move: true };
      const updatedSettings = { ...mockSettings, cascade_status_move: true };
      mockRepository.upsert.mockResolvedValue(updatedSettings);

      const result = await service.updateSettings(TEST_TENANT_ID, dto);

      expect(result).toEqual(updatedSettings);
      expect(mockRepository.upsert).toHaveBeenCalledWith(TEST_TENANT_ID, dto);
    });

    it('should handle empty dto', async () => {
      const dto = {};
      mockRepository.upsert.mockResolvedValue(mockSettings);

      const result = await service.updateSettings(TEST_TENANT_ID, dto);

      expect(result).toEqual(mockSettings);
      expect(mockRepository.upsert).toHaveBeenCalledWith(TEST_TENANT_ID, dto);
    });
  });

  describe('getTenant', () => {
    it('should return tenant when found', async () => {
      mockRepository.findTenantById.mockResolvedValue(mockTenant);

      const result = await service.getTenant(TEST_TENANT_ID);

      expect(result).toEqual(mockTenant);
      expect(mockRepository.findTenantById).toHaveBeenCalledWith(TEST_TENANT_ID);
    });

    it('should return null when tenant not found', async () => {
      mockRepository.findTenantById.mockResolvedValue(null);

      const result = await service.getTenant(TEST_TENANT_ID);

      expect(result).toBeNull();
    });
  });

  describe('updateTenant', () => {
    it('should update tenant with name and description', async () => {
      const dto = { name: 'New Name', description: 'New Desc' };
      const updatedTenant = { ...mockTenant, ...dto };
      mockRepository.updateTenant.mockResolvedValue(updatedTenant);

      const result = await service.updateTenant(TEST_TENANT_ID, dto);

      expect(result).toEqual(updatedTenant);
      expect(mockRepository.updateTenant).toHaveBeenCalledWith(TEST_TENANT_ID, dto);
    });

    it('should update tenant with only name', async () => {
      const dto = { name: 'New Name' };
      const updatedTenant = { ...mockTenant, name: 'New Name' };
      mockRepository.updateTenant.mockResolvedValue(updatedTenant);

      const result = await service.updateTenant(TEST_TENANT_ID, dto);

      expect(result).toEqual(updatedTenant);
      expect(mockRepository.updateTenant).toHaveBeenCalledWith(TEST_TENANT_ID, dto);
    });
  });

  describe('updateMfa', () => {
    it('should enable MFA', async () => {
      const dto = { mfa_required: true };
      const updatedTenant = { ...mockTenant, mfa_required: true };
      mockRepository.updateTenant.mockResolvedValue(updatedTenant);

      const result = await service.updateMfa(TEST_TENANT_ID, dto);

      expect(result).toEqual(updatedTenant);
      expect(mockRepository.updateTenant).toHaveBeenCalledWith(TEST_TENANT_ID, {
        mfa_required: true,
      });
    });

    it('should disable MFA', async () => {
      const dto = { mfa_required: false };
      const updatedTenant = { ...mockTenant, mfa_required: false };
      mockRepository.updateTenant.mockResolvedValue(updatedTenant);

      const result = await service.updateMfa(TEST_TENANT_ID, dto);

      expect(result).toEqual(updatedTenant);
      expect(mockRepository.updateTenant).toHaveBeenCalledWith(TEST_TENANT_ID, {
        mfa_required: false,
      });
    });
  });
});
