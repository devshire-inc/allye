import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException, ConflictException } from '@nestjs/common';
import { LlmProvider } from '@prisma/client';
import { UserLlmProvidersService } from '../../../../modules/user-llm-providers/user-llm-providers.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { EncryptionService } from '../../../../common/security/encryption.service.js';

describe('UserLlmProvidersService', () => {
  let service: UserLlmProvidersService;
  let prisma: Record<string, any>;
  let encryption: Record<string, jest.Mock>;

  const TEST_USER_ID = 'test-user-id';
  const TEST_PROVIDER_ID = 'provider-1';

  const createMockProvider = (overrides: Record<string, any> = {}) => ({
    id: TEST_PROVIDER_ID,
    user_id: TEST_USER_ID,
    provider: 'openai' as LlmProvider,
    api_key_encrypted: 'encrypted-key',
    is_active: true,
    last_used_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  });

  beforeEach(async () => {
    prisma = {
      userLlmProvider: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
        count: jest.fn(),
      },
    };

    encryption = {
      encrypt: jest.fn().mockReturnValue('encrypted-value'),
      decrypt: jest.fn().mockReturnValue('sk-1234567890abcdef'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UserLlmProvidersService,
        { provide: PrismaService, useValue: prisma },
        { provide: EncryptionService, useValue: encryption },
      ],
    }).compile();

    service = module.get<UserLlmProvidersService>(UserLlmProvidersService);
  });

  describe('create', () => {
    it('should create a provider with encrypted key', async () => {
      prisma.userLlmProvider.findUnique.mockResolvedValue(null);
      const mockProvider = createMockProvider({ api_key_encrypted: 'encrypted-value' });
      prisma.userLlmProvider.create.mockResolvedValue(mockProvider);

      const dto = { provider: 'openai' as LlmProvider, apiKey: 'sk-test-key' };
      const result = await service.create(TEST_USER_ID, dto as any);

      expect(encryption.encrypt).toHaveBeenCalledWith('sk-test-key');
      expect(prisma.userLlmProvider.create).toHaveBeenCalledWith({
        data: {
          user_id: TEST_USER_ID,
          provider: 'openai',
          api_key_encrypted: 'encrypted-value',
        },
      });
      expect(result.apiKeyMasked).toBe('****...cdef');
    });

    it('should throw ConflictException when provider already exists', async () => {
      prisma.userLlmProvider.findUnique.mockResolvedValue(createMockProvider());

      const dto = { provider: 'openai' as LlmProvider, apiKey: 'sk-test' };

      await expect(service.create(TEST_USER_ID, dto as any)).rejects.toThrow(ConflictException);
    });
  });

  describe('findAll', () => {
    it('should return all providers with masked keys', async () => {
      const providers = [
        createMockProvider({ provider: 'openai' }),
        createMockProvider({ id: 'p-2', provider: 'anthropic' }),
      ];
      prisma.userLlmProvider.findMany.mockResolvedValue(providers);

      const result = await service.findAll(TEST_USER_ID);

      expect(result).toHaveLength(2);
      expect(result[0].apiKeyMasked).toBe('****...cdef');
      expect(prisma.userLlmProvider.findMany).toHaveBeenCalledWith({
        where: { user_id: TEST_USER_ID },
        orderBy: { created_at: 'asc' },
      });
    });

    it('should return empty array when no providers', async () => {
      prisma.userLlmProvider.findMany.mockResolvedValue([]);

      const result = await service.findAll(TEST_USER_ID);

      expect(result).toEqual([]);
    });
  });

  describe('findOne', () => {
    it('should return a provider by id', async () => {
      prisma.userLlmProvider.findFirst.mockResolvedValue(createMockProvider());

      const result = await service.findOne(TEST_USER_ID, TEST_PROVIDER_ID);

      expect(result.id).toBe(TEST_PROVIDER_ID);
      expect(result.apiKeyMasked).toBe('****...cdef');
    });

    it('should throw NotFoundException when provider not found', async () => {
      prisma.userLlmProvider.findFirst.mockResolvedValue(null);

      await expect(service.findOne(TEST_USER_ID, 'bad-id')).rejects.toThrow(NotFoundException);
    });
  });

  describe('getActiveProviderKey', () => {
    it('should return decrypted key and update last_used_at', async () => {
      const provider = createMockProvider();
      prisma.userLlmProvider.findFirst.mockResolvedValue(provider);
      prisma.userLlmProvider.update.mockResolvedValue(provider);

      const result = await service.getActiveProviderKey(TEST_USER_ID, 'openai' as LlmProvider);

      expect(result).toBe('sk-1234567890abcdef');
      expect(encryption.decrypt).toHaveBeenCalledWith('encrypted-key');
      expect(prisma.userLlmProvider.update).toHaveBeenCalledWith({
        where: { id: TEST_PROVIDER_ID },
        data: { last_used_at: expect.any(Date) },
      });
    });

    it('should return null when no active provider found', async () => {
      prisma.userLlmProvider.findFirst.mockResolvedValue(null);

      const result = await service.getActiveProviderKey(TEST_USER_ID, 'openai' as LlmProvider);

      expect(result).toBeNull();
    });
  });

  describe('update', () => {
    it('should update api key when provided', async () => {
      prisma.userLlmProvider.findFirst.mockResolvedValue(createMockProvider());
      const updated = createMockProvider({ api_key_encrypted: 'encrypted-value' });
      prisma.userLlmProvider.update.mockResolvedValue(updated);

      const result = await service.update(TEST_USER_ID, TEST_PROVIDER_ID, { apiKey: 'new-key' } as any);

      expect(encryption.encrypt).toHaveBeenCalledWith('new-key');
      expect(prisma.userLlmProvider.update).toHaveBeenCalledWith({
        where: { id: TEST_PROVIDER_ID },
        data: expect.objectContaining({
          api_key_encrypted: 'encrypted-value',
          updated_at: expect.any(Date),
        }),
      });
      expect(result).toBeDefined();
    });

    it('should update isActive when provided', async () => {
      prisma.userLlmProvider.findFirst.mockResolvedValue(createMockProvider());
      prisma.userLlmProvider.update.mockResolvedValue(createMockProvider({ is_active: false }));

      await service.update(TEST_USER_ID, TEST_PROVIDER_ID, { isActive: false } as any);

      expect(prisma.userLlmProvider.update).toHaveBeenCalledWith({
        where: { id: TEST_PROVIDER_ID },
        data: expect.objectContaining({ is_active: false }),
      });
    });

    it('should throw NotFoundException when provider not found', async () => {
      prisma.userLlmProvider.findFirst.mockResolvedValue(null);

      await expect(
        service.update(TEST_USER_ID, 'bad-id', { apiKey: 'x' } as any),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('delete', () => {
    it('should delete provider', async () => {
      prisma.userLlmProvider.findFirst.mockResolvedValue(createMockProvider());
      prisma.userLlmProvider.delete.mockResolvedValue(createMockProvider());

      await service.delete(TEST_USER_ID, TEST_PROVIDER_ID);

      expect(prisma.userLlmProvider.delete).toHaveBeenCalledWith({
        where: { id: TEST_PROVIDER_ID },
      });
    });

    it('should throw NotFoundException when provider not found', async () => {
      prisma.userLlmProvider.findFirst.mockResolvedValue(null);

      await expect(service.delete(TEST_USER_ID, 'bad-id')).rejects.toThrow(NotFoundException);
    });
  });

  describe('hasActiveProvider', () => {
    it('should return true when active providers exist', async () => {
      prisma.userLlmProvider.count.mockResolvedValue(2);

      const result = await service.hasActiveProvider(TEST_USER_ID);

      expect(result).toBe(true);
    });

    it('should return false when no active providers', async () => {
      prisma.userLlmProvider.count.mockResolvedValue(0);

      const result = await service.hasActiveProvider(TEST_USER_ID);

      expect(result).toBe(false);
    });
  });

  describe('toResponseDto (via public methods)', () => {
    it('should mask key as ****...xxxx with last 4 chars', async () => {
      encryption.decrypt.mockReturnValue('my-secret-key-ABCD');
      prisma.userLlmProvider.findFirst.mockResolvedValue(createMockProvider());

      const result = await service.findOne(TEST_USER_ID, TEST_PROVIDER_ID);

      expect(result.apiKeyMasked).toBe('****...ABCD');
    });

    it('should fallback to ****...****  when decryption fails', async () => {
      encryption.decrypt.mockImplementation(() => { throw new Error('decrypt fail'); });
      prisma.userLlmProvider.findFirst.mockResolvedValue(createMockProvider());

      const result = await service.findOne(TEST_USER_ID, TEST_PROVIDER_ID);

      expect(result.apiKeyMasked).toBe('****...****');
    });
  });
});
