import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException } from '@nestjs/common';
import { TenantUsersService } from '../../../../modules/tenant-users/tenant-users.service.js';
import { TenantUsersRepository } from '../../../../modules/tenant-users/infrastructure/tenant-users.repository.js';
import { TEST_TENANT_ID, createMockTenantUser } from '../../../factories.js';

describe('TenantUsersService', () => {
  let service: TenantUsersService;
  let mockRepo: Record<string, jest.Mock>;

  const mockTenantUser = createMockTenantUser();

  beforeEach(async () => {
    mockRepo = {
      findByEmail: jest.fn(),
      create: jest.fn(),
      findById: jest.fn(),
      list: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TenantUsersService,
        { provide: TenantUsersRepository, useValue: mockRepo },
      ],
    }).compile();

    service = module.get<TenantUsersService>(TenantUsersService);
  });

  describe('create', () => {
    const dto = { email: 'new@example.com', name: 'New User' } as any;

    it('should create tenant user when email does not exist', async () => {
      mockRepo.findByEmail.mockResolvedValue(null);
      mockRepo.create.mockResolvedValue(mockTenantUser);

      const result = await service.create(TEST_TENANT_ID, dto);

      expect(result).toEqual(mockTenantUser);
      expect(mockRepo.findByEmail).toHaveBeenCalledWith(TEST_TENANT_ID, dto.email);
      expect(mockRepo.create).toHaveBeenCalledWith(TEST_TENANT_ID, dto);
    });

    it('should throw ConflictException when email already exists', async () => {
      mockRepo.findByEmail.mockResolvedValue(mockTenantUser);

      await expect(service.create(TEST_TENANT_ID, dto)).rejects.toThrow(ConflictException);
      expect(mockRepo.create).not.toHaveBeenCalled();
    });
  });

  describe('findByEmail', () => {
    it('should delegate to repository', async () => {
      mockRepo.findByEmail.mockResolvedValue(mockTenantUser);

      const result = await service.findByEmail(TEST_TENANT_ID, 'test@example.com');

      expect(result).toEqual(mockTenantUser);
      expect(mockRepo.findByEmail).toHaveBeenCalledWith(TEST_TENANT_ID, 'test@example.com');
    });
  });

  describe('findById', () => {
    it('should delegate to repository', async () => {
      mockRepo.findById.mockResolvedValue(mockTenantUser);

      const result = await service.findById(TEST_TENANT_ID, mockTenantUser.id);

      expect(result).toEqual(mockTenantUser);
      expect(mockRepo.findById).toHaveBeenCalledWith(TEST_TENANT_ID, mockTenantUser.id);
    });
  });

  describe('list', () => {
    it('should delegate to repository', async () => {
      mockRepo.list.mockResolvedValue([mockTenantUser]);

      const result = await service.list(TEST_TENANT_ID);

      expect(result).toEqual([mockTenantUser]);
      expect(mockRepo.list).toHaveBeenCalledWith(TEST_TENANT_ID);
    });
  });
});
