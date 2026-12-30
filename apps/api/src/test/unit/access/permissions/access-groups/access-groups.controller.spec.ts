import { Test, TestingModule } from '@nestjs/testing';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AccessGroupsController } from '../../../../../access/permissions/access-groups/access-groups.controller.js';
import { AccessGroupsService } from '../../../../../access/permissions/access-groups/access-groups.service.js';
import { AccessGroupsRepository } from '../../../../../access/permissions/access-groups/infrastructure/access-groups.repository.js';
import { I18nService } from 'nestjs-i18n';
import { createMockI18nService } from '../../../../mocks.js';
import { AuthGuard } from '../../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../../access/permissions/guards/permissions.guard.js';

describe('AccessGroupsController', () => {
  let controller: AccessGroupsController;
  let service: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1', teamId: 'team-1', permissions: ['access_management:manage'] },
  };
  const lang = 'en';

  beforeEach(async () => {
    service = {
      create: jest.fn(),
      listByTenant: jest.fn(),
      getById: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      getPermissions: jest.fn(),
      addPermission: jest.fn(),
      updatePermission: jest.fn(),
      getUsersInGroup: jest.fn(),
      addUserToGroup: jest.fn(),
      changeUserGroup: jest.fn(),
      getAvailableModules: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AccessGroupsController],
      providers: [
        { provide: AccessGroupsService, useValue: service },
        { provide: I18nService, useValue: createMockI18nService() },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<AccessGroupsController>(AccessGroupsController);
  });

  describe('create', () => {
    it('should extract tenantId and call service.create', async () => {
      const dto = { name: 'Admin Group', description: 'Full access' };
      const expected = { id: 'group-1', name: 'Admin Group' };
      service.create.mockResolvedValue(expected);

      const result = await controller.create(dto as any, mockReq, lang);

      expect(service.create).toHaveBeenCalledWith(dto, 'tenant-1', lang);
      expect(result).toEqual(expected);
    });
  });

  describe('list', () => {
    it('should extract tenantId and call service.listByTenant', async () => {
      const expected = [{ id: 'group-1', name: 'Admin' }];
      service.listByTenant.mockResolvedValue(expected);

      const result = await controller.list(mockReq);

      expect(service.listByTenant).toHaveBeenCalledWith('tenant-1');
      expect(result).toEqual(expected);
    });
  });

  describe('get', () => {
    it('should call service.getById with id, tenantId and lang', async () => {
      const expected = { id: 'group-1', name: 'Admin', permissions: [] };
      service.getById.mockResolvedValue(expected);

      const result = await controller.get('group-1', mockReq, lang);

      expect(service.getById).toHaveBeenCalledWith('group-1', 'tenant-1', lang);
      expect(result).toEqual(expected);
    });
  });

  describe('update', () => {
    it('should call service.update with id, dto, tenantId and lang', async () => {
      const dto = { name: 'Updated Group' };
      const expected = { id: 'group-1', name: 'Updated Group' };
      service.update.mockResolvedValue(expected);

      const result = await controller.update('group-1', dto as any, mockReq, lang);

      expect(service.update).toHaveBeenCalledWith('group-1', dto, 'tenant-1', lang, mockReq.user.permissions);
      expect(result).toEqual(expected);
    });
  });

  describe('delete', () => {
    it('should call service.delete with id, tenantId and lang', async () => {
      const expected = { message: 'Deleted' };
      service.delete.mockResolvedValue(expected);

      const result = await controller.delete('group-1', mockReq, lang);

      expect(service.delete).toHaveBeenCalledWith('group-1', 'tenant-1', lang);
      expect(result).toEqual(expected);
    });
  });

  describe('getPermissions', () => {
    it('should call service.getPermissions with id and tenantId', async () => {
      const expected = [{ module: 'projects', action: 'select' }];
      service.getPermissions.mockResolvedValue(expected);

      const result = await controller.getPermissions('group-1', mockReq);

      expect(service.getPermissions).toHaveBeenCalledWith('group-1', 'tenant-1');
      expect(result).toEqual(expected);
    });
  });

  describe('addPermission', () => {
    it('should call service.addPermission with id, dto, tenantId and lang', async () => {
      const dto = { module: 'projects', actions: ['select', 'insert'] };
      const expected = { id: 'perm-1' };
      service.addPermission.mockResolvedValue(expected);

      const result = await controller.addPermission('group-1', dto as any, mockReq, lang);

      expect(service.addPermission).toHaveBeenCalledWith('group-1', dto, 'tenant-1', lang, mockReq.user.permissions);
      expect(result).toEqual(expected);
    });
  });

  describe('updatePermission', () => {
    it('should call service.updatePermission with id, permissionId, dto, tenantId and lang', async () => {
      const dto = { is_active: false };
      const expected = { id: 'perm-1', is_active: false };
      service.updatePermission.mockResolvedValue(expected);

      const result = await controller.updatePermission('group-1', 'perm-1', dto as any, mockReq, lang);

      expect(service.updatePermission).toHaveBeenCalledWith('group-1', 'perm-1', dto, 'tenant-1', lang, mockReq.user.permissions);
      expect(result).toEqual(expected);
    });
  });

  describe('getUsersInGroup', () => {
    it('should call service.getUsersInGroup with id and tenantId', async () => {
      const expected = [{ userId: 'user-1', name: 'Test User' }];
      service.getUsersInGroup.mockResolvedValue(expected);

      const result = await controller.getUsersInGroup('group-1', mockReq);

      expect(service.getUsersInGroup).toHaveBeenCalledWith('group-1', 'tenant-1');
      expect(result).toEqual(expected);
    });
  });

  describe('addUserToGroup', () => {
    it('should call service.addUserToGroup with id, dto, tenantId and lang', async () => {
      const dto = { userId: 'user-2' };
      const expected = { message: 'User added' };
      service.addUserToGroup.mockResolvedValue(expected);

      const result = await controller.addUserToGroup('group-1', dto as any, mockReq, lang);

      expect(service.addUserToGroup).toHaveBeenCalledWith('group-1', dto, 'tenant-1', lang, 'user-1', mockReq.user.permissions);
      expect(result).toEqual(expected);
    });
  });

  describe('changeUserGroup', () => {
    it('should call service.changeUserGroup with all params', async () => {
      const dto = { targetGroupId: 'group-2' };
      const expected = { message: 'User moved' };
      service.changeUserGroup.mockResolvedValue(expected);

      const result = await controller.changeUserGroup('group-1', 'user-2', dto as any, mockReq, lang);

      expect(service.changeUserGroup).toHaveBeenCalledWith('group-1', 'user-2', dto, 'tenant-1', lang, 'user-1', mockReq.user.permissions);
      expect(result).toEqual(expected);
    });
  });

  describe('getAvailableModules', () => {
    it('should call service.getAvailableModules with lang', async () => {
      const expected = [{ module: 'projects', label: 'Projects' }];
      service.getAvailableModules.mockResolvedValue(expected);

      const result = await controller.getAvailableModules(lang);

      expect(service.getAvailableModules).toHaveBeenCalledWith(lang);
      expect(result).toEqual(expected);
    });
  });
});

