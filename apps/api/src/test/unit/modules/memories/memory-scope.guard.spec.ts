import { ExecutionContext, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { MemoryScopeGuard } from '../../../../modules/memories/memory-scope.guard.js';
import {
  MEMORY_ROUTE_SCOPES,
  listControllerRoutes,
} from '../../../../modules/memories/memory-route-scopes.js';
import { MemoriesController } from '../../../../modules/memories/memories.controller.js';
import { SkillsController } from '../../../../modules/skills/skills.controller.js';
import { EmbeddingsController } from '../../../../modules/embeddings/embeddings.controller.js';
import { MEMORY_SCOPES } from '../../../../access/permissions/memory-permissions.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import {
  getMemoryScopeEnforcement,
  resetMemoryScopeEnforcementWarning,
} from '../../../../config/environments.js';

/**
 * ALY-36.16 (AC-22, D-22, AC-34). Decision table of the guard (also in its doc comment):
 *
 *  permission state                         | off  | log                 | on
 *  -----------------------------------------+------+---------------------+------
 *  group row memories:<action> granted      | pass | pass                | pass
 *  explicit deny row / other memories rows  | pass | pass + would_deny   | 403
 *  no memories row at all (missing row)     | pass | pass, NO would_deny | 403
 *  (a group created after the migration carries memories:select: see memory-permissions.spec.ts)
 */
const routes = [
  ...listControllerRoutes(MemoriesController),
  ...listControllerRoutes(EmbeddingsController).filter((r) => r.key in MEMORY_ROUTE_SCOPES),
  ...listControllerRoutes(SkillsController).filter((r) => r.key in MEMORY_ROUTE_SCOPES),
];

type Cell = 'granted' | 'denied' | 'missing';

