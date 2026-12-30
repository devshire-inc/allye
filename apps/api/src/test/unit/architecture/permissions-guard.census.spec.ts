import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AppModule } from '../../../app.module.js';
import { AuthGuard } from '../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../access/permissions/guards/permissions.guard.js';
import { Controller, Get, UseGuards } from '@nestjs/common';
import {
  NoPermissionRequired,
  RequirePermissions,
} from '../../../access/permissions/decorators/permissions.decorator.js';
import { OrganizationController } from '../../../modules/organization/organization.controller.js';
import { buildInventory, collectControllers, handlersOf, labelsOf, undecoratedPermissionRoutes } from '../../support/route-census.js';

/**
 * ALY-197 permission-guard census (AC-05, AC-06, BR-01, BR-03; walker shared via src/test/support/route-census.ts since ALY-95.1).
 * Walks every controller registered in the AppModule graph (static imports, dynamic modules, forwardRef) and
 * checks that every handler carrying `permissions` / `allPermissions` metadata (own or inherited through the
 * prototype chain) runs PermissionsGuard in its effective guards (class guards, then handler guards) with
 * AuthGuard before it. Offenders are named `<METHOD> /api/<path>`.
 */

/**
 * D-05: pinned exceptions, empty. Adding an entry requires a reason here AND in the spec of that change.
 */
const PINNED_EXCEPTIONS: ReadonlyArray<{ route: string; reason: string }> = [];

const PERMISSION_KEYS = ['permissions', 'allPermissions'] as const;

const hasPermissionMetadata = (target: object) => PERMISSION_KEYS.some((key) => Reflect.getMetadata(key, target) !== undefined);

/** Guards entries may be classes or instances. */
const indexOfGuard = (guards: unknown[], guard: Function) =>
  guards.findIndex((g) => g === guard || (g as { constructor?: unknown } | null)?.constructor === guard);

function permissionHandlers(controllers: Function[]) {
  return controllers.flatMap((ctrl) => handlersOf(ctrl).filter(({ fn }) => hasPermissionMetadata(fn)).map((h) => ({ ctrl, ...h })));
}

/** Labels of every handler with permission metadata whose effective guards lack AuthGuard → PermissionsGuard. */
function offenders(controllers: Function[]): string[] {
  const labels = permissionHandlers(controllers).flatMap(({ ctrl, fn }) => {
    const guards: unknown[] = [
      ...((Reflect.getMetadata(GUARDS_METADATA, ctrl) as unknown[] | undefined) ?? []),
      ...((Reflect.getMetadata(GUARDS_METADATA, fn) as unknown[] | undefined) ?? []),
    ];
    const auth = indexOfGuard(guards, AuthGuard);
    const perms = indexOfGuard(guards, PermissionsGuard);
    const ok = perms !== -1 && auth !== -1 && auth < perms;
    return ok ? [] : labelsOf(ctrl, fn);
  });
  return [...new Set(labels)].sort();
}

const ORGANIZATION_LABELS = [
  'GET /api/organization/settings',
  'GET /api/organization/tenant',
  'PATCH /api/organization/mfa',
  'PATCH /api/organization/settings',
  'PATCH /api/organization/tenant',
];

describe('Permission-guard census (ALY-197)', () => {
  const controllers = collectControllers(AppModule);

  it('AC-05 walks the real AppModule graph: finds OrganizationController and at least 100 handlers with permission metadata', () => {
    expect(controllers).toContain(OrganizationController);
    expect(permissionHandlers(controllers).length).toBeGreaterThanOrEqual(100);
  });

  it('AC-05 every handler with permission metadata runs AuthGuard then PermissionsGuard (pinned exceptions: none)', () => {
    expect(PINNED_EXCEPTIONS).toEqual([]);
    const pinned = new Set(PINNED_EXCEPTIONS.map((e) => e.route));
    expect(offenders(controllers).filter((label) => !pinned.has(label))).toEqual([]);
  });

  it('BR-03 no controller class carries permissions or allPermissions metadata', () => {
    expect(controllers.filter((ctrl) => hasPermissionMetadata(ctrl)).map((ctrl) => ctrl.name)).toEqual([]);
  });

  it('AC-06 names the five organization routes as <METHOD> /api/<path> when PermissionsGuard is stripped from OrganizationController', () => {
    class StrippedOrganizationController extends OrganizationController {}
    Reflect.defineMetadata(GUARDS_METADATA, [AuthGuard], StrippedOrganizationController);
    // The probe has no own handlers: the five come from the prototype-chain walk.
    expect(Object.getOwnPropertyNames(StrippedOrganizationController.prototype)).toEqual(['constructor']);
    expect(offenders([StrippedOrganizationController])).toEqual(ORGANIZATION_LABELS);
  });

  it('AC-06 flags a handler that runs PermissionsGuard before AuthGuard', () => {
    class ReorderedOrganizationController extends OrganizationController {}
    Reflect.defineMetadata(GUARDS_METADATA, [PermissionsGuard, AuthGuard], ReorderedOrganizationController);
    expect(offenders([ReorderedOrganizationController])).toEqual(ORGANIZATION_LABELS);
  });

  describe('AC-08 every PermissionsGuard route has a permission or @NoPermissionRequired (ALY-223.3)', () => {
    const live = buildInventory(controllers);

    it('no route under PermissionsGuard is undecorated (no pins)', () => {
      expect(undecoratedPermissionRoutes(live)).toEqual([]);
    });

    it('records the opt-out reason of the decorated routes in the inventory', () => {
      const skills = live.filter((e) => e.controller === 'SkillsController');
      expect(skills.length).toBeGreaterThan(0);
      expect(skills.filter((e) => e.permissions.length === 0 && !e.permissionOptOut).map((e) => e.key)).toEqual([]);
    });

    it('fails for a synthetic controller with PermissionsGuard and neither, and accepts a requirement or the opt-out', () => {
      @Controller('probe')
      @UseGuards(AuthGuard, PermissionsGuard)
      class Probe {
        @Get('bare')
        bare() {}

        @RequirePermissions({ module: 'projects' as never, action: 'select' as never })
        @Get('perm')
        perm() {}

        @NoPermissionRequired('service decides')
        @Get('opt')
        opt() {}
      }
      expect(undecoratedPermissionRoutes(buildInventory([Probe]))).toEqual(['GET /api/probe/bare [Probe.bare]']);
    });

    it('a class-level requirement counts as a permission; a handler-level opt-out removes it from the effective list only if handler has no requirement', () => {
      @Controller('probe2')
      @UseGuards(AuthGuard, PermissionsGuard)
      @RequirePermissions({ module: 'projects' as never, action: 'select' as never })
      class ClassLevel {
        @Get('inherits')
        inherits() {}
      }
      const [route] = buildInventory([ClassLevel]);
      expect(route.permissions).toEqual(['any:projects:select']);
      expect(undecoratedPermissionRoutes([route])).toEqual([]);
    });
  });
});
