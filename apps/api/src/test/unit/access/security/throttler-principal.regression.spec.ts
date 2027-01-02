/**
 * ALY-192 throttler principal regression (BR-07, BR-10, AC-17, AC-18, AC-26, D-10, D-11, NFR-02, NFR-03).
 *
 * The app boots the production global guard list (APP_GLOBAL_GUARDS: McpDelegationGuard, UserThrottlerGuard)
 * with ThrottlerModule, the real AuthGuard, JwtService (throwaway ES256 key), PatService and the real
 * AuthController, under `trust proxy` set from a hop count (applyTrustProxy). Prisma, Supabase, AuthService
 * and McpDelegationService are mocked. Every test uses its own users and client IPs, so buckets never leak
 * between tests (the key also carries the route).
 */
import { Controller, Get, INestApplication, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import request from 'supertest';
import { appGlobalGuardProviders } from '../../../../app-global-guards.js';
import { AuthController } from '../../../../access/auth/auth.controller.js';
import { AuthService } from '../../../../access/auth/auth.service.js';
import { JwtService } from '../../../../access/jwt/jwt.service.js';
import { PatService } from '../../../../access/pat/pat.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { McpDelegationGuard } from '../../../../access/permissions/guards/mcp-delegation.guard.js';
import { McpDelegationService } from '../../../../access/permissions/mcp-delegation.service.js';
import { HookCredentialAuthService } from '../../../../access/hook-credentials/hook-credential-auth.service.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { clearAllUserContext } from '../../../../common/cache/user-context.cache.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { EDGE_AUTH_HEADER, EDGE_CLIENT_IP_HEADER, createEdgeProxyMiddleware } from '../../../../config/edge-proxy.js';
import { applyTrustProxy } from '../../../../config/trust-proxy.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';

const TENANT = '22222222-2222-4222-8222-222222222222';
const TEAM = '44444444-4444-4444-8444-444444444444';
// Throwaway fake credentials: never real ones.
const PAT_TOKEN = 'fnx_abcdef012345.throwaway-throttle-pat';
const PAT_HASH = createHash('sha256').update(PAT_TOKEN).digest('hex');
const MCP_SERVICE_TOKEN = 'mcp-service-throttle-throwaway';
/** The default throttler of this app: 2 requests per minute per key. */
const DEFAULT_LIMIT = 2;
/** Hop count of the app under test: the right-most X-Forwarded-For entry is the client. */
const HOPS = 1;
/** Throwaway fake edge secret (ALY-200); the harness mounts the edge middleware after trust proxy, as main.ts does. */
const EDGE_SECRET = `fake-edge-secret-${'e'.repeat(46)}`;

const settings: Record<string, string> = {
  API_JWT_PRIVATE_KEY: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  API_JWT_KID: 'test-api-jwt-kid',
  SKILL_DISTRIBUTION_EXECUTION_ISSUER: 'https://api.allye.test',
  SKILL_DISTRIBUTION_EXECUTION_KID: 'test-execution-key',
  SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};

/** A route behind AuthGuard and a route without it, both on the default limit. */
@Controller('rl')
class RateLimitProbeController {
  @Get('guarded')
  @UseGuards(AuthGuard)
  guarded() {
    return { ok: true };
  }

  @Get('open')
  open() {
    return { ok: true };
  }
}

/** Same path as the delegable GET /api/skills, so an MCP delegation reaches the throttler. */
@UseGuards(AuthGuard)
@Controller('skills')
class DelegableProbeController {
  @Get()
  list() {
    return { ok: true };
  }
}

let app: INestApplication;
let prisma: {
  authPat: { findFirst: jest.Mock; update: jest.Mock };
  user: { findUnique: jest.Mock; findFirst: jest.Mock };
};
let supabase: { validateSupabaseTokenAndGetAal: jest.Mock; listMfaFactors: jest.Mock };
let authService: Record<string, jest.Mock>;
let logWarn: jest.SpyInstance;
let patOwner = randomUUID();
let ipCounter = 0;
let edgeCounter = 0;

/** Identity loader row of any user id: active user, membership and tenant; the tenant does not require MFA. */
const userRow = (id: string) => ({
  id,
  email: `${id}@example.test`,
  name: 'User',
  status: 'active',
  tenant_users: [{
    id: `membership-${id}`,
    tenant_id: TENANT,
    status: 'active',
    tenant: { id: TENANT, name: 'Tenant', type: 'individual', status: 'active', mfa_required: false, plan: null },
  }],
  team_members: [{ team_id: TEAM, role: 'member', team: { id: TEAM, name: 'Team', prefix: 'TT', tenant_id: TENANT } }],
});

// These tests isolate the rule under test from the PAT scope rule, which has its own spec.
const savedPatScopeMode = process.env.PAT_SCOPE_MODE;
beforeAll(() => { process.env.PAT_SCOPE_MODE = 'log'; });
afterAll(() => {
  if (savedPatScopeMode === undefined) delete process.env.PAT_SCOPE_MODE;
  else process.env.PAT_SCOPE_MODE = savedPatScopeMode;
});

beforeAll(async () => {
  for (const method of ['logInfo', 'logDebug', 'logError', 'logOperationStart', 'logOperationEnd', 'logExternalCall'] as const) {
    jest.spyOn(LoggerService, method).mockImplementation();
  }
  logWarn = jest.spyOn(LoggerService, 'logWarn').mockImplementation();

  prisma = {
    authPat: {
      findFirst: jest.fn(async ({ where }: { where: { hash?: string } }) => (where?.hash === PAT_HASH ? { id: 'pat-1', user_id: patOwner, tenant_id: TENANT } : null)),
      update: jest.fn().mockResolvedValue({}),
    },
    user: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => userRow(where.id)),
      findFirst: jest.fn(async ({ where }: { where: { id: string } }) => userRow(where.id)),
    },
  };
  supabase = {
    validateSupabaseTokenAndGetAal: jest.fn(),
    listMfaFactors: jest.fn().mockResolvedValue({ factors: [] }),
  };
  authService = {
    changePassword: jest.fn().mockResolvedValue({ message: 'ok' }),
    createMfaSetupSession: jest.fn().mockResolvedValue({ ok: true }),
    disableMfa: jest.fn().mockResolvedValue({ message: 'ok' }),
  };
  const delegation = {
    isCandidate: (authorization: unknown) => authorization === `Bearer ${MCP_SERVICE_TOKEN}`,
    authenticateService: () => ({ clientId: 'mcp-service' }),
    // The grant id header carries the delegated user id in this harness.
    resolveVerified: jest.fn(async ({ grantId }: { grantId: string }) => ({
      userId: grantId, tenantId: TENANT, teamId: TEAM, teamIds: [TEAM], grantId,
      clientId: 'client-1', resource: 'https://mcp.allye.test', scopes: ['skills'], isMcpDelegation: true as const,
    })),
  };

  const moduleRef = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: DEFAULT_LIMIT }])],
    controllers: [AuthController, RateLimitProbeController, DelegableProbeController],
    providers: [
      ...appGlobalGuardProviders(),
      McpDelegationGuard,
      { provide: McpDelegationService, useValue: delegation },
      // ALY-193 D-10: HookCredentialGuard is in the global list; no request here carries an alyh_ bearer.
      { provide: HookCredentialAuthService, useValue: { authenticate: jest.fn(async () => { throw new Error('no hook credential in this suite'); }) } },
      AuthGuard,
      PatService,
      { provide: PlanLimitsService, useValue: { assertWithinLimit: jest.fn(), assertNotOver: jest.fn() } },
      JwtService,
      Reflector,
      { provide: AuthService, useValue: authService },
      { provide: ConfigService, useValue: { get: (key: string) => settings[key] } },
      { provide: PrismaService, useValue: prisma },
      { provide: SupabaseService, useValue: supabase },
    ],
  }).compile();

  const nest = moduleRef.createNestApplication<NestExpressApplication>();
  applyTrustProxy(nest, HOPS);
  nest.use(createEdgeProxyMiddleware({ secrets: [EDGE_SECRET], warn: () => undefined }));
  nest.setGlobalPrefix('api');
  app = nest;
  await app.init();
});

