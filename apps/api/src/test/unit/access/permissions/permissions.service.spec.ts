import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { PermissionsService } from '../../../../access/permissions/permissions.service';
import { PrismaService } from '../../../../database/prisma.service';
import { ClientModule, ModuleAction } from '@prisma/client';
import {
  TEST_USER_ID,
  TEST_TENANT_ID,
  TEST_TENANT_USER_ID,
  TEST_TEAM_ID,
  TEST_ACCESS_GROUP_ID,
  TEST_ACCESS_GROUP_ID_2,
} from '../../../factories';

const createMockPrismaService = () => ({
  tenantUser: {
    findFirst: jest.fn(),
  },
  tenantUserAccessGroup: {
    findMany: jest.fn(),
  },
  accessGroupPermission: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
  },
  team: { findFirst: jest.fn().mockResolvedValue(null) },
});

describe('PermissionsService', () => {
  let service: PermissionsService;
  let prisma: ReturnType<typeof createMockPrismaService>;

  beforeEach(async () => {
    prisma = createMockPrismaService();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PermissionsService,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    service = module.get<PermissionsService>(PermissionsService);
  });

  // ==================== getConsolidatedPermissions() ====================

  const ACTIVE_ROWS_RELATION = {
    tenant_users: { some: { user: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID, status: 'active' } } },
  };

  describe('getConsolidatedPermissions', () => {
    it('returns an empty array when the user holds nothing in the tenant (one statement)', async () => {
      prisma.accessGroupPermission.findMany.mockResolvedValue([]);

      const result = await service.getConsolidatedPermissions(TEST_USER_ID, TEST_TENANT_ID);

      expect(result).toEqual([]);
      expect(prisma.accessGroupPermission.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.tenantUser.findFirst).not.toHaveBeenCalled();
      expect(prisma.tenantUserAccessGroup.findMany).not.toHaveBeenCalled();
    });

    it('returns the permissions of the active TenantUser rows in one statement, granted only, ordered', async () => {
      const permissions = [
        { module: ClientModule.projects, action: ModuleAction.select },
        { module: ClientModule.projects, action: ModuleAction.insert },
        { module: ClientModule.skills, action: ModuleAction.select },
      ];
      prisma.accessGroupPermission.findMany.mockResolvedValue(permissions);

      const result = await service.getConsolidatedPermissions(TEST_USER_ID, TEST_TENANT_ID);

      expect(result).toEqual(permissions);
      expect(prisma.accessGroupPermission.findMany).toHaveBeenCalledWith({
        where: { is_granted: true, group: ACTIVE_ROWS_RELATION },
        select: { module: true, action: true },
        orderBy: [{ module: 'asc' }, { action: 'asc' }],
      });
    });

    it('deduplicates permissions across groups', async () => {
      prisma.accessGroupPermission.findMany.mockResolvedValue([
        { module: ClientModule.projects, action: ModuleAction.select },
        { module: ClientModule.projects, action: ModuleAction.select },
        { module: ClientModule.skills, action: ModuleAction.select },
      ]);

      const result = await service.getConsolidatedPermissions(TEST_USER_ID, TEST_TENANT_ID);

      expect(result).toHaveLength(2);
    });
  });

  // ==================== hasPermission() ====================

  describe('hasPermission', () => {
    it('returns false when nothing matches (not a member, inactive row, group without the grant)', async () => {
      prisma.accessGroupPermission.findFirst.mockResolvedValue(null);

      const result = await service.hasPermission(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, ModuleAction.select);

      expect(result).toBe(false);
    });

    it('returns true when a granted permission matches', async () => {
      prisma.accessGroupPermission.findFirst.mockResolvedValue({ id: 'perm-1' });

      const result = await service.hasPermission(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, ModuleAction.select);

      expect(result).toBe(true);
    });

    it('is ONE statement over every active TenantUser row of the tenant, granted only (AC-12)', async () => {
      prisma.accessGroupPermission.findFirst.mockResolvedValue(null);

      await service.hasPermission(TEST_USER_ID, TEST_TENANT_ID, ClientModule.skills, ModuleAction.update);

      expect(prisma.tenantUser.findFirst).not.toHaveBeenCalled();
      expect(prisma.accessGroupPermission.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.accessGroupPermission.findFirst).toHaveBeenCalledWith({
        where: {
          module: ClientModule.skills,
          action: ModuleAction.update,
          is_granted: true,
          group: ACTIVE_ROWS_RELATION,
        },
        select: { id: true },
      });
    });
  });

  // ==================== hasPermissions() ====================

  describe('hasPermissions', () => {
    it('returns true for existing permissions and false for missing', async () => {
      prisma.accessGroupPermission.findMany.mockResolvedValue([
        { module: ClientModule.projects, action: ModuleAction.select },
        { module: ClientModule.projects, action: ModuleAction.insert },
      ]);

      const result = await service.hasPermissions(TEST_USER_ID, TEST_TENANT_ID, [
        { module: ClientModule.projects, action: ModuleAction.select },
        { module: ClientModule.projects, action: ModuleAction.delete },
        { module: ClientModule.projects, action: ModuleAction.insert },
      ]);

      expect(result.get('projects:select')).toBe(true);
      expect(result.get('projects:delete')).toBe(false);
      expect(result.get('projects:insert')).toBe(true);
    });

    it('returns all false when the user has no permissions', async () => {
      prisma.accessGroupPermission.findMany.mockResolvedValue([]);

      const result = await service.hasPermissions(TEST_USER_ID, TEST_TENANT_ID, [
        { module: ClientModule.projects, action: ModuleAction.select },
        { module: ClientModule.skills, action: ModuleAction.select },
      ]);

      expect(result.get('projects:select')).toBe(false);
      expect(result.get('skills:select')).toBe(false);
    });

    it('runs one statement for a batch check', async () => {
      prisma.accessGroupPermission.findMany.mockResolvedValue([]);

      await service.hasPermissions(TEST_USER_ID, TEST_TENANT_ID, [
        { module: ClientModule.projects, action: ModuleAction.select },
        { module: ClientModule.projects, action: ModuleAction.manage },
      ]);

      expect(prisma.accessGroupPermission.findMany).toHaveBeenCalledTimes(1);
    });
  });

  // ==================== grantedActions() ====================

  describe('grantedActions', () => {
    it('answers several actions of a module with ONE query scoped to the active tenant user', async () => {
      prisma.accessGroupPermission.findMany.mockResolvedValue([{ action: ModuleAction.select }]);

      const result = await service.grantedActions(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, [
        ModuleAction.select,
        ModuleAction.manage,
      ]);

      expect([...result]).toEqual([ModuleAction.select]);
      expect(prisma.accessGroupPermission.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.tenantUser.findFirst).not.toHaveBeenCalled();
      expect(prisma.accessGroupPermission.findMany).toHaveBeenCalledWith({
        where: {
          module: ClientModule.projects,
          action: { in: [ModuleAction.select, ModuleAction.manage] },
          is_granted: true,
          group: {
            tenant_users: { some: { user: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID, status: 'active' } } },
          },
        },
        select: { action: true },
        distinct: ['action'],
      });
    });

    it('holds nothing when no permission row matches', async () => {
      prisma.accessGroupPermission.findMany.mockResolvedValue([]);
      const result = await service.grantedActions(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, [ModuleAction.select]);
      expect(result.size).toBe(0);
    });
  });

  // ==================== getPermissionsAsStrings() ====================

  describe('getPermissionsAsStrings', () => {
    it('should return permissions in "module:action" string format', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue({ id: TEST_TENANT_USER_ID });
      prisma.tenantUserAccessGroup.findMany.mockResolvedValue([
        { group_id: TEST_ACCESS_GROUP_ID },
      ]);
      prisma.accessGroupPermission.findMany.mockResolvedValue([
        { module: ClientModule.projects, action: ModuleAction.select },
        { module: ClientModule.skills, action: ModuleAction.insert },
      ]);

      const result = await service.getPermissionsAsStrings(TEST_USER_ID, TEST_TENANT_ID);

      expect(result).toEqual(['projects:select', 'skills:insert']);
    });

    it('should return empty array when no permissions', async () => {
      prisma.accessGroupPermission.findMany.mockResolvedValue([]);

      const result = await service.getPermissionsAsStrings(TEST_USER_ID, TEST_TENANT_ID);

      expect(result).toEqual([]);
    });
  });

  // ==================== canAccessTeamResource() ====================

  describe('canAccessTeamResource', () => {
    const OTHER_TEAM_ID = 'other-team-id';

    it('should allow SELECT action for any team (Rule 1)', async () => {
      // No need to mock hasPermission -- SELECT should return true immediately
      const result = await service.canAccessTeamResource(
        TEST_USER_ID,
        TEST_TENANT_ID,
        ClientModule.projects,
        ModuleAction.select,
        OTHER_TEAM_ID,
        TEST_TEAM_ID,
      );

      expect(result).toBe(true);
      // hasPermission should NOT be called for SELECT
      expect(prisma.tenantUser.findFirst).not.toHaveBeenCalled();
    });

    it('does NOT treat memories as a shared module: SELECT on another team falls through to the MANAGE check (BR-01)', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue({ id: TEST_TENANT_USER_ID });
      prisma.accessGroupPermission.findFirst.mockResolvedValue(null);

      const result = await service.canAccessTeamResource(
        TEST_USER_ID,
        TEST_TENANT_ID,
        ClientModule.memories,
        ModuleAction.select,
        OTHER_TEAM_ID,
        TEST_TEAM_ID,
      );

      expect(result).toBe(false);
      expect(prisma.accessGroupPermission.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ module: ClientModule.memories, action: ModuleAction.manage }),
        }),
      );
    });

    it('should allow access when resource has no team (null) (Rule 2)', async () => {
      const result = await service.canAccessTeamResource(
        TEST_USER_ID,
        TEST_TENANT_ID,
        ClientModule.projects,
        ModuleAction.insert,
        null,
        TEST_TEAM_ID,
      );

      expect(result).toBe(true);
    });

    it('should allow access when resource team is undefined (Rule 2)', async () => {
      const result = await service.canAccessTeamResource(
        TEST_USER_ID,
        TEST_TENANT_ID,
        ClientModule.projects,
        ModuleAction.update,
        undefined,
        TEST_TEAM_ID,
      );

      expect(result).toBe(true);
    });

    it('should allow access when user team matches resource team (Rule 3)', async () => {
      const result = await service.canAccessTeamResource(
        TEST_USER_ID,
        TEST_TENANT_ID,
        ClientModule.projects,
        ModuleAction.update,
        TEST_TEAM_ID,
        TEST_TEAM_ID,
      );

      expect(result).toBe(true);
    });

    it('should allow cross-team access when user has MANAGE permission (Rule 4)', async () => {
      // Mock hasPermission for MANAGE check
      prisma.tenantUser.findFirst.mockResolvedValue({ id: TEST_TENANT_USER_ID });
      prisma.accessGroupPermission.findFirst.mockResolvedValue({
        id: 'manage-perm',
        module: ClientModule.projects,
        action: ModuleAction.manage,
        is_granted: true,
      });

      const result = await service.canAccessTeamResource(
        TEST_USER_ID,
        TEST_TENANT_ID,
        ClientModule.projects,
        ModuleAction.delete,
        OTHER_TEAM_ID,
        TEST_TEAM_ID,
      );

      expect(result).toBe(true);
    });

    it('ALY-361: MANAGE does not count for a deleted team', async () => {
      prisma.accessGroupPermission.findFirst.mockResolvedValue({ id: 'manage-perm' });
      prisma.team.findFirst.mockResolvedValue({ id: OTHER_TEAM_ID });

      await expect(
        service.assertTeamAccess(TEST_USER_ID, TEST_TENANT_ID, ClientModule.api_catalog, ModuleAction.update, OTHER_TEAM_ID, TEST_TEAM_ID),
      ).rejects.toMatchObject({
        status: 403,
        response: {
          code: 'FORBIDDEN_TEAM',
          message: 'This resource belongs to a deleted team and can no longer be changed.',
          details: { module: 'api_catalog', action: 'update', team_id: OTHER_TEAM_ID }, // no `required`: no right opens it
        },
      });
      expect(prisma.team.findFirst).toHaveBeenCalledTimes(1);
    });

    it('should deny access when teams differ and no MANAGE permission', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue({ id: TEST_TENANT_USER_ID });
      prisma.accessGroupPermission.findFirst.mockResolvedValue(null); // no MANAGE

      const result = await service.canAccessTeamResource(
        TEST_USER_ID,
        TEST_TENANT_ID,
        ClientModule.projects,
        ModuleAction.update,
        OTHER_TEAM_ID,
        TEST_TEAM_ID,
      );

      expect(result).toBe(false);
    });

    it('should deny access when userTeamId is null but resource has a team', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue({ id: TEST_TENANT_USER_ID });
      prisma.accessGroupPermission.findFirst.mockResolvedValue(null);

      const result = await service.canAccessTeamResource(
        TEST_USER_ID,
        TEST_TENANT_ID,
        ClientModule.projects,
        ModuleAction.insert,
        OTHER_TEAM_ID,
        null,
      );

      expect(result).toBe(false);
    });

    it('allows cross-team SELECT on projects', async () => {
      const result = await service.canAccessTeamResource(
        TEST_USER_ID,
        TEST_TENANT_ID,
        ClientModule.projects,
        ModuleAction.select,
        OTHER_TEAM_ID,
        TEST_TEAM_ID,
      );

      expect(result).toBe(true);
      expect(prisma.tenantUser.findFirst).not.toHaveBeenCalled();
    });

    it('requires MANAGE for cross-team UPDATE on projects', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue({ id: TEST_TENANT_USER_ID });
      prisma.accessGroupPermission.findFirst.mockResolvedValue(null);

      await expect(
        service.canAccessTeamResource(
          TEST_USER_ID,
          TEST_TENANT_ID,
          ClientModule.projects,
          ModuleAction.update,
          OTHER_TEAM_ID,
          TEST_TEAM_ID,
        ),
      ).resolves.toBe(false);
      expect(prisma.accessGroupPermission.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ module: ClientModule.projects, action: ModuleAction.manage }),
        }),
      );

      prisma.accessGroupPermission.findFirst.mockResolvedValue({ id: 'manage-perm' });
      await expect(
        service.canAccessTeamResource(
          TEST_USER_ID,
          TEST_TENANT_ID,
          ClientModule.projects,
          ModuleAction.update,
          OTHER_TEAM_ID,
          TEST_TEAM_ID,
        ),
      ).resolves.toBe(true);
    });
  });

  // ==================== assertTeamAccess() ====================

  describe('assertTeamAccess', () => {
    it('should not throw when access is allowed', async () => {
      // SELECT always allowed
      await expect(
        service.assertTeamAccess(
          TEST_USER_ID,
          TEST_TENANT_ID,
          ClientModule.projects,
          ModuleAction.select,
          'any-team',
          TEST_TEAM_ID,
        ),
      ).resolves.toBeUndefined();
    });

    it('should throw ForbiddenException when access is denied', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue({ id: TEST_TENANT_USER_ID });
      prisma.accessGroupPermission.findFirst.mockResolvedValue(null);

      await expect(
        service.assertTeamAccess(
          TEST_USER_ID,
          TEST_TENANT_ID,
          ClientModule.projects,
          ModuleAction.update,
          'other-team',
          TEST_TEAM_ID,
        ),
      ).rejects.toThrow(ForbiddenException);

      try {
        await service.assertTeamAccess(
          TEST_USER_ID,
          TEST_TENANT_ID,
          ClientModule.projects,
          ModuleAction.update,
          'other-team',
          TEST_TEAM_ID,
        );
      } catch (err: any) {
        expect(err.message).toContain('permission');
        expect(err.message).toContain('different team');
      }

      await expect(
        service.assertTeamAccess(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, ModuleAction.update, 'other-team', TEST_TEAM_ID),
      ).rejects.toMatchObject({
        status: 403,
        response: {
          code: 'FORBIDDEN_TEAM',
          details: { module: 'projects', action: 'update', team_id: 'other-team', active_team_id: TEST_TEAM_ID, required: 'projects:manage' },
        },
      });
    });
  });

  // ==================== canCreateInTeam() ====================

  describe('canCreateInTeam', () => {
    it('should delegate to canAccessTeamResource with ModuleAction.insert', async () => {
      // Same team -> allow
      const result = await service.canCreateInTeam(
        TEST_USER_ID,
        TEST_TENANT_ID,
        ClientModule.projects,
        TEST_TEAM_ID,
        TEST_TEAM_ID,
      );

      expect(result).toBe(true);
    });

    it('should allow creation in own team', async () => {
      const result = await service.canCreateInTeam(
        TEST_USER_ID,
        TEST_TENANT_ID,
        ClientModule.documentation_items,
        TEST_TEAM_ID,
        TEST_TEAM_ID,
      );

      expect(result).toBe(true);
    });

    it('should deny creation in different team without MANAGE', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue({ id: TEST_TENANT_USER_ID });
      prisma.accessGroupPermission.findFirst.mockResolvedValue(null);

      const result = await service.canCreateInTeam(
        TEST_USER_ID,
        TEST_TENANT_ID,
        ClientModule.projects,
        'other-team',
        TEST_TEAM_ID,
      );

      expect(result).toBe(false);
    });
  });

  // ==================== assertCanCreateInTeam() ====================

  describe('assertCanCreateInTeam', () => {
    it('should not throw when creation is allowed', async () => {
      await expect(
        service.assertCanCreateInTeam(
          TEST_USER_ID,
          TEST_TENANT_ID,
          ClientModule.projects,
          TEST_TEAM_ID,
          TEST_TEAM_ID,
        ),
      ).resolves.toBeUndefined();
    });

    it('should throw ForbiddenException when creation is denied', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue({ id: TEST_TENANT_USER_ID });
      prisma.accessGroupPermission.findFirst.mockResolvedValue(null);

      await expect(
        service.assertCanCreateInTeam(
          TEST_USER_ID,
          TEST_TENANT_ID,
          ClientModule.projects,
          'other-team',
          TEST_TEAM_ID,
        ),
      ).rejects.toThrow(ForbiddenException);

      try {
        await service.assertCanCreateInTeam(
          TEST_USER_ID,
          TEST_TENANT_ID,
          ClientModule.projects,
          'other-team',
          TEST_TEAM_ID,
        );
      } catch (err: any) {
        expect(err.message).toContain('create resources');
      }

      await expect(
        service.assertCanCreateInTeam(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, 'other-team', TEST_TEAM_ID),
      ).rejects.toMatchObject({
        status: 403,
        response: { code: 'FORBIDDEN_TEAM', details: { module: 'projects', action: 'insert', required: 'projects:manage' } },
      });
    });
  });

  // ==================== assertTeamMembershipAccess() (ALY-15 D-03) ====================

  describe('assertTeamMembershipAccess', () => {
    const notMember = () => new Error('not-member-404');
    let hasPermission: jest.SpyInstance;
    let warn: jest.SpyInstance;

    const grant = (...granted: ModuleAction[]) =>
      hasPermission.mockImplementation(async (_u: string, _t: string, _m: ClientModule, action: ModuleAction) =>
        granted.includes(action),
      );

    beforeEach(() => {
      hasPermission = jest.spyOn(service, 'hasPermission');
      warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    });

    it('allows a member of the resource team with the action, ignoring the active team', async () => {
      grant(ModuleAction.update);
      await expect(
        service.assertTeamMembershipAccess(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, ModuleAction.update, 'team-a', ['team-b', 'team-a'], notMember),
      ).resolves.toBeUndefined();
      expect(hasPermission).toHaveBeenCalledWith(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, ModuleAction.update);
      expect(hasPermission).not.toHaveBeenCalledWith(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, ModuleAction.manage);
    });

    it('throws the onNotMember error for a non-member without manage and logs not_member', async () => {
      grant(ModuleAction.update);
      await expect(
        service.assertTeamMembershipAccess(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, ModuleAction.update, 'team-c', ['team-a'], notMember),
      ).rejects.toThrow('not-member-404');
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'authz.denied', reason: 'not_member', module: 'projects', action: 'update', resource_team_id: 'team-c' }),
      );
    });

    it('checks membership before the action (non-member without the action still gets onNotMember)', async () => {
      grant();
      await expect(
        service.assertTeamMembershipAccess(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, ModuleAction.update, 'team-c', [], notMember),
      ).rejects.toThrow('not-member-404');
    });

    it('allows a non-member with manage and the action', async () => {
      grant(ModuleAction.manage, ModuleAction.update);
      await expect(
        service.assertTeamMembershipAccess(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, ModuleAction.update, 'team-c', ['team-a'], notMember),
      ).resolves.toBeUndefined();
    });

    it('rejects a member without the action with 403 MISSING_PERMISSION and logs no_permission', async () => {
      grant(ModuleAction.insert);
      await expect(
        service.assertTeamMembershipAccess(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, ModuleAction.update, 'team-a', ['team-a'], notMember),
      ).rejects.toMatchObject({
        status: 403,
        response: {
          code: 'MISSING_PERMISSION',
          message: 'Insufficient permissions: requires projects:update',
          details: { required: ['projects:update'], mode: 'any' },
        },
      });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'authz.denied', reason: 'no_permission', module: 'projects', action: 'update', resource_team_id: 'team-a' }),
      );
    });

    it('treats a missing resource team as not-member (no free pass)', async () => {
      grant(ModuleAction.update);
      await expect(
        service.assertTeamMembershipAccess(TEST_USER_ID, TEST_TENANT_ID, ClientModule.projects, ModuleAction.update, null, ['team-a'], notMember),
      ).rejects.toThrow('not-member-404');
    });
  });
});
