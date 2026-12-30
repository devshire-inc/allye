import { Test, TestingModule } from '@nestjs/testing';
import { UserLlmProvidersController } from '../../../../modules/user-llm-providers/user-llm-providers.controller.js';
import { UserLlmProvidersService } from '../../../../modules/user-llm-providers/user-llm-providers.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';

describe('UserLlmProvidersController', () => {
  let controller: UserLlmProvidersController;
  let service: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1' },
  };

  beforeEach(async () => {
    service = {
      create: jest.fn(),
      findAll: jest.fn(),
      findOne: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UserLlmProvidersController],
      providers: [
        { provide: UserLlmProvidersService, useValue: service },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<UserLlmProvidersController>(UserLlmProvidersController);
  });

  describe('create', () => {
    it('should create a provider configuration', async () => {
      const dto = { provider: 'openai', apiKey: 'sk-123' };
      const expected = { id: 'prov-1', provider: 'openai' };
      service.create.mockResolvedValue(expected);

      const result = await controller.create(mockReq, dto as any);

      expect(service.create).toHaveBeenCalledWith('user-1', dto);
      expect(result).toEqual(expected);
    });
  });

  describe('findAll', () => {
    it('should return all provider configurations', async () => {
      const expected = [{ id: 'prov-1', provider: 'openai' }];
      service.findAll.mockResolvedValue(expected);

      const result = await controller.findAll(mockReq);

      expect(service.findAll).toHaveBeenCalledWith('user-1');
      expect(result).toEqual(expected);
    });
  });

  describe('findOne', () => {
    it('should return a specific provider configuration', async () => {
      const expected = { id: 'prov-1', provider: 'openai' };
      service.findOne.mockResolvedValue(expected);

      const result = await controller.findOne(mockReq, 'prov-1');

      expect(service.findOne).toHaveBeenCalledWith('user-1', 'prov-1');
      expect(result).toEqual(expected);
    });
  });

  describe('update', () => {
    it('should update a provider configuration', async () => {
      const dto = { apiKey: 'sk-456' };
      const expected = { id: 'prov-1', provider: 'openai' };
      service.update.mockResolvedValue(expected);

      const result = await controller.update(mockReq, 'prov-1', dto as any);

      expect(service.update).toHaveBeenCalledWith('user-1', 'prov-1', dto);
      expect(result).toEqual(expected);
    });
  });

  describe('remove', () => {
    it('should delete a provider configuration', async () => {
      service.delete.mockResolvedValue(undefined);

      const result = await controller.remove(mockReq, 'prov-1');

      expect(service.delete).toHaveBeenCalledWith('user-1', 'prov-1');
      expect(result).toBeUndefined();
    });
  });
});