afterAll(async () => {
  await app.close();
  jest.restoreAllMocks();
});

beforeEach(() => {
  clearAllUserContext();
  patOwner = randomUUID();
  for (const mock of Object.values(authService)) mock.mockClear();
  logWarn.mockClear();
});

/** A fresh documentation-range client IP (TEST-NET-3), unique per call. */
const freshIp = () => {
  ipCounter += 1;
  return `203.0.113.${ipCounter}`;
};

/** A fresh public (non-documentation) Cloudflare-range client IP, unique per call. */
const freshEdgeIp = () => {
  edgeCounter += 1;
  return `104.16.${edgeCounter}.1`;
};

async function accessToken(userId: string): Promise<string> {
  return app.get(JwtService).sign({ sub: userId, email: `${userId}@example.test`, name: 'User', tenantId: TENANT });
}

const http = () => request(app.getHttpServer());
/** The Railway edge appends the address it saw, so with one hop the right-most entry is the client. */
const from = (req: request.Test, clientIp: string, spoofed?: string) =>
  req.set('X-Forwarded-For', spoofed ? `${spoofed}, ${clientIp}` : clientIp);

async function statuses(count: number, send: () => PromiseLike<{ status: number }>): Promise<number[]> {
  const result: number[] = [];
  for (let i = 0; i < count; i += 1) result.push((await send()).status);
  return result;
}

