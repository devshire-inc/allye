import { ExecutionContext, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { PermissionsGuard } from '../../../../../access/permissions/guards/permissions.guard.js';
import { PrismaService } from '../../../../../database/prisma.service.js';

describe('PermissionsGuard', () => {
  let guard: PermissionsGuard;
  let reflector: { get: jest.Mock };
  let prisma: { accessGroupPermission: { findMany: jest.Mock } };

  beforeEach(async () => {
    reflector = { get: jest.fn() };
    prisma = { accessGroupPermission: { findMany: jest.fn().mockResolvedValue([]) } };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PermissionsGuard,
        { provide: Reflector, useValue: reflector },
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    guard = module.get<PermissionsGuard>(PermissionsGuard);
  });

  function createMockContext(user: any, requestId?: string): ExecutionContext {
    const handler = jest.fn();
    return {
      switchToHttp: () => ({
        getRequest: () => ({ user: { tenantId: 'tenant-1', ...user }, ...(requestId !== undefined && { requestId }) }),
      }),
      getHandler: () => handler,
      getClass: () => class TestController {},
    } as unknown as ExecutionContext;
  }

  function setupPermissions(orPerms: any, andPerms: any) {
    reflector.get.mockImplementation((key: string) => {
      if (key === 'permissions') return orPerms;
      if (key === 'allPermissions') return andPerms;
      return undefined;
    });
  }

  function setupUserWithPermissions(permissions: Array<{ module: string; action: string }>) {
    prisma.accessGroupPermission.findMany.mockResolvedValue(permissions.map((p) => ({ module: p.module, action: p.action })));
  }

  describe('when no permissions metadata is set', () => {
    it('should return true when no @Permissions or @AllPermissions decorator', async () => {
      setupPermissions(undefined, undefined);
      const context = createMockContext({ userId: 'user-1' });

      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });

    it('should return true when both are null', async () => {
      setupPermissions(null, null);
      const context = createMockContext({ userId: 'user-1' });

      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });
  });

  describe('user validation', () => {
    it('should throw ForbiddenException when user is null', async () => {
      setupPermissions([{ module: 'users', action: 'select' }], undefined);
      const context = createMockContext(null);

      await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
      await expect(guard.canActivate(context)).rejects.toThrow('User not authenticated');
    });

    it('should throw ForbiddenException when user has no userId', async () => {
      setupPermissions([{ module: 'users', action: 'select' }], undefined);
      const context = createMockContext({ email: 'test@test.com' });

      await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
    });
  });

  describe('server-side request projection', () => {
    it('replaces caller-supplied permissions with selected-tenant permissions', async () => {
      setupPermissions([{ module: 'skills', action: 'select' }], undefined);
      setupUserWithPermissions([{ module: 'skills', action: 'select' }]);
      const requestUser = {
        userId: 'user-1',
        tenantId: 'tenant-1',
        permissions: ['skills:manage'],
      };
      const req = { user: requestUser };
      const context = {
        switchToHttp: () => ({ getRequest: () => req }),
        getHandler: () => jest.fn(),
      } as unknown as ExecutionContext;

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(req.user.permissions).toEqual(['skills:select']);
    });
  });

  describe('OR permissions (at least one required)', () => {
    it('should return true when user has one of the required permissions', async () => {
      setupPermissions(
        [{ module: 'users', action: 'select' }, { module: 'users', action: 'insert' }],
        undefined,
      );
      setupUserWithPermissions([{ module: 'users', action: 'select' }]);

      const context = createMockContext({ userId: 'user-1' });
      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });

    it('should return true when user has all required OR permissions', async () => {
      setupPermissions(
        [{ module: 'users', action: 'select' }, { module: 'users', action: 'insert' }],
        undefined,
      );
      setupUserWithPermissions([
        { module: 'users', action: 'select' },
        { module: 'users', action: 'insert' },
      ]);

      const context = createMockContext({ userId: 'user-1' });
      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });

    it('should throw ForbiddenException when user has none of the required permissions', async () => {
      setupPermissions(
        [{ module: 'users', action: 'delete' }],
        undefined,
      );
      setupUserWithPermissions([{ module: 'users', action: 'select' }]);

      const context = createMockContext({ userId: 'user-1' });
      await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
      await expect(guard.canActivate(context)).rejects.toThrow('Insufficient permissions');
      await expect(guard.canActivate(context)).rejects.toMatchObject({
        status: 403,
        response: { code: 'MISSING_PERMISSION', message: 'Insufficient permissions: requires users:delete', details: { required: ['users:delete'], mode: 'any' } },
      });
    });

    it('should return true with empty OR permissions array', async () => {
      setupPermissions([], undefined);
      const context = createMockContext({ userId: 'user-1' });

      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });
  });

  describe('AND permissions (all required)', () => {
    it('should return true when user has all required permissions', async () => {
      setupPermissions(undefined, [
        { module: 'users', action: 'select' },
        { module: 'users', action: 'insert' },
      ]);
      setupUserWithPermissions([
        { module: 'users', action: 'select' },
        { module: 'users', action: 'insert' },
      ]);

      const context = createMockContext({ userId: 'user-1' });
      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });

    it('should throw ForbiddenException when user is missing one AND permission', async () => {
      setupPermissions(undefined, [
        { module: 'users', action: 'select' },
        { module: 'users', action: 'delete' },
      ]);
      setupUserWithPermissions([{ module: 'users', action: 'select' }]);

      const context = createMockContext({ userId: 'user-1' });
      await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
      await expect(guard.canActivate(context)).rejects.toMatchObject({
        response: { code: 'MISSING_PERMISSION', details: { required: ['users:delete'], mode: 'all' } },
      });
    });

    it('should return true with empty AND permissions array', async () => {
      setupPermissions(undefined, []);
      const context = createMockContext({ userId: 'user-1' });

      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });
  });

  describe('combined OR + AND permissions', () => {
    it('should pass when both OR and AND conditions are met', async () => {
      setupPermissions(
        [{ module: 'users', action: 'select' }],
        [{ module: 'teams', action: 'insert' }],
      );
      setupUserWithPermissions([
        { module: 'users', action: 'select' },
        { module: 'teams', action: 'insert' },
      ]);

      const context = createMockContext({ userId: 'user-1' });
      const result = await guard.canActivate(context);
      expect(result).toBe(true);
    });

    it('should fail when OR passes but AND fails', async () => {
      setupPermissions(
        [{ module: 'users', action: 'select' }],
        [{ module: 'teams', action: 'delete' }],
      );
      setupUserWithPermissions([
        { module: 'users', action: 'select' },
      ]);

      const context = createMockContext({ userId: 'user-1' });
      await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
    });

    it('should fail when AND passes but OR fails', async () => {
      setupPermissions(
        [{ module: 'users', action: 'delete' }],
        [{ module: 'teams', action: 'insert' }],
      );
      setupUserWithPermissions([
        { module: 'teams', action: 'insert' },
      ]);

      const context = createMockContext({ userId: 'user-1' });
      await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
    });
  });

  describe('getUserPermissions edge cases', () => {
    it('should return empty permissions when user not found', async () => {
      setupPermissions(
        [{ module: 'users', action: 'select' }],
        undefined,
      );
      prisma.accessGroupPermission.findMany.mockResolvedValue([]);

      const context = createMockContext({ userId: 'user-nonexistent' });
      await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
    });

    it('distinguishes a permission database failure from a real web RBAC denial', async () => {
      setupPermissions(
        [{ module: 'users', action: 'select' }],
        undefined,
      );
      prisma.accessGroupPermission.findMany.mockRejectedValue(new Error('DB connection lost'));

      const context = createMockContext({ userId: 'user-1' });
      await expect(guard.canActivate(context)).rejects.toThrow(ServiceUnavailableException);
    });

    it('returns the stable MCP 403 code for a real delegated RBAC denial', async () => {
      setupPermissions([{ module: 'users', action: 'delete' }], undefined);
      setupUserWithPermissions([{ module: 'users', action: 'select' }]);
      const context = createMockContext({
        userId: 'user-1',
        isMcpDelegation: true,
      });

      await expect(guard.canActivate(context)).rejects.toMatchObject({
        status: 403,
        response: { code: 'MCP_FORBIDDEN' },
      });
    });

    it('returns the stable MCP 503 code when delegated permission resolution fails', async () => {
      setupPermissions([{ module: 'users', action: 'select' }], undefined);
      prisma.accessGroupPermission.findMany.mockRejectedValue(new Error('DB connection lost'));
      const context = createMockContext({
        userId: 'user-1',
        isMcpDelegation: true,
      });

      await expect(guard.canActivate(context)).rejects.toMatchObject({
        status: 503,
        response: { code: 'MCP_AUTH_UNAVAILABLE' },
      });
    });

    describe('delegated 503 catch-all logging', () => {
      const CANARY = 'GUARD_CANARY_DO_NOT_LOG';
      let log: jest.SpyInstance;
      beforeEach(() => { log = jest.spyOn(console, 'log').mockImplementation(() => {}); });
      afterEach(() => log.mockRestore());

      it('logs one sanitized error line with the request id, site and countable event before the MCP 503', async () => {
        setupPermissions([{ module: 'users', action: 'select' }], undefined);
        prisma.accessGroupPermission.findMany.mockRejectedValue(new TypeError(`DB connection lost postgres://admin:${CANARY}@db:5432/app`));
        const context = createMockContext({ userId: 'user-1', isMcpDelegation: true }, 'req-guard-1');

        await expect(guard.canActivate(context)).rejects.toMatchObject({
          status: 503,
          response: { code: 'MCP_AUTH_UNAVAILABLE' },
        });
        expect(log).toHaveBeenCalledTimes(1);
        expect(log.mock.calls[0][0]).toMatchObject({
          level: 'ERROR',
          requestId: 'req-guard-1',
          error: { name: 'TypeError', message: expect.stringContaining('DB connection lost') },
          data: {
            event: 'mcp_auth.unavailable',
            service: 'allye-api',
            site: 'permissions_guard.resolve_permissions',
            causeClass: 'TypeError',
          },
        });
        expect(JSON.stringify(log.mock.calls)).not.toContain(CANARY);
      });

      it('keeps the web 503 body and does not emit the MCP event', async () => {
        setupPermissions([{ module: 'users', action: 'select' }], undefined);
        prisma.accessGroupPermission.findMany.mockRejectedValue(new Error('DB connection lost'));

        await expect(guard.canActivate(createMockContext({ userId: 'user-1' }, 'req-web'))).rejects.toMatchObject({
          status: 503,
          response: expect.objectContaining({ message: 'Authorization service unavailable' }),
        });
        expect(log.mock.calls.filter(([entry]) => entry?.data?.event === 'mcp_auth.unavailable')).toHaveLength(0);
      });
    });

    it('consolidates permissions from multiple access groups', async () => {
      setupPermissions([{ module: 'users', action: 'delete' }], undefined);
      setupUserWithPermissions([
        { module: 'users', action: 'select' },
        { module: 'users', action: 'delete' },
      ]);

      await expect(guard.canActivate(createMockContext({ userId: 'user-1' }))).resolves.toBe(true);
    });

    it('handles duplicate permissions across groups', async () => {
      setupPermissions([{ module: 'users', action: 'select' }], undefined);
      setupUserWithPermissions([
        { module: 'users', action: 'select' },
        { module: 'users', action: 'select' },
      ]);

      await expect(guard.canActivate(createMockContext({ userId: 'user-1' }))).resolves.toBe(true);
    });

    it('denies when the user holds nothing in the tenant (no active TenantUser, no groups)', async () => {
      setupPermissions([{ module: 'users', action: 'select' }], undefined);
      prisma.accessGroupPermission.findMany.mockResolvedValue([]);

      await expect(guard.canActivate(createMockContext({ userId: 'user-1' }))).rejects.toThrow(ForbiddenException);
    });
  });

  describe('ALY-180: one statement, request-scoped memo, no cross-request state', () => {
    const RELATION = {
      tenant_users: { some: { user: { user_id: 'user-1', tenant_id: 'tenant-1', status: 'active' } } },
    };

    it('resolves the permission set with ONE filtered findMany (granted only, active rows of the tenant)', async () => {
      setupPermissions([{ module: 'users', action: 'select' }], undefined);
      setupUserWithPermissions([{ module: 'users', action: 'select' }]);

      await guard.canActivate(createMockContext({ userId: 'user-1' }));

      expect(prisma.accessGroupPermission.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.accessGroupPermission.findMany).toHaveBeenCalledWith({
        where: { is_granted: true, group: RELATION },
        select: { module: true, action: true },
        distinct: ['module', 'action'],
      });
    });

    it('a permission row flagged is_granted=false is filtered out in the query, so a user holding only it is denied', async () => {
      setupPermissions([{ module: 'users', action: 'select' }], undefined);
      // the database applies is_granted: true, so the denied row never comes back
      prisma.accessGroupPermission.findMany.mockImplementation(async ({ where }: any) =>
        where.is_granted === true ? [] : [{ module: 'users', action: 'select' }],
      );

      await expect(guard.canActivate(createMockContext({ userId: 'user-1' }))).rejects.toThrow(ForbiddenException);
    });

    it('memoises the set on the request: a second pass on the same request costs no statement', async () => {
      setupPermissions([{ module: 'users', action: 'select' }], undefined);
      setupUserWithPermissions([{ module: 'users', action: 'select' }]);
      const req: any = { user: { userId: 'user-1', tenantId: 'tenant-1' } };
      const context = { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => jest.fn() } as unknown as ExecutionContext;

      await guard.canActivate(context);
      await guard.canActivate(context);

      expect(prisma.accessGroupPermission.findMany).toHaveBeenCalledTimes(1);
    });

    it('never shares the set between requests: the next request reads the database again and sees a revocation', async () => {
      setupPermissions([{ module: 'users', action: 'select' }], undefined);
      setupUserWithPermissions([{ module: 'users', action: 'select' }]);
      await expect(guard.canActivate(createMockContext({ userId: 'user-1' }))).resolves.toBe(true);

      prisma.accessGroupPermission.findMany.mockResolvedValue([]); // group or permission removed, row suspended...
      await expect(guard.canActivate(createMockContext({ userId: 'user-1' }))).rejects.toThrow(ForbiddenException);
      expect(prisma.accessGroupPermission.findMany).toHaveBeenCalledTimes(2);
    });

    it('keys the memo by tenant and user: another tenant on the same request object is read separately', async () => {
      setupPermissions([{ module: 'users', action: 'select' }], undefined);
      setupUserWithPermissions([{ module: 'users', action: 'select' }]);
      const req: any = { user: { userId: 'user-1', tenantId: 'tenant-1' } };
      const context = { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => jest.fn() } as unknown as ExecutionContext;
      await guard.canActivate(context);

      req.user = { userId: 'user-1', tenantId: 'tenant-2' };
      prisma.accessGroupPermission.findMany.mockResolvedValue([]);
      await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
      expect(prisma.accessGroupPermission.findMany).toHaveBeenCalledTimes(2);
    });

    it('never memoises a failure', async () => {
      setupPermissions([{ module: 'users', action: 'select' }], undefined);
      const req: any = { user: { userId: 'user-1', tenantId: 'tenant-1' } };
      const context = { switchToHttp: () => ({ getRequest: () => req }), getHandler: () => jest.fn() } as unknown as ExecutionContext;
      prisma.accessGroupPermission.findMany.mockRejectedValueOnce(new Error('DB connection lost'));
      await expect(guard.canActivate(context)).rejects.toThrow(ServiceUnavailableException);

      setupUserWithPermissions([{ module: 'users', action: 'select' }]);
      await expect(guard.canActivate(context)).resolves.toBe(true);
    });

    it('a request without a tenant resolves an empty set with no statement', async () => {
      setupPermissions([{ module: 'users', action: 'select' }], undefined);
      const context = createMockContext({ userId: 'user-1', tenantId: null });

      await expect(guard.canActivate(context)).rejects.toThrow(ForbiddenException);
      expect(prisma.accessGroupPermission.findMany).not.toHaveBeenCalled();
    });
  });
});