describe('MemoryScopeGuard (AC-22)', () => {
  const original = process.env.MEMORY_SCOPE_ENFORCEMENT;
  let permissions: { hasPermission: jest.Mock };
  let prisma: { accessGroupPermission: { count: jest.Mock } };
  let guard: MemoryScopeGuard;
  let warnLog: jest.SpyInstance;

  beforeEach(() => {
    permissions = { hasPermission: jest.fn() };
    prisma = { accessGroupPermission: { count: jest.fn() } };
    guard = new MemoryScopeGuard(permissions as any, prisma as any);
    warnLog = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (original === undefined) delete process.env.MEMORY_SCOPE_ENFORCEMENT;
    else process.env.MEMORY_SCOPE_ENFORCEMENT = original;
  });

  function setCell(cell: Cell) {
    permissions.hasPermission.mockResolvedValue(cell === 'granted');
    prisma.accessGroupPermission.count.mockResolvedValue(cell === 'denied' ? 1 : 0);
  }

  function ctx(route: { handler: Function }, controller: Function, user: any = { userId: 'user-1', tenantId: 'tenant-1' }) {
    return {
      getClass: () => controller,
      getHandler: () => route.handler,
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
    } as unknown as ExecutionContext;
  }
  const controllerOf = (key: string) =>
    key.includes('/embeddings/') ? EmbeddingsController : key.includes('/skills/') ? SkillsController : MemoriesController;
  async function denial(c: ExecutionContext): Promise<ForbiddenException> {
    try {
      await guard.canActivate(c);
    } catch (e) {
      return e as ForbiddenException;
    }
    throw new Error('expected a denial');
  }

  describe('covers the real table, including the embeddings index routes', () => {
    it('has the index routes and every memory route in the matrix', () => {
      const keys = routes.map((r) => r.key);
      expect(keys).toContain('POST /api/embeddings/index/memories');
      expect(keys).toEqual(expect.arrayContaining(Object.keys(MEMORY_ROUTE_SCOPES)));
    });

    describe.each(routes.map((r) => [r.key, r] as const))('%s', (key, route) => {
      const entry = MEMORY_ROUTE_SCOPES[key];
      const scope = MEMORY_SCOPES[entry.scope];
      const named = `${scope.module}:${scope.action}`;

      it('off: passes for every cell and does not even resolve permissions', async () => {
        process.env.MEMORY_SCOPE_ENFORCEMENT = 'off';
        for (const cell of ['granted', 'denied', 'missing'] as Cell[]) {
          setCell(cell);
          await expect(guard.canActivate(ctx(route, controllerOf(key)))).resolves.toBe(true);
        }
        expect(permissions.hasPermission).not.toHaveBeenCalled();
        expect(warnLog).not.toHaveBeenCalled();
      });

      it('log: passes everywhere, logs a would-deny only for the denied cell', async () => {
        process.env.MEMORY_SCOPE_ENFORCEMENT = 'log';
        setCell('granted');
        await expect(guard.canActivate(ctx(route, controllerOf(key)))).resolves.toBe(true);
        setCell('missing');
        await expect(guard.canActivate(ctx(route, controllerOf(key)))).resolves.toBe(true);
        expect(warnLog).not.toHaveBeenCalled();
        setCell('denied');
        await expect(guard.canActivate(ctx(route, controllerOf(key)))).resolves.toBe(true);
        expect(warnLog).toHaveBeenCalledTimes(1);
        expect(warnLog).toHaveBeenCalledWith('memory_scope.would_deny', {
          service: 'MemoryScopeGuard',
          method: 'canActivate',
          user: { id: 'user-1' },
          data: { event: 'memory_scope.would_deny', route: key, scope: named },
        });
      });

      it('on: granted passes; denied and missing return a 403 naming the scope', async () => {
        process.env.MEMORY_SCOPE_ENFORCEMENT = 'on';
        setCell('granted');
        await expect(guard.canActivate(ctx(route, controllerOf(key)))).resolves.toBe(true);
        setCell('denied');
        const denied = await denial(ctx(route, controllerOf(key)));
        setCell('missing');
        const missing = await denial(ctx(route, controllerOf(key)));
        expect(denied).toBeInstanceOf(ForbiddenException);
        expect(denied.getResponse()).toEqual({
          code: 'MISSING_PERMISSION',
          message: 'memories.scope_required',
          details: { required: [named], mode: 'all' },
        });
        expect(missing.getResponse()).toEqual(denied.getResponse());
        expect(permissions.hasPermission).toHaveBeenCalledWith(
          'user-1', 'tenant-1', scope.module, scope.action,
        );
      });
    });
  });

  describe('mode parsing (MEMORY_SCOPE_ENFORCEMENT)', () => {
    it('missing or empty env means on', () => {
      delete process.env.MEMORY_SCOPE_ENFORCEMENT;
      expect(getMemoryScopeEnforcement()).toBe('on');
      process.env.MEMORY_SCOPE_ENFORCEMENT = '  ';
      expect(getMemoryScopeEnforcement()).toBe('on');
    });

    it('honours off, log, on (trimmed, case-insensitive), read at every call', () => {
      process.env.MEMORY_SCOPE_ENFORCEMENT = ' OFF ';
      expect(getMemoryScopeEnforcement()).toBe('off');
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'On';
      expect(getMemoryScopeEnforcement()).toBe('on');
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'log';
      expect(getMemoryScopeEnforcement()).toBe('log');
    });

    it('an invalid or unknown value means on, with ONE fixed warning that never echoes the value', () => {
      const spy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      resetMemoryScopeEnforcementWarning();
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'loog-secret';
      expect(getMemoryScopeEnforcement()).toBe('on');
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'true';
      expect(getMemoryScopeEnforcement()).toBe('on');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0])).not.toContain('loog-secret');
    });

    it('an unknown value enforces in the guard (fail closed)', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'enabled';
      setCell('missing');
      const route = routes.find((r) => r.key === 'POST /api/memories/save')!;
      await expect(guard.canActivate(ctx(route, MemoriesController))).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('PAT and MCP follow the user group permission (free-form scopes are not consulted)', () => {
    const route = () => routes.find((r) => r.key === 'POST /api/memories/save')!;
    const pat = { userId: 'user-1', tenantId: 'tenant-1', scopes: ['memories:update', '*'], authMethod: 'pat' };
    const mcp = { userId: 'user-1', tenantId: 'tenant-1', scopes: ['memories:update'], isMcpDelegation: true };

    it.each([['PAT', pat], ['MCP delegation', mcp]])('%s of a user whose group lacks the scope: denied on, logged in log', async (_n, user) => {
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'on';
      setCell('denied');
      await expect(guard.canActivate(ctx(route(), MemoriesController, user))).rejects.toBeInstanceOf(ForbiddenException);
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'log';
      await expect(guard.canActivate(ctx(route(), MemoriesController, user))).resolves.toBe(true);
      expect(warnLog).toHaveBeenCalledTimes(1);
    });

    it.each([['PAT', pat], ['MCP delegation', mcp]])('%s with a narrow free-form scope passes when the group grants it', async (_n, user) => {
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'on';
      setCell('granted');
      await expect(guard.canActivate(ctx(route(), MemoriesController, { ...user, scopes: [] }))).resolves.toBe(true);
    });
  });

  describe('edges', () => {
    const route = () => routes.find((r) => r.key === 'GET /api/memories/:id')!;

    it('a handler with no declared scope: on denies, log passes and logs, off passes', async () => {
      const orphan = { handler: function undeclared() {} };
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'on';
      await expect(guard.canActivate(ctx(orphan, MemoriesController))).rejects.toBeInstanceOf(ForbiddenException);
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'log';
      await expect(guard.canActivate(ctx(orphan, MemoriesController))).resolves.toBe(true);
      expect(warnLog).toHaveBeenCalledTimes(1);
      expect(warnLog.mock.calls[0][1].data).toEqual({
        event: 'memory_scope.would_deny', route: 'undeclared', scope: 'memories:undeclared',
      });
    });

    it('a throwing logger never turns log mode into an outage', async () => {
      warnLog.mockImplementation(() => { throw new Error('logger down'); });
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'log';
      setCell('denied');
      await expect(guard.canActivate(ctx(route(), MemoriesController))).resolves.toBe(true);
    });

    it('permission resolution failure: on fails closed (503), log passes', async () => {
      permissions.hasPermission.mockRejectedValue(new Error('db down'));
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'on';
      await expect(guard.canActivate(ctx(route(), MemoriesController))).rejects.toBeInstanceOf(ServiceUnavailableException);
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'log';
      await expect(guard.canActivate(ctx(route(), MemoriesController))).resolves.toBe(true);
    });

    it('a request without user id: on denies, log passes silently', async () => {
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'on';
      await expect(guard.canActivate(ctx(route(), MemoriesController, {}))).rejects.toBeInstanceOf(ForbiddenException);
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'log';
      await expect(guard.canActivate(ctx(route(), MemoriesController, {}))).resolves.toBe(true);
      expect(permissions.hasPermission).not.toHaveBeenCalled();
    });

    it('the missing-row probe is scoped to the caller, tenant and the memories module only', async () => {
      process.env.MEMORY_SCOPE_ENFORCEMENT = 'log';
      setCell('missing');
      await guard.canActivate(ctx(route(), MemoriesController));
      expect(prisma.accessGroupPermission.count).toHaveBeenCalledWith({
        where: {
          module: 'memories',
          group: {
            tenant_users: {
              some: { user: { user_id: 'user-1', tenant_id: 'tenant-1', status: 'active' } },
            },
          },
        },
      });
    });
  });
});