describe('AC-17: authenticated users are throttled per user, not per shared IP', () => {
  it('user B is not throttled by user A traffic from the same IP (real signed tokens)', async () => {
    const ip = freshIp();
    const tokenA = await accessToken(randomUUID());
    const tokenB = await accessToken(randomUUID());
    const call = (token: string) => () => from(http().get('/api/rl/guarded').set('Authorization', `Bearer ${token}`), ip);

    expect(await statuses(DEFAULT_LIMIT + 1, call(tokenA))).toEqual([200, 200, 429]);
    expect(await statuses(DEFAULT_LIMIT, call(tokenB))).toEqual([200, 200]);
  });

  it('one user keeps one bucket across client IPs', async () => {
    const token = await accessToken(randomUUID());
    const call = () => from(http().get('/api/rl/guarded').set('Authorization', `Bearer ${token}`), freshIp());

    expect(await statuses(DEFAULT_LIMIT + 1, call)).toEqual([200, 200, 429]);
  });

  it('an MCP delegation is keyed by its user id', async () => {
    const ip = freshIp();
    const delegated = (userId: string) => () =>
      from(http().get('/api/skills'), ip)
        .set('Authorization', `Bearer ${MCP_SERVICE_TOKEN}`)
        .set('X-Allye-Grant-Id', userId)
        .set('X-Allye-Mcp-Resource', 'https://mcp.allye.test');

    expect(await statuses(DEFAULT_LIMIT + 1, delegated(randomUUID()))).toEqual([200, 200, 429]);
    expect(await statuses(DEFAULT_LIMIT, delegated(randomUUID()))).toEqual([200, 200]);
  });
});