describe('AccessGroupsController own access group (ALY-299 AC-02, AC-03, BR-01)', () => {
  let controller: AccessGroupsController;
  let repository: { getById: jest.Mock; addUserToGroup: jest.Mock; changeUserGroup: jest.Mock };
  const req = { user: { userId: 'user-1', tenantId: 'tenant-1' } };
  const forbidden = { status: 403, message: 'users.cannot_change_own_access_group' };

  beforeEach(async () => {
    repository = {
      getById: jest.fn().mockResolvedValue({ group_permissions: [] }),
      addUserToGroup: jest.fn(),
      changeUserGroup: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AccessGroupsController],
      providers: [
        AccessGroupsService,
        { provide: AccessGroupsRepository, useValue: repository },
        { provide: I18nService, useValue: createMockI18nService() },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<AccessGroupsController>(AccessGroupsController);
  });

  it('POST :id/users with the own id answers 403 and writes nothing', async () => {
    const call = controller.addUserToGroup('group-1', { userId: 'user-1' } as any, req, 'en');

    await expect(call).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call).rejects.toMatchObject(forbidden);
    expect(repository.addUserToGroup).not.toHaveBeenCalled();
  });

  it('PATCH :id/users/:userId with the own id answers 403 and writes nothing', async () => {
    const call = controller.changeUserGroup('group-1', 'user-1', { newGroupId: 'group-2' } as any, req, 'en');

    await expect(call).rejects.toBeInstanceOf(ForbiddenException);
    await expect(call).rejects.toMatchObject(forbidden);
    expect(repository.changeUserGroup).not.toHaveBeenCalled();
  });

  it('POST :id/users for another person still writes', async () => {
    await controller.addUserToGroup('group-1', { userId: 'user-2' } as any, req, 'en');

    expect(repository.addUserToGroup).toHaveBeenCalledWith('group-1', 'user-2', 'tenant-1', true); // the caller does not manage access
  });

  it('PATCH :id/users/:userId for another person still writes', async () => {
    await controller.changeUserGroup('group-1', 'user-2', { newGroupId: 'group-2' } as any, req, 'en');

    expect(repository.changeUserGroup).toHaveBeenCalledWith('group-1', 'user-2', 'group-2', 'tenant-1', true);
  });
});

