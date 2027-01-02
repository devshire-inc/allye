import 'reflect-metadata';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA, MODULE_METADATA } from '@nestjs/common/constants';
import { APP_GUARD } from '@nestjs/core';
import { AppModule } from '../../../app.module.js';
import { APP_GLOBAL_GUARDS } from '../../../app-global-guards.js';
import { REQUIRE_SUDO_KEY } from '../../../access/permissions/decorators/sudo.decorator.js';
import { ALLOW_SKILL_DISTRIBUTION_EXECUTION_TOKEN } from '../../../access/permissions/decorators/skill-distribution-execution-token.decorator.js';
import { PasswordsEndedGuard } from '../../../access/sign-in-code/passwords-ended.guard.js';
import { AuthGuard } from '../../../access/permissions/guards/auth.guard.js';
import { HookCredentialGuard } from '../../../access/permissions/guards/hook-credential.guard.js';
import { McpDelegationGuard } from '../../../access/permissions/guards/mcp-delegation.guard.js';
import { isMcpDelegationRouteAllowed, listMcpDelegationRoutes, registeredRouteFor } from '../../../access/permissions/mcp-delegation-routes.js';
import { SUDO_DELEGATION_EXEMPT_ROUTES } from '../../../access/permissions/step-up.js';
import { HOOK_CREDENTIAL_ROUTES } from '../../../access/hook-credentials/hook-credential-routes.js';
import { UserThrottlerGuard } from '../../../common/security/user-throttler.guard.js';
import { collectControllers, handlersOf as sharedHandlersOf } from '../../support/route-census.js';

/**
 * ALY-192 AC-04 (BR-01, D-01, D-03, D-15): the sudo route census. Walks the controllers registered in AppModule
 * (static imports, dynamic modules, forwardRef) and every handler through the prototype chain, and pins which
 * handlers carry @RequireSudo, their guards and the global guard list.
 */
/** Handler functions of a controller, own and inherited (first definition wins, as at runtime). */
const handlersOf = (ctrl: Function): Function[] => sharedHandlersOf(ctrl).map((h) => h.fn);

interface SudoHandler {
  key: string;
  ctrl: Function;
  handler: Function;
}

const controllers = collectControllers(AppModule);
const sudoHandlers: SudoHandler[] = controllers.flatMap((ctrl) =>
  handlersOf(ctrl)
    .filter((handler) => Reflect.getMetadata(REQUIRE_SUDO_KEY, handler) || Reflect.getMetadata(REQUIRE_SUDO_KEY, ctrl))
    .map((handler) => {
      const route = registeredRouteFor({ getClass: () => ctrl, getHandler: () => handler } as unknown as ExecutionContext);
      return { key: route ? `${route.method} ${route.route}` : `UNROUTED ${ctrl.name}.${handler.name}`, ctrl, handler };
    }),
);
const keyOf = (s: SudoHandler) => s.key;

/** Anchored `@RequireSudo(` decorator lines under src/, tests excluded (comments that name it do not count). */
function requireSudoDecoratorLines(): number {
  const srcRoot = resolve(__dirname, '../../..');
  const testRoot = join(srcRoot, 'test');
  let count = 0;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (full !== testRoot) walk(full);
      } else if (entry.name.endsWith('.ts')) {
        count += readFileSync(full, 'utf8').split('\n').filter((line) => /^\s*@RequireSudo\(/.test(line)).length;
      }
    }
  };
  walk(srcRoot);
  return count;
}

/** ALY-99 D-02 (AC-05): member-changing and permission-changing routes that must carry @RequireSudo() and AuthGuard. */
const LISTED_SUDO_ROUTES = [
  'POST /api/teams/:teamId/members',
  'PATCH /api/teams/:teamId/members/:userId',
  'DELETE /api/teams/:teamId/members/:userId',
  'PATCH /api/access-groups/:id',
  'POST /api/access-groups/:id/permissions',
  'PATCH /api/access-groups/:id/permissions/:permissionId',
  'POST /api/access-groups/:id/users',
  'PATCH /api/access-groups/:id/users/:userId',
  'POST /api/users',
  'PATCH /api/users/:id',
];

/** ALY-99 D-02: reviewed routes that are deliberately NOT sudo, each with the reason. */
const SUDO_EXEMPTIONS: Readonly<Record<string, string>> = {
  'DELETE /api/hook-credentials/:id':
    'revocation is defensive and must stay available to PAT, hook and delegation principals',
  'DELETE /api/oauth/grants/:grantId':
    'revocation is defensive and must stay available to non-session principals; the grants controller does not run AuthGuard',
  'POST /api/hook-pairings': 'pairing is started through MCP delegation, which cannot perform a step-up',
  'POST /api/hook-pairings/exchange': 'unauthenticated by design: the pairing code is the credential',
  'POST /api/user-llm-providers': 'provider keys are not a login credential',
  'PATCH /api/user-llm-providers/:id': 'provider keys are not a login credential',
  'DELETE /api/user-llm-providers/:id': 'provider keys are not a login credential',
  'POST /api/users/:id/resend-invite': 'resends an existing invite; grants no access and changes no membership or permission',
};

const PINNED_SUDO_ROUTES = [
  'POST /api/auth/change-password',
  'DELETE /api/auth/mfa/factor',
  'POST /api/auth/mfa/admin-reset',
  'PATCH /api/auth/tenant-settings',
  'POST /api/auth/pat',
  'DELETE /api/auth/pat/:id',
  'DELETE /api/access-groups/:id',
  'DELETE /api/api-catalog/:id',
  'DELETE /api/api-catalog/environments/:envId',
  'POST /api/billing/change',
  'POST /api/billing/portal',
  'POST /api/audit/cleanup',
  'PUT /api/audit/config',
  'DELETE /api/memories/:id',
  'PATCH /api/organization/mfa',
  'DELETE /api/skills/:id',
  'DELETE /api/teams/:id',
  'PATCH /api/users/:id/status',
  'PATCH /api/users/:id/access-group',
  'DELETE /api/users/:id',
  ...LISTED_SUDO_ROUTES,
];