describe('AC-18: every other request is keyed by req.ip under TRUST_PROXY_HOPS', () => {
  it('never uses the client-supplied left-most X-Forwarded-For entry', async () => {
    const ip = freshIp();
    let spoof = 0;
    const call = () => {
      spoof += 1;
      return from(http().get('/api/rl/open'), ip, `198.51.100.${spoof}`);
    };

    expect(await statuses(DEFAULT_LIMIT + 1, call)).toEqual([200, 200, 429]);
    expect((await from(http().get('/api/rl/open'), freshIp(), '198.51.100.1')).status).toBe(200);
  });

  it('keys IPv6 clients by their /64', async () => {
    const call = (address: string) => () => from(http().get('/api/rl/open'), address);

    expect(await statuses(1, call('2001:db8:aa:1::1'))).toEqual([200]);
    expect(await statuses(1, call('2001:db8:aa:1:ffff:1:2:3'))).toEqual([200]);
    expect(await statuses(1, call('2001:0db8:00aa:0001::9'))).toEqual([429]);
    expect(await statuses(1, call('2001:db8:aa:2::1'))).toEqual([200]);
  });

  it('keys an IPv4-mapped IPv6 address as its IPv4 address', async () => {
    const ip = freshIp();

    expect((await from(http().get('/api/rl/open'), ip)).status).toBe(200);
    expect((await from(http().get('/api/rl/open'), `::ffff:${ip}`)).status).toBe(200);
    expect((await from(http().get('/api/rl/open'), ip)).status).toBe(429);
  });

  it.each([
    ['a token in ?token=', (token: string) => `/api/rl/guarded?token=${token}`, () => ({})],
    ['a PAT', () => '/api/rl/guarded', () => ({ Authorization: `Bearer ${PAT_TOKEN}` })],
    ['a bearer that does not verify', () => '/api/rl/guarded', () => ({ Authorization: 'Bearer not.a.token' })],
  ])('%s on an AuthGuard route is keyed by IP', async (_label, path, headers) => {
    const ip = freshIp();
    const call = async () => from(http().get(path(await accessToken(randomUUID()))).set(headers()), ip);
    const seen = await statuses(DEFAULT_LIMIT + 1, call);

    expect(seen[DEFAULT_LIMIT]).toBe(429);
    expect(seen.slice(0, DEFAULT_LIMIT)).not.toContain(429);
  });

  it('a verified token on a route without AuthGuard is keyed by IP', async () => {
    const ip = freshIp();
    const call = async () => from(http().get('/api/rl/open').set('Authorization', `Bearer ${await accessToken(randomUUID())}`), ip);

    expect(await statuses(DEFAULT_LIMIT + 1, call)).toEqual([200, 200, 429]);
  });
});

describe('NFR-02 and NFR-03: key derivation and the 429 log', () => {
  it('key derivation makes no Prisma or Supabase call', async () => {
    const ip = freshIp();
    const token = await accessToken(randomUUID());
    const call = () => from(http().get('/api/rl/guarded').set('Authorization', `Bearer ${token}`), ip);
    await statuses(DEFAULT_LIMIT, call);
    const doubles = [prisma.user.findFirst, prisma.user.findUnique, prisma.authPat.findFirst, supabase.listMfaFactors, supabase.validateSupabaseTokenAndGetAal];
    const before = doubles.map((double) => double.mock.calls.length);

    // Throttled before AuthGuard runs: the only work is the key derivation.
    expect((await call()).status).toBe(429);
    expect(doubles.map((double) => double.mock.calls.length)).toEqual(before);
  });

  it('logs the key kind only on 429', async () => {
    const ip = freshIp();
    const userId = randomUUID();
    const token = await accessToken(userId);
    await statuses(DEFAULT_LIMIT + 1, () => from(http().get('/api/rl/guarded').set('Authorization', `Bearer ${token}`), ip));
    const openIp = freshIp();
    await statuses(DEFAULT_LIMIT + 1, () => from(http().get('/api/rl/open'), openIp));

    const limited = logWarn.mock.calls.filter(([message]) => message === 'rate_limit.exceeded');
    expect(limited.map(([, context]) => context.data)).toEqual([
      { event: 'rate_limit.exceeded', keyKind: 'user' },
      { event: 'rate_limit.exceeded', keyKind: 'ip' },
    ]);
    const logged = JSON.stringify(logWarn.mock.calls);
    for (const secret of [token, userId, ip, openIp]) expect(logged).not.toContain(secret);
  });
});