describe('AccessGroupsController group permissions (ALY-300 AC-01, AC-03, AC-04, AC-06, BR-01..BR-03, D-03)', () => {
  let controller: AccessGroupsController;
  let repository: Record<string, jest.Mock>;
  const manage = 'access_management:manage';
  const reqWith = (permissions?: string[]) => ({ user: { userId: 'user-1', tenantId: 'tenant-1', permissions } });
  const row = (id: string, module: string, action: string, is_granted = true) => ({ id, module, action, is_granted });
  const group = (...rows: ReturnType<typeof row>[]) => ({ id: 'group-1', group_permissions: rows });
  const cannotGrant = (...missing: string[]) => ({
    status: 403,
    response: { code: 'access_groups.cannot_grant_missing_permission', details: { missing } },
  });
  const missingManage = {
    status: 403,
    response: { code: 'MISSING_PERMISSION', details: { required: [manage], mode: 'any' } },
  };
  const writes = ['update', 'clearDefaultFlags', 'syncPermissions', 'addPermission', 'updatePermission'];
  const expectNoWrites = () => writes.forEach((name) => expect(repository[name]).not.toHaveBeenCalled());

  beforeEach(async () => {
    repository = Object.fromEntries([...writes, 'getById'].map((name) => [name, jest.fn()]));
    repository.getById.mockResolvedValue(group());
    repository.keepingPermissionHolders = jest.fn((_tenantId, write) => write());
    repository.transaction = jest.fn((write) => write());

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AccessGroupsController],
      providers: [
        AccessGroupsService,
        { provide: AccessGroupsRepository, useValue: repository },
        { provide: I18nService, useValue: createMockI18nService() },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<AccessGroupsController>(AccessGroupsController);
  });

  const patch = (dto: object, permissions?: string[]) =>
    controller.update('group-1', dto as any, reqWith(permissions), 'en');

  describe('PATCH :id', () => {
    const body = { name: 'New', is_default: true, permissions: ['projects:select'] };

    it('answers MISSING_PERMISSION without manage, before any write', async () => {
      await expect(patch(body, ['access_management:insert', 'projects:select'])).rejects.toMatchObject(missingManage);
      expectNoWrites();
    });

    it('treats a caller without a permission list as holding nothing', async () => {
      await expect(patch({ permissions: [] })).rejects.toMatchObject(missingManage);
      expectNoWrites();
    });

    it('keeps name, description and default flag editable without manage', async () => {
      await patch({ name: 'New', description: 'd', is_default: true }, ['access_management:insert']);

      expect(repository.update).toHaveBeenCalled();
      expect(repository.syncPermissions).not.toHaveBeenCalled();
    });

    it('refuses a permission the caller lacks, names it and writes nothing', async () => {
      const call = patch({ ...body, permissions: ['projects:select', 'audit:select'] }, [manage, 'projects:select']);

      await expect(call).rejects.toMatchObject(cannotGrant('audit:select'));
      expectNoWrites();
    });

    it('counts a row that is not granted as a right given', async () => {
      repository.getById.mockResolvedValue(group(row('p1', 'audit', 'select', false)));

      await expect(patch({ permissions: ['audit:select'] }, [manage])).rejects.toMatchObject(cannotGrant('audit:select'));
      expectNoWrites();
    });

    it('accepts keeping and removing permissions the caller does not hold', async () => {
      repository.getById.mockResolvedValue(group(row('p1', 'audit', 'select'), row('p2', 'audit', 'delete')));

      await patch({ permissions: ['audit:select'] }, [manage]);

      expect(repository.syncPermissions).toHaveBeenCalledWith('group-1', ['audit:select'], 'tenant-1');
    });

    it('accepts the whole list from a caller who holds every permission', async () => {
      await patch(body, [manage, 'projects:select']);

      expect(repository.syncPermissions).toHaveBeenCalledWith('group-1', ['projects:select'], 'tenant-1');
    });
  });

  describe('POST :id/permissions', () => {
    const add = (dto: object, permissions: string[] = [manage]) =>
      controller.addPermission('group-1', dto as any, reqWith(permissions), 'en');

    it('refuses a permission the caller lacks and writes nothing', async () => {
      await expect(add({ module: 'audit', action: 'select' })).rejects.toMatchObject(cannotGrant('audit:select'));
      expectNoWrites();
    });

    it('accepts a row that is not granted', async () => {
      await add({ module: 'audit', action: 'select', isGranted: false });

      expect(repository.addPermission).toHaveBeenCalled();
    });

    it('accepts a permission the caller holds', async () => {
      await add({ module: 'audit', action: 'select' }, [manage, 'audit:select']);

      expect(repository.addPermission).toHaveBeenCalled();
    });
  });

  describe('PATCH :id/permissions/:permissionId', () => {
    const change = (isGranted: boolean, permissions: string[] = [manage]) =>
      controller.updatePermission('group-1', 'p1', { isGranted }, reqWith(permissions), 'en');

    it('refuses turning on a right the caller lacks and writes nothing', async () => {
      repository.getById.mockResolvedValue(group(row('p1', 'audit', 'select', false)));

      await expect(change(true)).rejects.toMatchObject(cannotGrant('audit:select'));
      expectNoWrites();
    });

    it('accepts turning a right off', async () => {
      repository.getById.mockResolvedValue(group(row('p1', 'audit', 'select')));

      await change(false);

      expect(repository.updatePermission).toHaveBeenCalled();
    });

    it('accepts turning on a right the caller holds', async () => {
      repository.getById.mockResolvedValue(group(row('p1', 'audit', 'select', false)));

      await change(true, [manage, 'audit:select']);

      expect(repository.updatePermission).toHaveBeenCalled();
    });
  });

  describe.each(['addPermission', 'updatePermission'] as const)('route guard of %s', (handler) => {
    const run = (granted: string[]) => {
      const prisma = {
        accessGroupPermission: {
          findMany: jest.fn().mockResolvedValue(granted.map((key) => ({ module: key.split(':')[0], action: key.split(':')[1] }))),
        },
      };
      const request = { user: { userId: 'user-1', tenantId: 'tenant-1' } };
      const context = {
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () => AccessGroupsController.prototype[handler],
        getClass: () => AccessGroupsController,
      } as unknown as ExecutionContext;
      return new PermissionsGuard(new Reflector(), prisma as any).canActivate(context);
    };

    it('refuses a caller with insert only', async () => {
      const call = run(['access_management:insert']);

      await expect(call).rejects.toBeInstanceOf(ForbiddenException);
      await expect(call).rejects.toMatchObject(missingManage);
    });

    it('lets a caller with manage through', async () => {
      await expect(run([manage])).resolves.toBe(true);
    });
  });
});
