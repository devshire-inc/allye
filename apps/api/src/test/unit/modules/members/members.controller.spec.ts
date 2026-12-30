import { Test, TestingModule } from '@nestjs/testing';
import { MembersController } from '../../../../modules/members/members.controller.js';
import { MembersService } from '../../../../modules/members/members.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';

describe('MembersController', () => {
  let controller: MembersController;
  let service: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1' },
  };

  beforeEach(async () => {
    service = {
      list: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [MembersController],
      providers: [
        { provide: MembersService, useValue: service },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<MembersController>(MembersController);
  });

  describe('list', () => {
    it('should call service.list with tenantId and parsed filters', async () => {
      const serviceResult = { data: [{ id: 'member-1' }], total: 1 };
      service.list.mockResolvedValue(serviceResult);

      const filters = { query: 'john', teamId: 'team-1', limit: 10, offset: 0 } as any;
      const result = await controller.list(mockReq, filters);

      expect(service.list).toHaveBeenCalledWith('tenant-1', {
        query: 'john',
        teamId: 'team-1',
        limit: 10,
        offset: 0,
      });
      expect(result).toEqual({
        statusCode: 200,
        data: [{ id: 'member-1' }],
        pagination: { total: 1, limit: 10, offset: 0 },
      });
    });

    it('should default limit to 50 and offset to 0 when not provided', async () => {
      service.list.mockResolvedValue({ data: [], total: 0 });

      const filters = {} as any;
      const result = await controller.list(mockReq, filters);

      expect(service.list).toHaveBeenCalledWith('tenant-1', {
        query: undefined,
        teamId: undefined,
        limit: 50,
        offset: 0,
      });
      expect(result.pagination).toEqual({ total: 0, limit: 50, offset: 0 });
    });

    it('should clamp limit to max 100', async () => {
      service.list.mockResolvedValue({ data: [], total: 0 });

      const filters = { limit: 200 } as any;
      const result = await controller.list(mockReq, filters);

      expect(service.list).toHaveBeenCalledWith('tenant-1', expect.objectContaining({ limit: 100 }));
      expect(result.pagination.limit).toBe(100);
    });

    it('should clamp limit to min 1', async () => {
      service.list.mockResolvedValue({ data: [], total: 0 });

      const filters = { limit: -5 } as any;
      const result = await controller.list(mockReq, filters);

      expect(service.list).toHaveBeenCalledWith('tenant-1', expect.objectContaining({ limit: 1 }));
      expect(result.pagination.limit).toBe(1);
    });

    it('should clamp offset to min 0', async () => {
      service.list.mockResolvedValue({ data: [], total: 0 });

      const filters = { offset: -10 } as any;
      const result = await controller.list(mockReq, filters);

      expect(service.list).toHaveBeenCalledWith('tenant-1', expect.objectContaining({ offset: 0 }));
      expect(result.pagination.offset).toBe(0);
    });
  });
});