describe('AC-26 / BR-10: password-verifying routes allow 5 requests per minute per user', () => {
  const routes = [
    ['POST /api/auth/mfa/setup-session', (token: string) => http().post('/api/auth/mfa/setup-session').set('Authorization', `Bearer ${token}`).send({ password: 'x' })],
    ['POST /api/auth/change-password', (token: string) => http().post('/api/auth/change-password').set('Authorization', `Bearer ${token}`).send({ currentPassword: 'x', newPassword: 'y' })],
    ['DELETE /api/auth/mfa/factor', (token: string) => http().delete('/api/auth/mfa/factor').set('Authorization', `Bearer ${token}`).send({ password: 'x' })],
  ] as const;

  it.each(routes)('the 6th request in a minute by one user on %s is 429 for that user only', async (_route, send) => {
    const ip = freshIp();
    const tokenA = await accessToken(randomUUID());
    const tokenB = await accessToken(randomUUID());

    const a = await statuses(6, () => from(send(tokenA), ip));
    expect(a.slice(0, 5)).not.toContain(429);
    expect(a[5]).toBe(429);
    expect((await from(send(tokenB), ip)).status).not.toBe(429);
  });

  it('a PAT on POST /auth/mfa/setup-session gets 403 INTERACTIVE_SESSION_REQUIRED and the password is never checked', async () => {
    const res = await from(
      http().post('/api/auth/mfa/setup-session').set('Authorization', `Bearer ${PAT_TOKEN}`).send({ password: 'x' }),
      freshIp(),
    );

    expect({ status: res.status, code: res.body.code, message: res.body.message }).toEqual({
      status: 403, code: 'INTERACTIVE_SESSION_REQUIRED', message: 'Step-up needs a signed-in web session.',
    });
    expect(authService.createMfaSetupSession).not.toHaveBeenCalled();
    const rejected = logWarn.mock.calls.filter(([message]) => message === 'auth.rejected');
    expect(rejected.map(([, context]) => context.data)).toEqual([
      { event: 'auth.rejected', reason: 'interactive_session_required', principal: 'pat', route: 'POST /api/auth/mfa/setup-session' },
    ]);
    expect(JSON.stringify(logWarn.mock.calls)).not.toContain(PAT_TOKEN);
  });

  it('a JWT session on POST /auth/mfa/setup-session is served', async () => {
    const userId = randomUUID();
    const res = await from(
      http().post('/api/auth/mfa/setup-session').set('Authorization', `Bearer ${await accessToken(userId)}`).send({ password: 'x' }),
      freshIp(),
    );

    expect(res.status).toBe(200);
    expect(authService.createMfaSetupSession).toHaveBeenCalledWith(expect.objectContaining({ userId, principal: 'jwt' }), 'x');
  });
});

describe('ALY-200 AC-01 / AC-02: the edge client IP decides the IP bucket only with a valid secret', () => {
  const edgeFrom = (hopsIp: string, headers: Record<string, string>) =>
    from(http().get('/api/rl/open'), hopsIp).set(headers);

  it('distinct valid CF addresses no longer collapse into the shared hops-resolved bucket', async () => {
    const shared = freshIp();
    const a = { [EDGE_AUTH_HEADER]: EDGE_SECRET, [EDGE_CLIENT_IP_HEADER]: freshEdgeIp() };
    const b = { [EDGE_AUTH_HEADER]: EDGE_SECRET, [EDGE_CLIENT_IP_HEADER]: freshEdgeIp() };

    expect(await statuses(DEFAULT_LIMIT + 1, () => edgeFrom(shared, a))).toEqual([200, 200, 429]);
    expect(await statuses(DEFAULT_LIMIT, () => edgeFrom(shared, b))).toEqual([200, 200]);
    // The shared hops address itself was never charged.
    expect((await from(http().get('/api/rl/open'), shared)).status).toBe(200);
  });

  it('a forged edge header with CF-Connecting-IP does not change the bucket', async () => {
    const shared = freshIp();
    const forged = () => edgeFrom(shared, {
      [EDGE_AUTH_HEADER]: `fake-edge-secret-${'f'.repeat(46)}`,
      [EDGE_CLIENT_IP_HEADER]: freshEdgeIp(),
    });

    expect(await statuses(1, () => from(http().get('/api/rl/open'), shared))).toEqual([200]);
    expect(await statuses(1, forged)).toEqual([200]);
    expect(await statuses(1, forged)).toEqual([429]);
  });

  it('CF-Connecting-IP without any edge header does not change the bucket', async () => {
    const shared = freshIp();
    const call = () => edgeFrom(shared, { [EDGE_CLIENT_IP_HEADER]: freshEdgeIp() });

    expect(await statuses(DEFAULT_LIMIT + 1, call)).toEqual([200, 200, 429]);
  });
});
