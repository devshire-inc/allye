import 'reflect-metadata';
import { Controller, ExecutionContext, Get } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../../../../../access/permissions/guards/permissions.guard.js';
import {
  NoPermissionRequired,
  RequireAllPermissions,
  RequirePermissions,
} from '../../../../../access/permissions/decorators/permissions.decorator.js';
import { PrismaService } from '../../../../../database/prisma.service.js';

/**
 * ALY-223.3 (BR-04, D-04, AC-07): effective requirement of PermissionsGuard.
 * handler-level metadata (either key) overrides class-level; none at handler -> class-level applies;
 * a handler-level opt-out beats a class-level requirement; none at all keeps passing (the census, not the
 * runtime, fails such a route).
 */
const X = { module: 'projects' as never, action: 'select' as never };
const Y = { module: 'tasks' as never, action: 'insert' as never };

@Controller('c')
@RequirePermissions(X)
class ClassRequiresX {
  @Get('none')
  none() {}

  @RequirePermissions(Y)
  @Get('y')
  y() {}

  @RequireAllPermissions(Y)
  @Get('all-y')
  allY() {}

  @NoPermissionRequired('lookup is decided by the service')
  @Get('opt-out')
  optOut() {}
}

@Controller('plain')
class NoMetadata {
  @Get('none')
  none() {}

  @NoPermissionRequired('service-level checks')
  @Get('opt-out')
  optOut() {}
}

@Controller('class-opt-out')
@NoPermissionRequired('class-wide opt-out')
class ClassOptOut {
  @Get('none')
  none() {}

  @RequirePermissions(Y)
  @Get('y')
  y() {}
}

describe('PermissionsGuard effective requirement (ALY-223.3)', () => {
  let guard: PermissionsGuard;
  let granted: Array<{ module: string; action: string }>;

  beforeEach(() => {
    granted = [];
    const prisma = { accessGroupPermission: { findMany: jest.fn(async () => granted) } };
    guard = new PermissionsGuard(new Reflector(), prisma as unknown as PrismaService);
  });

  const ctx = (cls: new () => object, handler: string): ExecutionContext =>
    ({
      getClass: () => cls,
      getHandler: () => (cls.prototype as Record<string, unknown>)[handler],
      switchToHttp: () => ({ getRequest: () => ({ user: { userId: 'u1', tenantId: 't1' } }) }),
    }) as unknown as ExecutionContext;

  const grant = (...p: Array<{ module: unknown; action: unknown }>) => {
    granted = p.map((x) => ({ module: x.module as string, action: x.action as string }));
  };

  it('AC-07 enforces the class-level requirement when the handler declares none', async () => {
    grant(Y);
    await expect(guard.canActivate(ctx(ClassRequiresX, 'none'))).rejects.toMatchObject({ response: { code: 'MISSING_PERMISSION', details: { required: ['projects:select'] } } });
    grant(X);
    await expect(guard.canActivate(ctx(ClassRequiresX, 'none'))).resolves.toBe(true);
  });

  it('AC-07 handler-level @RequirePermissions wins over the class-level one (Y, not X)', async () => {
    grant(X);
    await expect(guard.canActivate(ctx(ClassRequiresX, 'y'))).rejects.toBeDefined();
    grant(Y);
    await expect(guard.canActivate(ctx(ClassRequiresX, 'y'))).resolves.toBe(true);
  });

  it('AC-07 a handler-level metadata under the other key also overrides the class level', async () => {
    grant(X);
    await expect(guard.canActivate(ctx(ClassRequiresX, 'allY'))).rejects.toBeDefined();
    grant(Y);
    await expect(guard.canActivate(ctx(ClassRequiresX, 'allY'))).resolves.toBe(true);
  });

  it('D-04 a handler-level opt-out beats the class-level requirement', async () => {
    grant();
    await expect(guard.canActivate(ctx(ClassRequiresX, 'optOut'))).resolves.toBe(true);
  });

  it('D-04 a class-level opt-out applies to handlers without metadata; a handler requirement still wins', async () => {
    grant();
    await expect(guard.canActivate(ctx(ClassOptOut, 'none'))).resolves.toBe(true);
    await expect(guard.canActivate(ctx(ClassOptOut, 'y'))).rejects.toBeDefined();
  });

  it('runtime stays allow for a route with no metadata or with the opt-out (census enforces the decoration)', async () => {
    grant();
    await expect(guard.canActivate(ctx(NoMetadata, 'none'))).resolves.toBe(true);
    await expect(guard.canActivate(ctx(NoMetadata, 'optOut'))).resolves.toBe(true);
  });

  it('@NoPermissionRequired requires a non-empty reason', () => {
    expect(() => NoPermissionRequired('  ')).toThrow();
  });
});
