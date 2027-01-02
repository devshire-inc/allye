import 'reflect-metadata';
import type { ExecutionContext, HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppModule } from '../../../../../app.module.js';
import type { JwtService } from '../../../../../access/jwt/jwt.service.js';
import type { PatService } from '../../../../../access/pat/pat.service.js';
import { AuthGuard } from '../../../../../access/permissions/guards/auth.guard.js';
import { registeredRouteFor } from '../../../../../access/permissions/mcp-delegation-routes.js';
import { ReadOnlyCheck } from '../../../../../access/permissions/read-only-check.js';
import { ALLOWED_WHEN_READ_ONLY, DECIDED_ELSEWHERE, isRefusedWhenReadOnly, REFUSED_WHEN_READ_ONLY } from '../../../../../access/permissions/read-only-routes.js';
import type { SupabaseService } from '../../../../../access/supabase/supabase.service.js';
import * as userContextCache from '../../../../../common/cache/user-context.cache.js';
import { LoggerService } from '../../../../../common/logging/logger.service.js';
import type { PrismaService } from '../../../../../database/prisma.service.js';
import { collectControllers, handlersOf } from '../../../../support/route-census.js';

/** ALY-380 AC-08, AC-10, D-18, D-40, D-54, NFR-02: the real guard with every route of the API, for each kind of credential. */
describe('AuthGuard and a read-only organization', () => {
  const ORG = 'org-1';
  const routes = new Map<string, { getClass: () => unknown; getHandler: () => unknown }>();
  for (const controller of collectControllers(AppModule)) {
    for (const { fn } of handlersOf(controller)) {
      const target = { getClass: () => controller, getHandler: () => fn };
      const route = registeredRouteFor(target as unknown as ExecutionContext);
      if (route) routes.set(`${route.method} ${route.route}`, target);
    }
  }
  const findUnique = jest.fn();
  const day = 24 * 3_600_000;
  const ended = () => ({ plan: 'team', read_only_at: new Date(Date.now() - day), checked_at: new Date(Date.now() - 2 * day), reason: 'payment_failed' });
  const savedEnv = { ...process.env };

  const prisma = { organizationEntitlement: { findUnique } } as unknown as PrismaService;
  const build = (settings: { enforceReadOnly: boolean } | null = { enforceReadOnly: true }) => {
    const jwt = {
      verifySkillDistributionExecutionBearer: async (header: string) => (header === 'Bearer execution' ? { actor: 'u' } : null),
      verifyBearer: async () => ({ userId: 'u', tenantId: ORG, authTime: 1 }),
    } as unknown as JwtService;
    const pats = { resolveBearer: async (header: string) => (header === 'Bearer pat_1' ? { ownerId: 'u', tenantId: ORG, teamIds: [], patId: 'p', scopes: [], scopeState: 'scoped' } : null) } as unknown as PatService;
    const guard = new AuthGuard(jwt, pats, prisma, {} as SupabaseService, new Reflector(), new ReadOnlyCheck(prisma, settings));
    jest.spyOn(guard as unknown as { resolveJwtContext: () => Promise<unknown> }, 'resolveJwtContext').mockResolvedValue({ userId: 'u', tenantId: ORG, teamIds: [], tenantMfaRequired: false, anyTenantMfaRequired: true });
    return guard;
  };
  const CALLERS: Record<string, () => Record<string, unknown>> = {
    session: () => ({ headers: { authorization: 'Bearer jwt' } }),
    'access token': () => ({ headers: { authorization: 'Bearer pat_1' } }),
    agent: () => ({ headers: {}, mcpDelegation: { isMcpDelegation: true, userId: 'u', tenantId: ORG, teamIds: [] } }),
    device: () => ({ headers: {}, hookPrincipal: { userId: 'u', tenantId: ORG, credentialId: 'c', scopes: [] } }),
  };
  /** `null` when the guard lets the request pass. */
  const ask = async (guard: AuthGuard, key: string, caller: Record<string, unknown>, body: unknown = {}): Promise<HttpException | null> => {
    const target = routes.get(key);
    if (!target) throw new Error(`no route ${key}`);
    const request = { method: key.split(' ')[0], url: key.split(' ')[1], originalUrl: key.split(' ')[1], query: {}, body, ...caller };
    const context = { ...target, switchToHttp: () => ({ getRequest: () => request }) } as unknown as ExecutionContext;
    return guard.canActivate(context).then(() => null, (error: HttpException) => error);
  };
  const codeOf = (error: HttpException | null) => error && [error.getStatus(), (error.getResponse() as { code?: string }).code];

  beforeEach(() => {
    process.env.PAT_SCOPE_MODE = 'log';
    process.env.FRONTEND_URL = 'https://app.example.test/hq/';
    userContextCache.clearAllUserContext();
    for (const level of ['logInfo', 'logWarn', 'logError'] as const) jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
    findUnique.mockReset().mockImplementation(async () => ended());
  });
  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...savedEnv };
  });

  it.each(Object.keys(CALLERS))('refuses every write of the refused list for a %s, with one read each', async (name) => {
    const guard = build();
    const passed: string[] = [];
    for (const key of REFUSED_WHEN_READ_ONLY) if (codeOf(await ask(guard, key, CALLERS[name]()))?.[1] !== 'ORGANIZATION_READ_ONLY') passed.push(key);
    expect(passed).toEqual([]);
    expect(findUnique).toHaveBeenCalledTimes(REFUSED_WHEN_READ_ONLY.size);
    expect(findUnique.mock.calls[0][0].where).toEqual({ tenant_id: ORG });
  });

  it.each(Object.keys(CALLERS))('reads nothing for a %s on a GET, an allowed write or one that is decided elsewhere', async (name) => {
    const guard = build();
    const open = [...routes.keys()].filter((key) => key.startsWith('GET ') || ALLOWED_WHEN_READ_ONLY.has(key) || Object.hasOwn(DECIDED_ELSEWHERE, key));
    expect(open.length).toBeGreaterThan(150);
    for (const key of open) expect([key, codeOf(await ask(guard, key, CALLERS[name](), { status: 'inactive' }))?.[1]]).not.toEqual([key, 'ORGANIZATION_READ_ONLY']);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('says why, since when and where to fix it', async () => {
    const row = ended();
    findUnique.mockResolvedValue(row);
    const body = (await ask(build(), 'POST /api/tasks', CALLERS.session()))?.getResponse();
    const fixUrl = 'https://app.example.test/hq/settings?tab=plan';
    expect(body).toEqual({
      code: 'ORGANIZATION_READ_ONLY',
      message: `This organization is read-only because a payment failed. Nothing was saved. A person who manages the organization can fix this at ${fixUrl}`,
      details: { reason: 'payment_failed', since: row.read_only_at.toISOString(), fixUrl },
    });
  });

  it('follows the clock: writes work until the end of the grace, and after a statement without one', async () => {
    const guard = build();
    const at = (row: object | null) => {
      findUnique.mockResolvedValue(row);
      return ask(guard, 'POST /api/tasks', CALLERS.session());
    };
    expect(await at({ ...ended(), read_only_at: new Date(Date.now() + 60_000) })).toBeNull();
    expect(codeOf(await at({ ...ended(), reason: 'cancelled' }))).toEqual([403, 'ORGANIZATION_READ_ONLY']);
    expect(await at({ ...ended(), read_only_at: null })).toBeNull();
    expect(await at({ ...ended(), plan: 'none' })).toBeNull();
    expect(await at({ ...ended(), checked_at: new Date(Date.now() - 4 * day) })).toBeNull(); // too old to lock anybody
    expect(await at(null)).toBeNull();
  });

  it.each([['inactive', true], ['suspended', true], ['active', false], ['invited', false], ['Inactive', false], [['inactive'], false], [undefined, false]])('a change of status to %j passes: %s', async (status, passes) => {
    const error = await ask(build(), 'PATCH /api/users/:id/status', CALLERS.session(), { status });
    expect(codeOf(error)?.[1] === 'ORGANIZATION_READ_ONLY').toBe(!passes);
  });

  it('answers 503 and not 401 when the state cannot be read', async () => {
    findUnique.mockRejectedValue(new Error('database down'));
    expect(codeOf(await ask(build(), 'POST /api/tasks', CALLERS.session()))).toEqual([503, 'AUTH_UNAVAILABLE']);
  });

  it('a known caller without an organization gets 401 on a refused route, and can finish what runs', async () => {
    const nobody = { headers: {}, mcpDelegation: { isMcpDelegation: true, userId: 'u', tenantId: null, teamIds: [] } };
    expect((await ask(build(), 'POST /api/tasks', nobody))?.getStatus()).toBe(401);
    expect(await ask(build(), 'POST /api/skills/:id/distributions/:distributionId/complete', { headers: { authorization: 'Bearer execution' } })).toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it.each([null, { enforceReadOnly: false }])('with the settings %j refuses nobody and reads nothing', async (settings) => {
    expect(await ask(build(settings), 'POST /api/tasks', CALLERS.session())).toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('logs the start once for each end of a grace', async () => {
    const guard = build();
    const row = ended();
    findUnique.mockResolvedValue(row);
    await ask(guard, 'POST /api/tasks', CALLERS.session());
    await ask(guard, 'POST /api/specs', CALLERS.agent());
    findUnique.mockResolvedValue({ ...row, read_only_at: new Date(row.read_only_at.getTime() + 1000) });
    await ask(guard, 'POST /api/tasks', CALLERS.session());
    expect((LoggerService.logInfo as jest.Mock).mock.calls.filter(([event]) => event === 'organization.read_only_started')).toHaveLength(2);
  });

  it('refuses a write route that is on no list, or that it cannot name', () => {
    expect(isRefusedWhenReadOnly({ method: 'POST', route: '/api/brand-new' }, 'POST', {})).toBe(true);
    expect(isRefusedWhenReadOnly(null, 'PUT', {})).toBe(true);
    expect([isRefusedWhenReadOnly(null, 'HEAD', {}), isRefusedWhenReadOnly(null, 'GET', {})]).toEqual([false, false]);
  });
});
