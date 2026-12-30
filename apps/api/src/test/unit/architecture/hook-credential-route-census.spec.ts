import 'reflect-metadata';
import { ExecutionContext, HttpException, RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, MODULE_METADATA } from '@nestjs/common/constants';
import { APP_GUARD } from '@nestjs/core';
import { randomBytes } from 'node:crypto';
import { AppModule } from '../../../app.module.js';
import { APP_GLOBAL_GUARDS } from '../../../app-global-guards.js';
import { HookCredentialAuthService } from '../../../access/hook-credentials/hook-credential-auth.service.js';
import { HOOK_CREDENTIAL_ROUTES } from '../../../access/hook-credentials/hook-credential-routes.js';
import { HOOK_CREDENTIAL_SCOPES } from '../../../access/hook-credentials/hook-token.js';
import { HookCredentialAuthRepository } from '../../../access/hook-credentials/infrastructure/hook-credential-auth.repository.js';
import { REQUIRE_SUDO_KEY } from '../../../access/permissions/decorators/sudo.decorator.js';
import { AuthGuard } from '../../../access/permissions/guards/auth.guard.js';
import { HookCredentialGuard } from '../../../access/permissions/guards/hook-credential.guard.js';
import { HookOnlyGuard } from '../../../modules/agent-runs/hook-only.guard.js';
import { McpDelegationGuard } from '../../../access/permissions/guards/mcp-delegation.guard.js';
import type { McpDelegationService } from '../../../access/permissions/mcp-delegation.service.js';
import { isMcpDelegationRouteAllowed, registeredRouteFor } from '../../../access/permissions/mcp-delegation-routes.js';
import { UserThrottlerGuard } from '../../../common/security/user-throttler.guard.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import type { PrismaService } from '../../../database/prisma.service.js';
import { collectControllers, handlersOf as sharedHandlersOf } from '../../support/route-census.js';

/**
 * ALY-193 AC-08 (and the route collection that drives AC-07, NFR-01): the hook credential route census. Walks
 * the controllers registered in AppModule (static imports, dynamic modules, forwardRef) and every handler through
 * the prototype chain (same walk as the ALY-192 sudo census), pins the hook route allowlist, its handler and
 * guards, the global guard list and the MCP delegation entries of the pairing routes, then runs the real
 * HookCredentialGuard on every registered handler with a Prisma double that throws on any access.
 */
/** Handler functions of a controller, own and inherited (first definition wins, as at runtime). */
const handlersOf = (ctrl: Function): Function[] => sharedHandlersOf(ctrl).map((h) => h.fn);

interface RoutedHandler {
  key: string;
  /** The HTTP method the handler is registered for (RequestMethod name: GET, HEAD, ALL, ...). */
  httpMethod: string;
  ctrl: Function;
  handler: Function;
}

const controllers = collectControllers(AppModule);
/** Every handler that carries route metadata (a reachable endpoint), with its METHOD /api/<path> key. */
const routedHandlers: RoutedHandler[] = controllers.flatMap((ctrl) =>
  handlersOf(ctrl)
    .filter((handler) => Reflect.getMetadata(METHOD_METADATA, handler) !== undefined)
    .map((handler) => {
      const route = registeredRouteFor({ getClass: () => ctrl, getHandler: () => handler } as unknown as ExecutionContext);
      const httpMethod = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod];
      return { key: route ? `${route.method} ${route.route}` : `UNROUTED ${httpMethod} ${ctrl.name}.${handler.name}`, httpMethod, ctrl, handler };
    }),
);
const keyOf = (r: RoutedHandler) => r.key;
const effectiveGuards = ({ ctrl, handler }: RoutedHandler): unknown[] => [
  ...(Reflect.getMetadata(GUARDS_METADATA, ctrl) ?? []),
  ...(Reflect.getMetadata(GUARDS_METADATA, handler) ?? []),
];

