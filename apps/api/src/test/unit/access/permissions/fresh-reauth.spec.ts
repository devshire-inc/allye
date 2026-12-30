import { Controller, ExecutionContext, ForbiddenException, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { RequireFreshReauth } from '../../../../access/permissions/decorators/fresh-reauth.decorator.js';
import { FRESH_REAUTH_WINDOW_SECONDS, freshReauthRefusal, isFreshReauthRoute } from '../../../../access/permissions/fresh-reauth.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { JwtService } from '../../../../access/jwt/jwt.service.js';
import { PatService } from '../../../../access/pat/pat.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import * as userContextCache from '../../../../common/cache/user-context.cache.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

/** ALY-245.10 BR-01, D-99, AC-17: the pure rule takes the clock as an argument; no wall-clock reads there. */
const NOW_S = 1_800_000_000;
const NOW_MS = NOW_S * 1000;
const REFUSED = {
  reason: 'reauth_required',
  code: 'REAUTH_REQUIRED',
  message: 'Confirm your password or MFA code again to continue.',
};
const PRINCIPAL_REFUSED = { ...REFUSED, reason: 'reauth_principal_forbidden' };

describe('freshReauthRefusal', () => {
  it('pins the window at 300 seconds', () => {
    expect(FRESH_REAUTH_WINDOW_SECONDS).toBe(300);
  });

  it.each([
    ['just now', NOW_S],
    ['10 s old', NOW_S - 10],
    ['exactly 300 s old', NOW_S - 300],
  ])('passes a jwt principal whose auth_time is %s', (_l, authTime) => {
    expect(freshReauthRefusal('jwt', authTime, NOW_MS)).toBeNull();
  });

  it('refuses a jwt principal 301 s old', () => {
    expect(freshReauthRefusal('jwt', NOW_S - 301, NOW_MS)).toEqual(REFUSED);
  });

  it.each([
    ['one second in the future', NOW_S + 1],
    ['far in the future', NOW_S + 86_400],
    ['undefined', undefined],
    ['null', null],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a numeric string', String(NOW_S)],
    ['an object', {}],
  ])('fails closed on auth_time %s', (_l, authTime) => {
    expect(freshReauthRefusal('jwt', authTime, NOW_MS)).toEqual(REFUSED);
  });

  it.each(['pat', 'delegation', 'execution', 'hook', 'nope', undefined, null, 42])(
    'refuses principal %p even with a fresh auth_time',
    (principal) => {
      expect(freshReauthRefusal(principal, NOW_S, NOW_MS)).toEqual(PRINCIPAL_REFUSED);
    },
  );
});

@Controller('probe')
class ProbeController {
  @Post('guarded') @RequireFreshReauth() guarded() { return 1; }
  @Post('open') open() { return 1; }
}

@RequireFreshReauth()
@Controller('whole')
class WholeController {
  @Post() any() { return 1; }
}

describe('@RequireFreshReauth metadata', () => {
  it('is false without the decorator, true on a handler or a class', () => {
    expect(isFreshReauthRoute(ProbeController.prototype.open, ProbeController)).toBe(false);
    expect(isFreshReauthRoute(ProbeController.prototype.guarded, ProbeController)).toBe(true);
    expect(isFreshReauthRoute(WholeController.prototype.any, WholeController)).toBe(true);
  });
});

describe('AuthGuard fresh re-authentication (AC-17)', () => {
  let guard: AuthGuard;
  let jwtService: { verifyBearer: jest.Mock; verifySkillDistributionExecutionBearer: jest.Mock };
  let patService: { resolveBearer: jest.Mock };
  let prismaService: { user: { findFirst: jest.Mock } };
  let warnSpy: jest.SpyInstance;

  beforeEach(async () => {
    jwtService = { verifyBearer: jest.fn(), verifySkillDistributionExecutionBearer: jest.fn().mockResolvedValue(null) };
    patService = { resolveBearer: jest.fn().mockResolvedValue(null) };
    prismaService = {
      user: {
        findFirst: jest.fn().mockResolvedValue({
          status: 'active',
          tenant_users: [{ status: 'active', tenant: { id: 'tenant-1', status: 'active', mfa_required: false } }],
          team_members: [{ team_id: 'team-1', team: { tenant_id: 'tenant-1' } }],
        }),
      },
    };
    const module = await Test.createTestingModule({
      providers: [
        AuthGuard,
        { provide: JwtService, useValue: jwtService },
        { provide: PatService, useValue: patService },
        { provide: PrismaService, useValue: prismaService },
        { provide: SupabaseService, useValue: { listMfaFactors: jest.fn() } },
        { provide: Reflector, useValue: { getAllAndOverride: jest.fn() } },
      ],
    }).compile();
    guard = module.get(AuthGuard);
    userContextCache.clearAllUserContext();
    warnSpy = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
  });

  afterEach(() => warnSpy.mockRestore());

  const nowS = () => Math.floor(Date.now() / 1000);

  function ctx(handler: object, controller: Function, req: Record<string, unknown> = {}): ExecutionContext {
    const request = { headers: { authorization: 'Bearer jwt' }, rawHeaders: [], query: {}, method: 'POST', originalUrl: '/api/probe/guarded', ...req };
    return {
      switchToHttp: () => ({ getRequest: () => request }),
      getHandler: () => handler,
      getClass: () => controller,
    } as unknown as ExecutionContext;
  }

  const guarded = () => ctx(ProbeController.prototype.guarded, ProbeController);
  const reject = (c: ExecutionContext) => guard.canActivate(c).then(() => undefined, (e: unknown) => e as ForbiddenException);

  it('exposes authTime on req.user and passes a fresh jwt', async () => {
    const authTime = nowS() - 10;
    jwtService.verifyBearer.mockResolvedValue({ userId: 'u1', tenantId: 'tenant-1', exp: nowS() + 600, authTime });
    const c = guarded();
    await expect(guard.canActivate(c)).resolves.toBe(true);
    expect((c.switchToHttp().getRequest() as { user: { authTime: number } }).user.authTime).toBe(authTime);
  });

  it('refuses a stale jwt with 403 REAUTH_REQUIRED and logs without PII', async () => {
    jwtService.verifyBearer.mockResolvedValue({ userId: 'u1', tenantId: 'tenant-1', email: 'secret@example.com', exp: nowS() + 600, authTime: nowS() - 3600 });
    const error = await reject(guarded());
    expect(error?.getStatus()).toBe(403);
    expect(error?.getResponse()).toEqual({ code: 'REAUTH_REQUIRED', message: 'Confirm your password or MFA code again to continue.' });
    const rejection = warnSpy.mock.calls.find(([m]) => m === 'auth.rejected');
    expect(rejection?.[1]).toMatchObject({ data: { reason: 'reauth_required', principal: 'jwt' } });
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('secret@example.com');
  });

  it('refuses a jwt without auth_time (fail closed)', async () => {
    jwtService.verifyBearer.mockResolvedValue({ userId: 'u1', tenantId: 'tenant-1', exp: nowS() + 600 });
    expect((await reject(guarded()))?.getResponse()).toMatchObject({ code: 'REAUTH_REQUIRED' });
  });

  it('refuses a PAT with 403', async () => {
    process.env.PAT_SCOPE_MODE = 'log'; // the PAT scope rule has its own spec
    patService.resolveBearer.mockResolvedValue({ ownerId: 'u1', tenantId: 'tenant-1', teamIds: ['team-1'], patId: 'p1', scopes: [] });
    const error = await reject(guarded());
    delete process.env.PAT_SCOPE_MODE;
    expect(error?.getStatus()).toBe(403);
    expect(error?.getResponse()).toMatchObject({ code: 'REAUTH_REQUIRED' });
  });

  it('refuses a hook principal with 403', async () => {
    const error = await reject(
      ctx(ProbeController.prototype.guarded, ProbeController, {
        hookPrincipal: { credentialId: 'c1', userId: 'u1', tenantId: 't1', grantId: 'g', clientId: 'cl', scopes: [], expiresAt: new Date(), absoluteExpiresAt: new Date() },
      }),
    );
    expect(error?.getStatus()).toBe(403);
  });

  it('refuses an MCP delegation with 403', async () => {
    const error = await reject(
      ctx(ProbeController.prototype.guarded, ProbeController, {
        mcpDelegation: { isMcpDelegation: true, userId: 'u1', tenantId: 't1', teamIds: [], scopes: [] },
      }),
    );
    expect(error?.getStatus()).toBe(403);
  });

  it('leaves a route without the decorator unaffected, even with a stale jwt', async () => {
    jwtService.verifyBearer.mockResolvedValue({ userId: 'u1', tenantId: 'tenant-1', exp: nowS() + 600, authTime: nowS() - 86_400 });
    await expect(guard.canActivate(ctx(ProbeController.prototype.open, ProbeController))).resolves.toBe(true);
  });
});
