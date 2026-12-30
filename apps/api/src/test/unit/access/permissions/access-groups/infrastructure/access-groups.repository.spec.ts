import { Test, TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { ConflictException } from '@nestjs/common';
import { PrismaService } from '../../../../../../database/prisma.service.js';
import { AccessGroupsRepository } from '../../../../../../access/permissions/access-groups/infrastructure/access-groups.repository.js';

const mockDb = {
  accessGroup: {
    create: jest.fn(),
    findMany: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    delete: jest.fn(),
  },
  accessGroupPermission: {
    deleteMany: jest.fn(),
    create: jest.fn(),
    createMany: jest.fn(),
    update: jest.fn(),
    findMany: jest.fn(),
  },
  tenantUserAccessGroup: {
    count: jest.fn(),
    deleteMany: jest.fn(),
    create: jest.fn(),
    findMany: jest.fn(),
  },
  tenantUser: {
    findFirst: jest.fn(),
    findMany: jest.fn(),
  },
  $transaction: jest.fn(),
};

describe('AccessGroupsRepository', () => {
  let repository: AccessGroupsRepository;

  beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    // $transaction with callback pattern: execute the callback with mockDb
    mockDb.$transaction.mockImplementation(async (fn) => fn(mockDb));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AccessGroupsRepository,
        { provide: PrismaService, useValue: mockDb },
      ],
    }).compile();

    repository = module.get<AccessGroupsRepository>(AccessGroupsRepository);
  });

  // ─── create() ──────────────────────────────────────────────────────────

  describe('create()', () => {
    it('should create an access group with tenant_id and include permissions', async () => {
      const dto = { name: 'Editors', description: 'Can edit content' };
      const created = {
        id: 'group-1',
        name: 'Editors',
        description: 'Can edit content',
        tenant_id: 'tenant-1',
        group_permissions: [],
        created_at: new Date(),
      };

      mockDb.accessGroup.create.mockResolvedValue(created);

      const result = await repository.create(dto as any, 'tenant-1');

      expect(result).toEqual(created);
      expect(mockDb.accessGroup.create).toHaveBeenCalledWith({
        data: {
          ...dto,
          tenant_id: 'tenant-1',
        },
        include: {
          group_permissions: true,
        },
      });
    });

    it('should create the initial grants in the same nested write (AC-22)', async () => {
      const dto = { name: 'Editors' };
      mockDb.accessGroup.create.mockResolvedValue({ id: 'group-1' });
      const grants = [
        { module: 'memories', action: 'select', is_granted: true },
        { module: 'memories', action: 'update', is_granted: true },
      ];

      await repository.create(dto as any, 'tenant-1', grants as any);

      expect(mockDb.accessGroup.create).toHaveBeenCalledWith({
        data: {
          ...dto,
          tenant_id: 'tenant-1',
          group_permissions: { create: grants },
        },
        include: {
          group_permissions: true,
        },
      });
    });
  });

  // ─── listByTenant() ───────────────────────────────────────────────────

  describe('listByTenant()', () => {
    it('should list all access groups for a tenant with includes', async () => {
      const groups = [
        {
          id: 'group-1',
          name: 'Admins',
          tenant_id: 'tenant-1',
          group_permissions: [{ id: 'perm-1', module: 'projects', action: 'manage' }],
          _count: { tenant_users: 3 },
        },
      ];

      mockDb.accessGroup.findMany.mockResolvedValue(groups);

      const result = await repository.listByTenant('tenant-1');

      expect(result).toEqual(groups);
      expect(mockDb.accessGroup.findMany).toHaveBeenCalledWith({
        where: { tenant_id: 'tenant-1' },
        include: {
          group_permissions: true,
          _count: { select: { tenant_users: true } },
        },
        orderBy: { created_at: 'desc' },
      });
    });
  });

  // ─── getById() ─────────────────────────────────────────────────────────

  describe('getById()', () => {
    it('should find an access group by id and tenant_id', async () => {
      const group = {
        id: 'group-1',
        name: 'Viewers',
        tenant_id: 'tenant-1',
        group_permissions: [],
        tenant_users: [],
      };

      mockDb.accessGroup.findFirst.mockResolvedValue(group);

      const result = await repository.getById('group-1', 'tenant-1');

      expect(result).toEqual(group);
      expect(mockDb.accessGroup.findFirst).toHaveBeenCalledWith({
        where: { id: 'group-1', tenant_id: 'tenant-1' },
        include: {
          group_permissions: true,
          tenant_users: true,
        },
      });
    });

    it('should return null when group is not found', async () => {
      mockDb.accessGroup.findFirst.mockResolvedValue(null);

      const result = await repository.getById('nonexistent', 'tenant-1');

      expect(result).toBeNull();
    });
  });

  // ─── delete() ──────────────────────────────────────────────────────────

  describe('delete()', () => {
    it('should delete group when no users are associated', async () => {
      mockDb.tenantUserAccessGroup.count.mockResolvedValue(0);
      mockDb.accessGroupPermission.deleteMany.mockResolvedValue({ count: 3 });
      mockDb.accessGroup.delete.mockResolvedValue({ id: 'group-1' });

      await repository.delete('group-1', 'tenant-1');

      expect(mockDb.$transaction).toHaveBeenCalled();
      expect(mockDb.tenantUserAccessGroup.count).toHaveBeenCalledWith({
        where: { group_id: 'group-1' },
      });
      expect(mockDb.accessGroupPermission.deleteMany).toHaveBeenCalledWith({
        where: { group_id: 'group-1' },
      });
      expect(mockDb.accessGroup.delete).toHaveBeenCalledWith({
        where: { id: 'group-1', tenant_id: 'tenant-1' },
      });
    });

    it('should throw ConflictException when users are associated with the group', async () => {
      mockDb.tenantUserAccessGroup.count.mockResolvedValue(5);

      await expect(repository.delete('group-1', 'tenant-1')).rejects.toThrow(
        ConflictException,
      );

      // Permissions and group should NOT have been deleted
      expect(mockDb.accessGroupPermission.deleteMany).not.toHaveBeenCalled();
      expect(mockDb.accessGroup.delete).not.toHaveBeenCalled();
    });
  });

  // ─── syncPermissions() ────────────────────────────────────────────────

  describe('syncPermissions()', () => {
    it('should delete existing permissions and create new ones from "module:action" strings', async () => {
      mockDb.accessGroupPermission.deleteMany.mockResolvedValue({ count: 2 });
      mockDb.accessGroupPermission.createMany.mockResolvedValue({ count: 3 });

      const permissions = [
        'projects:select',
        'projects:insert',
        'skills:manage',
      ];

      await repository.syncPermissions('group-1', permissions, 'tenant-1');

      expect(mockDb.$transaction).toHaveBeenCalled();
      expect(mockDb.accessGroupPermission.deleteMany).toHaveBeenCalledWith({
        where: { group_id: 'group-1' },
      });
      expect(mockDb.accessGroupPermission.createMany).toHaveBeenCalledWith({
        data: [
          { group_id: 'group-1', module: 'projects', action: 'select', is_granted: true },
          { group_id: 'group-1', module: 'projects', action: 'insert', is_granted: true },
          { group_id: 'group-1', module: 'skills', action: 'manage', is_granted: true },
        ],
      });
    });

    it('should skip invalid permission strings and log a warning', async () => {
      mockDb.accessGroupPermission.deleteMany.mockResolvedValue({ count: 0 });
      mockDb.accessGroupPermission.createMany.mockResolvedValue({ count: 1 });

      const permissions = ['projects:select', 'invalid_string'];

      await repository.syncPermissions('group-1', permissions, 'tenant-1');

      expect(Logger.prototype.warn).toHaveBeenCalledWith(
        'Invalid permission string found: invalid_string',
      );
      expect(mockDb.accessGroupPermission.createMany).toHaveBeenCalledWith({
        data: [
          { group_id: 'group-1', module: 'projects', action: 'select', is_granted: true },
        ],
      });
    });

    it('should not call createMany when all permission strings are invalid', async () => {
      mockDb.accessGroupPermission.deleteMany.mockResolvedValue({ count: 0 });

      await repository.syncPermissions('group-1', ['bad', 'also_bad'], 'tenant-1');

      expect(mockDb.accessGroupPermission.createMany).not.toHaveBeenCalled();
    });
  });
});
