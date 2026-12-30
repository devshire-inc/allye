import { ClientModule, ModuleAction } from '@prisma/client';
import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';

/**
 * ALY-180 AC-12 / BR-06 at the query level: the guard, hasPermission, grantedActions and
 * getConsolidatedPermissions select permissions through the SAME relation (granted rows of a group
 * of ANY active TenantUser of the tenant), so a user with two active TenantUser rows in one tenant
 * (one with the group, one without) gets the same answer from each. The database behaviour itself is
 * proven by the ciOnly suite permission-parity.db.integration.spec.ts (a skipped run is never evidence).
 */
describe('permission set parity (ALY-180 AC-12)', () => {
  it('uses one tenant_users relation filter in every consumer', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const findFirst = jest.fn().mockResolvedValue(null);
    const prisma: any = { accessGroupPermission: { findMany, findFirst } };
    const service = new PermissionsService(prisma);
    const reflector: any = { get: (key: string) => (key === 'permissions' ? [{ module: 'projects', action: 'select' }] : undefined) };
    const guard = new PermissionsGuard(reflector as Reflector, prisma);
    const context = {
      switchToHttp: () => ({ getRequest: () => ({ user: { userId: 'u1', tenantId: 't1' } }) }),
      getHandler: () => jest.fn(),
    } as unknown as ExecutionContext;

    await guard.canActivate(context).catch(() => undefined);
    await service.hasPermission('u1', 't1', ClientModule.projects, ModuleAction.select);
    await service.grantedActions('u1', 't1', ClientModule.projects, [ModuleAction.select]);
    await service.getConsolidatedPermissions('u1', 't1');

    const groups = [...findMany.mock.calls, ...findFirst.mock.calls].map(([args]) => args.where);
    expect(groups).toHaveLength(4);
    const expected = { tenant_users: { some: { user: { user_id: 'u1', tenant_id: 't1', status: 'active' } } } };
    for (const where of groups) {
      expect(where.group).toEqual(expected);
      expect(where.is_granted).toBe(true);
    }
  });
});
