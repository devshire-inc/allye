import 'reflect-metadata';
import { Controller, Get, Post, UseGuards } from '@nestjs/common';
import { AuthGuard } from '../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../access/permissions/guards/permissions.guard.js';
import {
  NoPermissionRequired,
  RequireRead,
} from '../../../access/permissions/decorators/permissions.decorator.js';
import { ClientModule } from '../../../access/permissions/access-groups/dto/create-access-group-permission.dto.js';
import { buildInventory, undecoratedPermissionRoutes } from '../../support/route-census.js';

/**
 * ALY-230.2 (AC-02): the route inventory recognizes a class-level `@NoPermissionRequired`.
 */
const REASON = 'authorizes in the service layer behind AuthGuard (fixture reason)';

@UseGuards(AuthGuard, PermissionsGuard)
@NoPermissionRequired(REASON)
@Controller('fixture-opt-out')
class ClassOptOutFixtureController {
  @Get('a')
  a() {
    return 'a';
  }

  @Post('b')
  b() {
    return 'b';
  }

  @Get('own')
  @RequireRead(ClientModule.ORGANIZATION)
  own() {
    return 'own';
  }
}

@UseGuards(AuthGuard, PermissionsGuard)
@Controller('fixture-undecorated')
class UndecoratedFixtureController {
  @Get('x')
  x() {
    return 'x';
  }
}

describe('route census: class-level @NoPermissionRequired (ALY-230.2 AC-02)', () => {
  const entries = buildInventory([ClassOptOutFixtureController, UndecoratedFixtureController]);
  const of = (ctrl: Function) => entries.filter((e) => e.controller === ctrl.name);

  it('marks every handler without its own permission as opted out with the class reason', () => {
    const optedOut = of(ClassOptOutFixtureController).filter((e) => e.handler !== 'own');
    expect(optedOut.map((e) => e.handler).sort()).toEqual(['a', 'b']);
    for (const entry of optedOut) {
      expect(entry.guards).toContain('PermissionsGuard');
      expect(entry.permissions).toEqual([]);
      expect(entry.permissionOptOut).toBe(REASON);
    }
  });

  it('does not mark a handler with its own permission as opted out', () => {
    const own = of(ClassOptOutFixtureController).find((e) => e.handler === 'own');
    expect(own?.permissions.length).toBeGreaterThan(0);
    expect(own?.permissionOptOut).toBeUndefined();
  });

  it('keeps class-level opted-out handlers out of undecoratedPermissionRoutes', () => {
    const offenders = undecoratedPermissionRoutes(entries);
    expect(offenders.filter((o) => o.includes('ClassOptOutFixtureController'))).toEqual([]);
  });

  it('still reports a PermissionsGuard controller with neither permission nor opt-out', () => {
    const offenders = undecoratedPermissionRoutes(entries);
    expect(offenders).toHaveLength(1);
    expect(offenders[0]).toContain('UndecoratedFixtureController.x');
  });
});