/** Prisma double that fails on any access: the census proves AC-07 decides from the registered route alone. */
const prismaAccesses: string[] = [];
const failingPrisma = new Proxy({}, {
  get(_target, prop) {
    if (prop === 'then') return undefined;
    prismaAccesses.push(String(prop));
    throw new Error(`unexpected prisma.${String(prop)} on a route-forbidden request`);
  },
}) as unknown as PrismaService;
const guard = new HookCredentialGuard(
  new HookCredentialAuthService(new HookCredentialAuthRepository(failingPrisma), { now: () => new Date('2026-10-22T12:00:00.000Z') }),
);
const hookToken = () => `alyh_${randomBytes(32).toString('base64url')}`;

async function guardOutcome(target: RoutedHandler, method: string, authorization: string): Promise<string> {
  const req = { method, headers: { authorization }, rawHeaders: ['Authorization', authorization], query: {} };
  const context = {
    switchToHttp: () => ({ getRequest: () => req }),
    getClass: () => target.ctrl,
    getHandler: () => target.handler,
  } as unknown as ExecutionContext;
  try {
    await guard.canActivate(context);
    return 'passed';
  } catch (error) {
    if (!(error instanceof HttpException)) return `threw ${(error as Error).message}`;
    return `${error.getStatus()} ${(error.getResponse() as { code?: string }).code}`;
  }
}

