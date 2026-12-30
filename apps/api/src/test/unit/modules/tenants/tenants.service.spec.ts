import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { TenantsService } from '../../../../modules/tenants/tenants.service.js';
import { TenantsRepository } from '../../../../modules/tenants/infrastructure/tenants.repository.js';
import { createMockI18nService } from '../../../mocks.js';
import { TEST_USER_ID, createMockTenant } from '../../../factories.js';

describe('TenantsService', () => {
  let service: TenantsService;
  let mockRepo: Record<string, jest.Mock>;

  const mockTenant = createMockTenant();

  beforeEach(async () => {
    mockRepo = {
      list: jest.fn(),
      get: jest.fn(),
      create: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TenantsService,
        { provide: TenantsRepository, useValue: mockRepo },
        { provide: I18nService, useValue: createMockI18nService() },
      ],
    }).compile();

    service = module.get<TenantsService>(TenantsService);
  });

  describe('list', () => {
    it('should list tenants for owner', () => {
      mockRepo.list.mockReturnValue([mockTenant]);

      const result = service.list(TEST_USER_ID);

      expect(result).toEqual([mockTenant]);
      expect(mockRepo.list).toHaveBeenCalledWith(TEST_USER_ID, false);
    });

    it('should pass returnDescription flag', () => {
      mockRepo.list.mockReturnValue([]);

      service.list(TEST_USER_ID, true);

      expect(mockRepo.list).toHaveBeenCalledWith(TEST_USER_ID, true);
    });
  });

  describe('get', () => {
    it('should return tenant when found', async () => {
      mockRepo.get.mockResolvedValue(mockTenant);

      const result = await service.get(TEST_USER_ID, mockTenant.id);

      expect(result).toEqual(mockTenant);
      expect(mockRepo.get).toHaveBeenCalledWith(TEST_USER_ID, mockTenant.id, false);
    });

    it('should throw NotFoundException when not found', async () => {
      mockRepo.get.mockResolvedValue(null);

      await expect(service.get(TEST_USER_ID, 'non-existent')).rejects.toThrow(NotFoundException);
    });

    it('should pass returnDescription flag', async () => {
      mockRepo.get.mockResolvedValue(mockTenant);

      await service.get(TEST_USER_ID, mockTenant.id, true);

      expect(mockRepo.get).toHaveBeenCalledWith(TEST_USER_ID, mockTenant.id, true);
    });
  });

  describe('create', () => {
    it('should delegate to repository', () => {
      const dto = { name: 'New Tenant' } as any;
      mockRepo.create.mockReturnValue(mockTenant);

      const result = service.create(TEST_USER_ID, dto);

      expect(result).toEqual(mockTenant);
      expect(mockRepo.create).toHaveBeenCalledWith(TEST_USER_ID, dto);
    });
  });
});
