import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { UsersController } from '../../../../modules/users/users.controller.js';
import { UsersService } from '../../../../modules/users/users.service.js';
import { AccessGroupsService } from '../../../../access/permissions/access-groups/access-groups.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { createMockI18nService } from '../../../mocks.js';

describe('UsersController', () => {
  let controller: UsersController;
  let service: Record<string, jest.Mock>;
  let accessGroupsService: Record<string, jest.Mock>;

  let i18n: { translate: jest.Mock };
  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1' },
  };

  beforeEach(async () => {
    service = {
      listByTenant: jest.fn(),
      getByTenant: jest.fn(),
      createUserInTenant: jest.fn(),
      updateInTenant: jest.fn(),
      updateStatusInTenant: jest.fn(),
      updateAccessGroupInTenant: jest.fn(),
      resendInvite: jest.fn(),
      deleteInTenant: jest.fn(),
    };

    accessGroupsService = {
      listByTenant: jest.fn(),
      assertCallerMayPlaceIn: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        { provide: UsersService, useValue: service },
        { provide: I18nService, useValue: createMockI18nService() },
        { provide: AccessGroupsService, useValue: accessGroupsService },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<UsersController>(UsersController);
    i18n = module.get(I18nService);
  });

  describe('list', () => {
    it('should list users by tenant', async () => {
      const expected = [{ id: 'user-1' }];
      service.listByTenant.mockResolvedValue(expected);

      const result = await controller.list(undefined, mockReq);

      expect(service.listByTenant).toHaveBeenCalledWith('tenant-1', false);
      expect(result).toEqual(expected);
    });

    it('should pass returnMetadata true', async () => {
      service.listByTenant.mockResolvedValue([]);

      await controller.list('true', mockReq);

      expect(service.listByTenant).toHaveBeenCalledWith('tenant-1', true);
    });
  });

  describe('get', () => {
    it('should get user by ID', async () => {
      const expected = { id: 'user-2', name: 'John' };
      service.getByTenant.mockResolvedValue(expected);

      const result = await controller.get('user-2', undefined, mockReq);

      expect(service.getByTenant).toHaveBeenCalledWith('tenant-1', 'user-2', false);
      expect(result).toEqual(expected);
    });
  });

  describe('create', () => {
    it('invites the person and always answers "invited"', async () => {
      const dto = { email: 'test@test.com', teamId: 'team-1', accessGroupId: 'ag-1' };
      const user = { id: 'user-2', email: 'test@test.com' };
      service.createUserInTenant.mockResolvedValue(user);

      const result = await controller.create(dto as any, mockReq, 'en');

      expect(service.createUserInTenant).toHaveBeenCalledWith('tenant-1', dto, 'user-1');
      expect(i18n.translate).toHaveBeenCalledWith('users.invited', { lang: 'en' });
      expect(result).toEqual(expect.objectContaining({ user }));
    });

    it('should throw BadRequestException when teamId is missing', async () => {
      const dto = { email: 'test@test.com', accessGroupId: 'ag-1' };

      await expect(controller.create(dto as any, mockReq, 'en'))
        .rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException when accessGroupId is missing', async () => {
      const dto = { email: 'test@test.com', teamId: 'team-1' };

      await expect(controller.create(dto as any, mockReq, 'en'))
        .rejects.toThrow(BadRequestException);
    });
  });

  describe('update', () => {
    it('should update a user', async () => {
      const dto = { name: 'Updated Name' };
      const user = { id: 'user-2', name: 'Updated Name' };
      service.updateInTenant.mockResolvedValue(user);

      const result = await controller.update('user-2', dto as any, mockReq, 'en');

      expect(service.updateInTenant).toHaveBeenCalledWith('tenant-1', 'user-2', dto, mockReq.user.userId);
      expect(result).toEqual(expect.objectContaining({ user }));
    });
  });

  describe('updateStatus', () => {
    it('should update user status', async () => {
      const dto = { status: 'suspended' };
      const user = { id: 'user-2', status: 'suspended' };
      service.updateStatusInTenant.mockResolvedValue(user);

      // ALY-302 D-01: the caller's rights are forwarded from req.user
      const permissions = ['access_management:update'];

      const result = await controller.updateStatus('user-2', dto as any, { user: { ...mockReq.user, permissions } }, 'en');

      expect(service.updateStatusInTenant).toHaveBeenCalledWith('tenant-1', 'user-2', 'suspended', 'user-1', permissions);
      expect(result).toEqual(expect.objectContaining({ user }));
    });
  });

  describe('updateAccessGroup', () => {
    it('should update user access group', async () => {
      const dto = { accessGroupId: 'ag-2' };
      const user = { id: 'user-2', accessGroupId: 'ag-2' };
      service.updateAccessGroupInTenant.mockResolvedValue(user);

      const result = await controller.updateAccessGroup('user-2', dto as any, mockReq, 'en');

      expect(service.updateAccessGroupInTenant).toHaveBeenCalledWith('tenant-1', 'user-2', 'ag-2', 'user-1');
      expect(result).toEqual(expect.objectContaining({ user }));
    });
  });

  describe('resendInvite', () => {
    it('should resend invite', async () => {
      service.resendInvite.mockResolvedValue(undefined);

      const result = await controller.resendInvite('user-2', mockReq, 'en');

      expect(service.resendInvite).toHaveBeenCalledWith('tenant-1', 'user-2');
      expect(result).toEqual(expect.objectContaining({ message: expect.any(String) }));
    });
  });

  describe('delete', () => {
    it.each(['full', 'partial'])('answers one text for every person (%s removal, ALY-332 AC-07)', async (mode) => {
      const permissions = ['access_management:delete'];
      service.deleteInTenant.mockResolvedValue({ mode });
      i18n.translate.mockImplementation(async (key: string) => `text of ${key}`);

      const result = await controller.delete('user-2', { user: { ...mockReq.user, permissions } }, 'en');

      expect(service.deleteInTenant).toHaveBeenCalledWith('tenant-1', 'user-2', permissions);
      expect(result).toEqual({ message: 'text of users.removed_from_organization' });
    });

    it('has the text of AC-07 in the file', () => {
      const { users } = JSON.parse(readFileSync(join(__dirname, '../../../../i18n/locales/en-US.json'), 'utf8'));
      expect(users.removed_from_organization).toBe('The person was removed from your organization.');
    });
  });

  describe('getAvailableAccessGroups', () => {
    it('should list available access groups', async () => {
      const expected = [{ id: 'ag-1', name: 'Admin' }];
      accessGroupsService.listByTenant.mockResolvedValue(expected);

      const result = await controller.getAvailableAccessGroups(mockReq);

      expect(accessGroupsService.listByTenant).toHaveBeenCalledWith('tenant-1');
      expect(result).toEqual(expected);
    });
  });

  describe('resend-invite throttle (ALY-225 D-08, AC-22)', () => {
    it('is limited to 5 per minute by the own limiter', () => {
      const handler = UsersController.prototype.resendInvite;
      expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(5);
      expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60000);
    });
  });
});
