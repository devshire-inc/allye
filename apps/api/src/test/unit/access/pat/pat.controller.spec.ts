import { Test, TestingModule } from '@nestjs/testing';
import { PatController } from '../../../../access/pat/pat.controller.js';
import { PatService } from '../../../../access/pat/pat.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { isSudoRoute } from '../../../../access/permissions/step-up.js';

describe('PatController', () => {
  let controller: PatController;
  let patService: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1' },
  };

  beforeEach(async () => {
    patService = {
      create: jest.fn(),
      list: jest.fn(),
      revoke: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PatController],
      providers: [
        { provide: PatService, useValue: patService },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<PatController>(PatController);
  });

  describe('create', () => {
    it('should extract userId and call patService.create', async () => {
      const dto = { name: 'My Token', expiresIn: 30 };
      const expected = { token: 'pat_ab12cd.ef3456' };
      patService.create.mockResolvedValue(expected);

      const result = await controller.create(dto as any, mockReq);

      expect(patService.create).toHaveBeenCalledWith('user-1', 'tenant-1', dto);
      expect(result).toEqual(expected);
    });
  });

  describe('list', () => {
    it('should extract userId and call patService.list', async () => {
      const expected = [{ id: 'pat-1', name: 'Token 1' }];
      patService.list.mockResolvedValue(expected);

      const result = await controller.list(mockReq);

      expect(patService.list).toHaveBeenCalledWith('user-1', 'tenant-1');
      expect(result).toEqual(expected);
    });
  });

  describe('revoke', () => {
    it('should extract userId and call patService.revoke, returning ok', async () => {
      patService.revoke.mockResolvedValue({ count: 1 });

      const result = await controller.revoke('pat-1', mockReq);

      expect(patService.revoke).toHaveBeenCalledWith('user-1', 'tenant-1', 'pat-1');
      expect(result).toEqual({ ok: true });
    });

    it('answers 404 when no token of the current organization matched, so nobody believes it is gone (ALY-331 AC-03)', async () => {
      patService.revoke.mockResolvedValue({ count: 0 });

      await expect(controller.revoke('pat-of-another-organization', mockReq)).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('step-up metadata (ALY-192 D-15)', () => {
    it('requires sudo to create and revoke a PAT, not to list them', () => {
      expect(isSudoRoute(PatController.prototype.create, PatController)).toBe(true);
      expect(isSudoRoute(PatController.prototype.revoke, PatController)).toBe(true);
      expect(isSudoRoute(PatController.prototype.list, PatController)).toBe(false);
    });
  });
});
