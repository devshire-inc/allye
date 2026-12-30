import { Test, TestingModule } from '@nestjs/testing';
import { I18nService } from 'nestjs-i18n';
import { TeamsController } from '../../../../modules/teams/teams.controller.js';
import { TeamsService } from '../../../../modules/teams/teams.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { NO_PERMISSION_REQUIRED_KEY, PERMISSIONS_KEY } from '../../../../access/permissions/decorators/permissions.decorator.js';
import { createMockI18nService } from '../../../mocks.js';

describe('TeamsController', () => {
  let controller: TeamsController;
  let service: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1' },
  };

  beforeEach(async () => {
    service = {
      list: jest.fn(),
      listAll: jest.fn(),
      listSummary: jest.fn(),
      getById: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [TeamsController],
      providers: [
        { provide: TeamsService, useValue: service },
        { provide: I18nService, useValue: createMockI18nService() },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<TeamsController>(TeamsController);
  });

  describe('list', () => {
    it('should list active teams when include_deleted is not set', async () => {
      const expected = [{ id: 'team-1', name: 'Dev' }];
      service.list.mockResolvedValue(expected);

      const result = await controller.list(mockReq);

      expect(service.list).toHaveBeenCalledWith('tenant-1');
      expect(service.listAll).not.toHaveBeenCalled();
      expect(result).toEqual(expected);
    });

    it('should list all teams including deleted when include_deleted is "true"', async () => {
      const deletedTeam = { id: 'team-2', name: 'Old', deleted_at: '2026-04-26T00:00:00Z' };
      const expected = [{ id: 'team-1', name: 'Dev' }, deletedTeam];
      service.listAll.mockResolvedValue(expected);

      const result = await controller.list(mockReq, 'true');

      expect(service.listAll).toHaveBeenCalledWith('tenant-1');
      expect(service.list).not.toHaveBeenCalled();
      expect(result).toEqual(expected);
    });

    it('should list active teams when include_deleted is "false"', async () => {
      const expected = [{ id: 'team-1', name: 'Dev' }];
      service.list.mockResolvedValue(expected);

      const result = await controller.list(mockReq, 'false');

      expect(service.list).toHaveBeenCalledWith('tenant-1');
      expect(service.listAll).not.toHaveBeenCalled();
      expect(result).toEqual(expected);
    });

    it('should list active teams when include_deleted is undefined', async () => {
      const expected = [{ id: 'team-1', name: 'Dev' }];
      service.list.mockResolvedValue(expected);

      const result = await controller.list(mockReq, undefined);

      expect(service.list).toHaveBeenCalledWith('tenant-1');
      expect(service.listAll).not.toHaveBeenCalled();
      expect(result).toEqual(expected);
    });
  });

  describe('summary', () => {
    it('should list team summaries', async () => {
      const expected = [{ id: 'team-1', name: 'Dev' }];
      service.listSummary.mockResolvedValue(expected);

      const result = await controller.summary(mockReq);

      expect(service.listSummary).toHaveBeenCalledWith('tenant-1');
      expect(result).toEqual(expected);
    });
  });

  describe('permission metadata (ALY-230 AC-04)', () => {
    const proto = TeamsController.prototype;

    it('opts summary out with a reason of at least 20 characters and no RBAC permission', () => {
      const reason = Reflect.getMetadata(NO_PERMISSION_REQUIRED_KEY, proto.summary);
      expect(typeof reason).toBe('string');
      expect(reason.length).toBeGreaterThanOrEqual(20);
      expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.summary)).toBeUndefined();
    });

    it.each(['list', 'get'] as const)('keeps %s behind a module permission', (name) => {
      expect(Reflect.getMetadata(NO_PERMISSION_REQUIRED_KEY, proto[name])).toBeUndefined();
      expect(Reflect.getMetadata(PERMISSIONS_KEY, proto[name])).toEqual([
        { module: 'access_management', action: 'select' },
      ]);
    });
  });

  describe('get', () => {
    it('should get team by ID', async () => {
      const expected = { id: 'team-1', name: 'Dev' };
      service.getById.mockResolvedValue(expected);

      const result = await controller.get('team-1', mockReq);

      expect(service.getById).toHaveBeenCalledWith('tenant-1', 'team-1');
      expect(result).toEqual(expected);
    });
  });

  describe('create', () => {
    it('should create a team and return message', async () => {
      const dto = { name: 'New Team', prefix: 'NEW' };
      const team = { id: 'team-2', ...dto };
      service.create.mockResolvedValue(team);

      const result = await controller.create(dto as any, mockReq, 'en');

      expect(service.create).toHaveBeenCalledWith('tenant-1', dto, mockReq.user.userId);
      expect(result).toEqual(expect.objectContaining({ team }));
    });
  });

  describe('update', () => {
    it('should update a team and return message', async () => {
      const dto = { name: 'Updated' };
      const team = { id: 'team-1', name: 'Updated' };
      service.update.mockResolvedValue(team);

      const result = await controller.update('team-1', dto as any, mockReq, 'en');

      expect(service.update).toHaveBeenCalledWith('tenant-1', 'team-1', dto);
      expect(result).toEqual(expect.objectContaining({ team }));
    });
  });

  describe('delete', () => {
    it('should soft-delete a team and return message', async () => {
      service.delete.mockResolvedValue(undefined);

      const result = await controller.delete('team-1', mockReq, 'en');

      expect(service.delete).toHaveBeenCalledWith('tenant-1', 'team-1');
      expect(result).toEqual(expect.objectContaining({ message: expect.any(String) }));
    });
  });
});