describe('Sudo route census (ALY-192 AC-04)', () => {
  it('reflects the real controller graph (guards the walk itself)', () => {
    expect(controllers.length).toBeGreaterThan(20);
    expect(sudoHandlers.length).toBeGreaterThan(0);
  });

  it('counts one sudo handler per @RequireSudo( decorator line under src/ (30 with D-15, ALY-99 D-02, ALY-300 AC-02, ALY-380 D-42)', () => {
    expect(requireSudoDecoratorLines()).toBe(30);
    expect(sudoHandlers).toHaveLength(requireSudoDecoratorLines());
  });

  it('pins the METHOD /api/<path> keys of the sudo handlers', () => {
    expect(sudoHandlers.map(keyOf).sort()).toEqual([...PINNED_SUDO_ROUTES].sort());
  });

  // 410 PASSWORDS_ENDED comes before any check of the caller; that guard reads only a setting and lets nobody in by itself.
  it('runs AuthGuard first on every sudo handler (class guards, then method guards), after only PasswordsEndedGuard on change-password', () => {
    const notFirst = sudoHandlers
      .filter(({ key, ctrl, handler }) => {
        const guards = [...(Reflect.getMetadata(GUARDS_METADATA, ctrl) ?? []), ...(Reflect.getMetadata(GUARDS_METADATA, handler) ?? [])];
        if (key === 'POST /api/auth/change-password') return guards[0] !== PasswordsEndedGuard || guards[1] !== AuthGuard;
        return guards[0] !== AuthGuard;
      })
      .map(keyOf);
    expect(notFirst).toEqual([]);
  });

  it('registers exactly the exported global guard list as APP_GUARD, in order, with no step-up guard', () => {
    const providers = (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AppModule) ?? []) as Array<Record<string, unknown>>;
    const appGuards = providers
      .filter((p) => typeof p === 'object' && p.provide === APP_GUARD)
      .map((p) => p.useExisting ?? p.useClass ?? p.useValue ?? p.useFactory);
    // ALY-193 D-10: HookCredentialGuard sits between the delegation guard and the throttler.
    expect(APP_GLOBAL_GUARDS).toEqual([McpDelegationGuard, HookCredentialGuard, UserThrottlerGuard]);
    expect(appGuards).toEqual([...APP_GLOBAL_GUARDS]);
    expect(appGuards.map((g) => (g as Function).name)).not.toContain('SudoGuard');
  });

  it('allows MCP delegation (static allowlist and kb patterns) on exactly the exempt sudo routes', () => {
    const delegated = sudoHandlers
      .map(keyOf)
      .filter((key) => {
        const [method, route] = key.split(' ');
        return isMcpDelegationRouteAllowed({ method, route });
      })
      .sort();
    expect(delegated).toEqual([...SUDO_DELEGATION_EXEMPT_ROUTES].sort());
  });

  it('accepts skill-distribution execution tokens on no sudo handler', () => {
    const accepting = sudoHandlers
      .filter(({ ctrl, handler }) =>
        Reflect.getMetadata(ALLOW_SKILL_DISTRIBUTION_EXECUTION_TOKEN, handler) ||
        Reflect.getMetadata(ALLOW_SKILL_DISTRIBUTION_EXECUTION_TOKEN, ctrl))
      .map(keyOf);
    expect(accepting).toEqual([]);
  });

  describe('ALY-99 D-02 step-up list (AC-05)', () => {
    const byKey = new Map(sudoHandlers.map((h) => [h.key, h]));

    it.each(LISTED_SUDO_ROUTES)('%s carries @RequireSudo() and runs AuthGuard first', (key) => {
      const entry = byKey.get(key);
      expect(entry).toBeDefined();
      const { ctrl, handler } = entry as SudoHandler;
      const guards = [...(Reflect.getMetadata(GUARDS_METADATA, ctrl) ?? []), ...(Reflect.getMetadata(GUARDS_METADATA, handler) ?? [])];
      expect(guards[0]).toBe(AuthGuard);
    });

    it('keeps every exempt route registered, not sudo, and with a reason', () => {
      const registered = new Set(
        controllers.flatMap((ctrl) =>
          handlersOf(ctrl).map((handler) => {
            const route = registeredRouteFor({ getClass: () => ctrl, getHandler: () => handler } as unknown as ExecutionContext);
            return route ? `${route.method} ${route.route}` : '';
          }),
        ),
      );
      for (const [key, reason] of Object.entries(SUDO_EXEMPTIONS)) {
        expect(registered.has(key)).toBe(true);
        expect(byKey.has(key)).toBe(false);
        expect(reason.trim().length).toBeGreaterThan(0);
      }
    });

    it('marks no MCP delegation route (static allowlist or kb pattern) or hook credential route as sudo, beyond the pinned exempt ones', () => {
      const exempt = new Set<string>(SUDO_DELEGATION_EXEMPT_ROUTES);
      const forbidden = new Set([...listMcpDelegationRoutes(), ...Object.keys(HOOK_CREDENTIAL_ROUTES)]);
      const offenders = sudoHandlers
        .map(keyOf)
        .filter((key) => {
          const [method, route] = key.split(' ');
          return !exempt.has(key) && (forbidden.has(key) || isMcpDelegationRouteAllowed({ method, route }));
        });
      expect(offenders).toEqual([]);
      expect(Object.keys(HOOK_CREDENTIAL_ROUTES).filter((key) => byKey.has(key))).toEqual([]);
    });
  });
});