describe('Hook credential route census (ALY-193 AC-07, AC-08)', () => {
  beforeAll(() => {
    jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
  });

  afterAll(() => jest.restoreAllMocks());

  it('reflects the real controller graph (guards the walk itself)', () => {
    expect(controllers.length).toBeGreaterThan(20);
    expect(routedHandlers.length).toBeGreaterThan(100);
    expect(routedHandlers.map(keyOf)).toContain('POST /api/hook-pairings');
  });

  it('pins the allowlist to exactly the preferences read and the agent runs ingest (ALY-201 D-02, AC-07)', () => {
    expect({ ...HOOK_CREDENTIAL_ROUTES }).toEqual({
      'GET /api/memories/preferences': 'memories:preferences:read',
      'POST /api/agent-runs/events': 'agent_runs:write',
      'POST /api/live/requests': 'agent_runs:write',
      'POST /api/live/requests/:id/ack': 'agent_runs:write',
      'POST /api/live/requests/:id/cancel': 'agent_runs:write',
      'GET /api/live/requests/:id/wait': 'agent_runs:write',
    });
    expect(HOOK_CREDENTIAL_SCOPES).toContain('agent_runs:write');
    // Negative pin: no OTHER entry names agent_runs:write (ALY-268.3 adds the Live request open).
    const withWrite = Object.entries(HOOK_CREDENTIAL_ROUTES).filter(([, scope]) => scope === 'agent_runs:write').map(([key]) => key);
    expect(withWrite).toEqual(['POST /api/agent-runs/events', 'POST /api/live/requests', 'POST /api/live/requests/:id/ack', 'POST /api/live/requests/:id/cancel', 'GET /api/live/requests/:id/wait']);
  });

  it('matches every allowlist entry to exactly one registered handler, AuthGuard first, without sudo metadata', () => {
    for (const key of Object.keys(HOOK_CREDENTIAL_ROUTES)) {
      const matches = routedHandlers.filter((r) => r.key === key);
      expect({ key, matches: matches.length }).toEqual({ key, matches: 1 });
      const [match] = matches;
      expect(effectiveGuards(match)[0]).toBe(AuthGuard);
      expect(Reflect.getMetadata(REQUIRE_SUDO_KEY, match.handler)).toBeFalsy();
      expect(Reflect.getMetadata(REQUIRE_SUDO_KEY, match.ctrl)).toBeFalsy();
    }
  });

  it('exports [McpDelegationGuard, HookCredentialGuard, UserThrottlerGuard] and AppModule registers exactly that list', () => {
    const providers = (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AppModule) ?? []) as Array<Record<string, unknown>>;
    const appGuards = providers
      .filter((p) => typeof p === 'object' && p.provide === APP_GUARD)
      .map((p) => p.useExisting ?? p.useClass ?? p.useValue ?? p.useFactory);
    expect(APP_GLOBAL_GUARDS).toEqual([McpDelegationGuard, HookCredentialGuard, UserThrottlerGuard]);
    expect(appGuards).toEqual([...APP_GLOBAL_GUARDS]);
  });

  it('delegates POST /api/hook-pairings through MCP and never the exchange or the device routes', () => {
    expect(isMcpDelegationRouteAllowed({ method: 'POST', route: '/api/hook-pairings' })).toBe(true);
    const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
    const paths = ['/api/hook-pairings/exchange', '/api/hook-credentials', '/api/hook-credentials/:id'];
    const delegated = methods.flatMap((method) => paths.filter((route) => isMcpDelegationRouteAllowed({ method, route })).map((route) => `${method} ${route}`));
    expect(delegated).toEqual([]);
    const registeredDelegated = routedHandlers
      .map(keyOf)
      .filter((key) => /^\S+ \/api\/(hook-credentials|hook-pairings\/exchange)(\/|$)/.test(key))
      .filter((key) => {
        const [method, route] = key.split(' ');
        return isMcpDelegationRouteAllowed({ method, route });
      });
    expect(registeredDelegated).toEqual([]);
  });

  it('answers 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN on every non-allowlisted handler with no database access (AC-07, NFR-01)', async () => {
    const outside = routedHandlers.filter((r) => !Object.prototype.hasOwnProperty.call(HOOK_CREDENTIAL_ROUTES, r.key));
    expect(outside.length).toBe(routedHandlers.length - Object.keys(HOOK_CREDENTIAL_ROUTES).length);
    const required = [
      'POST /api/hook-pairings',
      'POST /api/hook-pairings/exchange',
      'POST /api/auth/pat',
      'DELETE /api/memories/:id',
      'GET /api/memories/stats',
    ];
    for (const key of required) expect(outside.map(keyOf)).toContain(key);

    const unexpected: string[] = [];
    for (const target of outside) {
      for (const authorization of [`Bearer ${hookToken()}`, `Bearer  ${hookToken()}`, `bearer ${hookToken()} `]) {
        const method = target.httpMethod === 'ALL' ? 'GET' : target.httpMethod;
        const outcome = await guardOutcome(target, method, authorization);
        if (outcome !== '403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN') unexpected.push(`${target.key}: ${outcome}`);
      }
    }
    expect(unexpected).toEqual([]);
    expect(prismaAccesses).toEqual([]);
  });

  it('answers 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN to every other method on the allowlisted handler, HEAD included', async () => {
    const [allowlisted] = routedHandlers.filter((r) => r.key === 'GET /api/memories/preferences');
    const outcomes = await Promise.all(
      ['HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'].map(async (method) => `${method} ${await guardOutcome(allowlisted, method, `Bearer ${hookToken()}`)}`),
    );
    expect(outcomes).toEqual([
      'HEAD 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN',
      'OPTIONS 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN',
      'POST 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN',
      'PUT 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN',
      'PATCH 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN',
      'DELETE 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN',
    ]);
    expect(prismaAccesses).toEqual([]);
  });

  it('registers the device routes behind AuthGuard, without sudo, outside both allowlists, and refuses an alyh_ bearer there (ALY-193.6 BR-09, D-06, D-15, D-22)', async () => {
    const deviceKeys = ['GET /api/hook-credentials', 'DELETE /api/hook-credentials/:id'];
    for (const key of deviceKeys) {
      const matches = routedHandlers.filter((r) => r.key === key);
      expect({ key, matches: matches.length }).toEqual({ key, matches: 1 });
      const [target] = matches;
      expect(effectiveGuards(target)[0]).toBe(AuthGuard);
      expect(Reflect.getMetadata(REQUIRE_SUDO_KEY, target.handler)).toBeFalsy();
      expect(Reflect.getMetadata(REQUIRE_SUDO_KEY, target.ctrl)).toBeFalsy();
      expect(Object.prototype.hasOwnProperty.call(HOOK_CREDENTIAL_ROUTES, key)).toBe(false);
      const [method, route] = key.split(' ');
      expect(isMcpDelegationRouteAllowed({ method, route })).toBe(false);
      await expect(guardOutcome(target, method, `Bearer ${hookToken()}`)).resolves.toBe('403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN');
    }
    expect(routedHandlers.map(keyOf).filter((key) => /^\S+ \/api\/hook-credentials(\/|$)/.test(key)).sort()).toEqual([...deviceKeys].sort());
    expect(prismaAccesses).toEqual([]);
  });

  it('registers the agent runs ingest behind AuthGuard then HookOnlyGuard, hook-only, not public, not MCP-delegated (ALY-201 D-10, AC-07)', async () => {
    const key = 'POST /api/agent-runs/events';
    const matches = routedHandlers.filter((r) => r.key === key);
    expect({ key, matches: matches.length }).toEqual({ key, matches: 1 });
    const [target] = matches;
    const guards = effectiveGuards(target);
    expect(guards[0]).toBe(AuthGuard);
    expect(guards).toContain(HookOnlyGuard);
    expect(guards.indexOf(HookOnlyGuard)).toBeGreaterThan(0);
    expect(Reflect.getMetadata(REQUIRE_SUDO_KEY, target.handler)).toBeFalsy();
    expect(Reflect.getMetadata(REQUIRE_SUDO_KEY, target.ctrl)).toBeFalsy();
    // No @Public-style metadata (the codebase has no such decorator; assert no key hints at one) and no audit capture.
    for (const owner of [target.handler, target.ctrl] as object[]) {
      expect(Reflect.getMetadataKeys(owner).filter((k) => /public|auditable/i.test(String(k)))).toEqual([]);
    }
    expect(HOOK_CREDENTIAL_ROUTES[key]).toBe('agent_runs:write');

    // MCP delegation: absent, so the global McpDelegationGuard answers 403 MCP_FORBIDDEN.
    expect(isMcpDelegationRouteAllowed({ method: 'POST', route: '/api/agent-runs/events' })).toBe(false);
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(isMcpDelegationRouteAllowed({ method, route: '/api/agent-runs/events' })).toBe(false);
    }

    // A JWT or PAT principal passes AuthGuard but is refused by HookOnlyGuard with HOOK_CREDENTIAL_REQUIRED.
    const only = new HookOnlyGuard();
    const contextFor = (user: Record<string, unknown>) => ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as unknown as ExecutionContext;
    for (const user of [{ userId: 'u', tenantId: 't', teamId: 'x', teamIds: ['x'] }, { userId: 'u', tenantId: 't', isPat: true }]) {
      try {
        only.canActivate(contextFor(user));
        throw new Error('expected a refusal');
      } catch (error) {
        expect((error as HttpException).getStatus()).toBe(403);
        expect(((error as HttpException).getResponse() as { code?: string }).code).toBe('HOOK_CREDENTIAL_REQUIRED');
      }
    }
    expect(only.canActivate(contextFor({ userId: 'u', tenantId: 't', principal: 'hook', isHookCredential: true }))).toBe(true);

    // The real hook guard lets the ingest through only for POST (any other method is route-forbidden).
    await expect(guardOutcome(target, 'GET', `Bearer ${hookToken()}`)).resolves.toBe('403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN');
    // A real MCP delegation call on the registered ingest handler: the real McpDelegationGuard answers 403 MCP_FORBIDDEN.
    const resolveVerified = jest.fn();
    const delegation = {
      isCandidate: () => true,
      authenticateService: () => ({ clientId: 'svc' }),
      resolveVerified,
    } as unknown as McpDelegationService;
    const mcpRequest = {
      method: 'POST',
      headers: { authorization: 'Bearer service', 'x-allye-grant-id': 'grant-1', 'x-allye-mcp-resource': 'https://mcp.example.test/mcp' },
      rawHeaders: ['authorization', 'Bearer service'],
      query: {},
    };
    const mcpContext = { switchToHttp: () => ({ getRequest: () => mcpRequest }), getClass: () => target.ctrl, getHandler: () => target.handler } as unknown as ExecutionContext;
    const mcpError = await new McpDelegationGuard(delegation).canActivate(mcpContext).then(() => null, (error: unknown) => error);
    expect(mcpError).toBeInstanceOf(HttpException);
    expect((mcpError as HttpException).getStatus()).toBe(403);
    expect(JSON.stringify((mcpError as HttpException).getResponse())).toContain('MCP_FORBIDDEN');
    expect(resolveVerified).not.toHaveBeenCalled();
    // No read endpoint of runs or history is registered anywhere.
    expect(routedHandlers.map(keyOf).filter((k) => /\/api\/agent-runs/.test(k))).toEqual([key]);
  });
});
