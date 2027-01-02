/**
 * ALY-192 sudo step-up regression (BR-01, AC-01, AC-02, AC-03, AC-25, D-01, D-02, D-03, D-15, D-16, NFR-03).
 *
 * The app boots the production global guard list (APP_GLOBAL_GUARDS: McpDelegationGuard, UserThrottlerGuard)
 * with ThrottlerModule, the real AuthGuard, JwtService (throwaway ES256 key), PatService, PermissionsGuard,
 * AuthenticationService and the real PatController; Prisma, Supabase and McpDelegationService are mocked.
 * Step-up runs inside AuthGuard: no route declares a step-up guard. Fixture rows carry user, membership and
 * tenant status 'active'. Date.now is pinned to a whole second so the boundaries are exact.
 */
import { Controller, Delete, ExecutionContext, ForbiddenException, HttpException, INestApplication, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { I18nService } from 'nestjs-i18n';
import { createHash, generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { APP_GLOBAL_GUARDS, appGlobalGuardProviders } from '../../../../app-global-guards.js';
import { AuthenticationService } from '../../../../access/auth/authentication.service.js';
import { JwtService } from '../../../../access/jwt/jwt.service.js';
import { PatController } from '../../../../access/pat/pat.controller.js';
import { PatService } from '../../../../access/pat/pat.service.js';
import { RequirePermissions } from '../../../../access/permissions/decorators/permissions.decorator.js';
import { RequireSudo } from '../../../../access/permissions/decorators/sudo.decorator.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { McpDelegationGuard } from '../../../../access/permissions/guards/mcp-delegation.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { McpDelegationService } from '../../../../access/permissions/mcp-delegation.service.js';
import { HookCredentialAuthService } from '../../../../access/hook-credentials/hook-credential-auth.service.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { PasskeyNoticeService } from '../../../../access/passkeys/passkey-notice.service.js';
import { MfaTicketService } from '../../../../access/auth-bridge/mfa-ticket.service.js';
import { AccountFailureLimiter } from '../../../../common/security/account-failure-limiter.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { clearAllUserContext } from '../../../../common/cache/user-context.cache.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { createMockI18nService } from '../../../mocks.js';

const USER = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';
const TENANT_B = '33333333-3333-4333-8333-333333333333';
const TEAM = '44444444-4444-4444-8444-444444444444';
// Throwaway fake credentials: never real ones.
const SUPABASE_TOKEN = 'header.eyJmYWtlIjoic3Vkby1zdGVwLXVwIn0.sig';
const PAT_TOKEN = 'fnx_abcdef012345.throwaway-pat-secret';
const PAT_HASH = createHash('sha256').update(PAT_TOKEN).digest('hex');
const MCP_SERVICE_TOKEN = 'mcp-service-throwaway';
const NOW_SECONDS = Math.floor(Date.now() / 1000);
const NOW_MS = NOW_SECONDS * 1000;
const TWO_HOURS = 2 * 3600;
const TWO_HOURS_MS = TWO_HOURS * 1000;

const settings: Record<string, string> = {
  // The rules behind the tokens are tested through the legacy bodies, which are off by default (ALY-368).
  AUTH_LEGACY_SUPABASE_TOKENS_ENABLED: 'true',
  API_JWT_PRIVATE_KEY: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  API_JWT_KID: 'test-api-jwt-kid',
  SKILL_DISTRIBUTION_EXECUTION_ISSUER: 'https://api.allye.test',
  SKILL_DISTRIBUTION_EXECUTION_KID: 'test-execution-key',
  SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};

/** Sudo probes guarded only by AuthGuard (plus PermissionsGuard where a permission is required). */
@UseGuards(AuthGuard)
@Controller('probe')
class SudoProbeController {
  handled = 0;
  permitted = 0;

  @Delete('sudo')
  @RequireSudo()
  sudo() {
    this.handled += 1;
    return { ok: true };
  }

  @Delete('permitted')
  @UseGuards(PermissionsGuard)
  @RequireSudo()
  @RequirePermissions({ module: 'probe', action: 'delete' })
  withPermission() {
    this.permitted += 1;
    return { ok: true };
  }
}

/** Same metadata as the real DELETE /api/skills/:id (the only delegation-exempt sudo route), plus a permission. */
@UseGuards(AuthGuard, PermissionsGuard)
@Controller('skills')
class SkillDeleteProbeController {
  handled = 0;

  @Delete(':id')
  @RequireSudo()
  @RequirePermissions({ module: 'skills', action: 'delete' })
  remove() {
    this.handled += 1;
    return { ok: true };
  }
}

let app: INestApplication;
let moduleRefGuard: AuthGuard;
let auth: AuthenticationService;
let probe: SudoProbeController;
let skills: SkillDeleteProbeController;
let pats: PatService;
let revoke: jest.SpyInstance;
let create: jest.SpyInstance;
let validateSupabaseTokenAndGetAal: jest.Mock;
let listMfaFactors: jest.Mock;
let sign: jest.SpyInstance;
let signRefreshToken: jest.SpyInstance;
let logWarn: jest.SpyInstance;
let dateNow: jest.SpyInstance;
let mfaRequired = true;
/** A second active membership (tenant B) when set; its tenant requires MFA when the value is true. */
let secondTenantMfa: boolean | undefined;
let grants: Array<{ module: string; action: string }> = [];

/** One row shape for the issuer (findUnique) and the identity loader (findFirst); every status is active. */
const userRow = () => ({
  id: USER,
  email: 'user@example.test',
  name: 'User',
  status: 'active',
  tenant_users: [
    {
      id: 'membership-1',
      tenant_id: TENANT,
      status: 'active',
      tenant: { id: TENANT, name: 'Tenant', type: 'individual', status: 'active', mfa_required: mfaRequired, plan: null },
    },
    ...(secondTenantMfa === undefined ? [] : [{
      id: 'membership-2',
      tenant_id: TENANT_B,
      status: 'active',
      tenant: { id: TENANT_B, name: 'Tenant B', type: 'individual', status: 'active', mfa_required: secondTenantMfa, plan: null },
    }]),
  ],
  team_members: [{ team_id: TEAM, role: 'member', team: { id: TEAM, name: 'Team', prefix: 'TT', tenant_id: TENANT } }],
});

const delegatedPrincipal = {
  userId: USER,
  tenantId: TENANT,
  teamId: TEAM,
  teamIds: [TEAM],
  grantId: 'grant-1',
  clientId: 'client-1',
  resource: 'https://mcp.allye.test',
  scopes: ['skills'],
  isMcpDelegation: true as const,
};

// These tests isolate the rule under test from the PAT scope rule, which has its own spec.
const savedPatScopeMode = process.env.PAT_SCOPE_MODE;
beforeAll(() => { process.env.PAT_SCOPE_MODE = 'log'; });
afterAll(() => {
  if (savedPatScopeMode === undefined) delete process.env.PAT_SCOPE_MODE;
  else process.env.PAT_SCOPE_MODE = savedPatScopeMode;
});

beforeAll(async () => {
  jest.spyOn(LoggerService, 'logInfo').mockImplementation();
  jest.spyOn(LoggerService, 'logDebug').mockImplementation();
  logWarn = jest.spyOn(LoggerService, 'logWarn').mockImplementation();
  jest.spyOn(LoggerService, 'logError').mockImplementation();
  jest.spyOn(LoggerService, 'logOperationStart').mockImplementation();
  jest.spyOn(LoggerService, 'logOperationEnd').mockImplementation();
  jest.spyOn(LoggerService, 'logExternalCall').mockImplementation();

  validateSupabaseTokenAndGetAal = jest.fn();
  listMfaFactors = jest.fn();
  const prisma = {
    authPat: {
      findFirst: jest.fn(async ({ where }: { where: { hash?: string } }) => (where?.hash === PAT_HASH ? { id: 'pat-1', user_id: USER, tenant_id: TENANT } : null)),
      update: jest.fn().mockResolvedValue({}),
    },
    user: {
      findUnique: jest.fn(async () => userRow()),
      findFirst: jest.fn(async () => userRow()),
    },
    accessGroupPermission: { findMany: jest.fn(async () => grants) },
  };
  const delegation = {
    isCandidate: (authorization: unknown) => authorization === `Bearer ${MCP_SERVICE_TOKEN}`,
    authenticateService: () => ({ clientId: 'mcp-service' }),
    resolveVerified: jest.fn(async () => ({ ...delegatedPrincipal })),
  };

  const moduleRef = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 10_000 }])],
    controllers: [PatController, SudoProbeController, SkillDeleteProbeController],
    providers: [
      ...appGlobalGuardProviders(),
      McpDelegationGuard,
      { provide: McpDelegationService, useValue: delegation },
      // ALY-193 D-10: HookCredentialGuard is in the global list; no request here carries an alyh_ bearer.
      { provide: HookCredentialAuthService, useValue: { authenticate: jest.fn(async () => { throw new Error('no hook credential in this suite'); }) } },
      AuthGuard,
      PermissionsGuard,
      PatService,
      { provide: PlanLimitsService, useValue: { assertWithinLimit: jest.fn(), assertNotOver: jest.fn() } },
      JwtService,
      AuthenticationService,
      Reflector,
      { provide: ConfigService, useValue: { get: (key: string) => settings[key] } },
      { provide: PrismaService, useValue: prisma },
      { provide: SupabaseService, useValue: { validateSupabaseTokenAndGetAal, listMfaFactors } },
      { provide: PermissionsService, useValue: { getPermissionsAsStrings: jest.fn().mockResolvedValue([]) } },
      { provide: MfaTicketService, useValue: {} },
      { provide: PasskeyNoticeService, useValue: { tell: jest.fn() } },
      { provide: AccountFailureLimiter, useValue: { isBlocked: () => false, recordFailure: jest.fn(), clear: jest.fn(), keyFor: () => 'acct:test' } },
      { provide: I18nService, useValue: createMockI18nService() },
    ],
  }).compile();

  app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  await app.init();
  auth = moduleRef.get(AuthenticationService);
  probe = moduleRef.get(SudoProbeController);
  skills = moduleRef.get(SkillDeleteProbeController);
  moduleRefGuard = moduleRef.get(AuthGuard);
  pats = moduleRef.get(PatService);
  const jwt = moduleRef.get(JwtService);
  sign = jest.spyOn(jwt, 'sign');
  signRefreshToken = jest.spyOn(jwt, 'signRefreshToken');
  revoke = jest.spyOn(pats, 'revoke').mockResolvedValue({ count: 1 } as never);
  create = jest.spyOn(pats, 'create').mockResolvedValue({ token: 'fnx_new.created' } as never);
});

afterAll(async () => {
  await app.close();
  jest.restoreAllMocks();
});

beforeEach(() => {
  clearAllUserContext();
  dateNow = jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
  mfaRequired = true;
  secondTenantMfa = undefined;
  grants = [];
  probe.handled = 0;
  probe.permitted = 0;
  skills.handled = 0;
  listMfaFactors.mockReset();
  listMfaFactors.mockResolvedValue({ factors: [{ factor_type: 'totp', status: 'verified' }] });
  for (const mock of [sign, signRefreshToken, revoke, create, logWarn]) mock.mockClear();
});

afterEach(() => dateNow.mockRestore());

const isoAgo = (ms: number) => new Date(NOW_MS - ms).toISOString();

/** An API access token of USER; `mfaVerifiedAt` undefined means the claim is absent. */
async function accessToken(mfaVerifiedAt?: string, tenantId: string = TENANT): Promise<string> {
  const jwt = app.get(JwtService);
  return jwt.sign({ sub: USER, email: 'user@example.test', name: 'User', tenantId, ...(mfaVerifiedAt !== undefined && { mfaVerifiedAt }) });
}

/** The factor lookup fails: a session without a valid second-factor proof is refused before step-up. */
const factorLookupFails = () => listMfaFactors.mockRejectedValue(new Error('supabase down'));

const http = () => request(app.getHttpServer());
const bearer = (token: string) => `Bearer ${token}`;

describe('a passkey feeds step-up (ALY-404 BR-05)', () => {
  const callSudoRoute = (token: string) => http().delete('/api/probe/sudo').set('Authorization', bearer(token));
  const caller = { principal: 'jwt', userId: USER, email: 'user@example.test', name: 'User', tenantId: TENANT, authTime: NOW_SECONDS - TWO_HOURS - 1, sessionStart: NOW_SECONDS - TWO_HOURS - 1 };

  it.each<[string, (provedAt: number) => Promise<unknown>]>([
    ['a sign-in', (provedAt) => auth.signInWithPasskey(USER, provedAt)],
    ['a confirmation', (provedAt) => auth.renewAfterPasskey(caller, provedAt)],
  ])('%s with one opens a sudo route for 2 hours', async (_what, prove) => {
    const { accessToken: fresh } = (await prove(NOW_SECONDS - TWO_HOURS)) as { accessToken: string };
    expect((await callSudoRoute(fresh)).status).toBe(200);
    clearAllUserContext();
    const { accessToken: old } = (await prove(NOW_SECONDS - TWO_HOURS - 1)) as { accessToken: string };
    const refused = await callSudoRoute(old);
    expect([refused.status, refused.body.code]).toEqual([403, 'SUDO_REQUIRED']);
    expect(probe.handled).toBe(1);
  });
});

describe('MFA completion evidence feeds step-up (ALY-192.7)', () => {
  const supabaseSaysTotpAt = (timestamp: number) =>
    validateSupabaseTokenAndGetAal.mockResolvedValue({
      userId: USER, email: 'user@example.test', aal: 'aal2', amr: [{ method: 'password', timestamp }, { method: 'totp', timestamp }],
    });

  async function completeMfa() {
    return (await auth.completeMfa(SUPABASE_TOKEN, { correlationId: 'corr-1' })) as { accessToken: string };
  }

  const callSudoRoute = (token: string) => http().delete('/api/probe/sudo').set('Authorization', bearer(token));

  it('answers 403 SUDO_REQUIRED on a sudo route for a token minted from a TOTP older than 2 hours', async () => {
    supabaseSaysTotpAt(NOW_SECONDS - TWO_HOURS - 1);
    const { accessToken: token } = await completeMfa();

    const res = await callSudoRoute(token);

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SUDO_REQUIRED');
    expect(probe.handled).toBe(0);
  });

  it('stamps mfaVerifiedAt with the TOTP time, so the sudo window counts from the real verification', async () => {
    supabaseSaysTotpAt(NOW_SECONDS - TWO_HOURS + 60);
    const { accessToken: token } = await completeMfa();

    const fresh = await callSudoRoute(token);
    expect(fresh.status).toBe(200);
    expect(probe.handled).toBe(1);

    dateNow.mockReturnValue(NOW_MS + 61_000);
    clearAllUserContext();
    const expired = await callSudoRoute(token);
    expect(expired.status).toBe(403);
    expect(expired.body.code).toBe('SUDO_REQUIRED');
    expect(probe.handled).toBe(1);
  });

  it('serves a sudo route for a token minted right after a fresh TOTP', async () => {
    supabaseSaysTotpAt(NOW_SECONDS - 5);
    const { accessToken: token } = await completeMfa();

    const res = await callSudoRoute(token);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(probe.handled).toBe(1);
  });

  it('does not take a TOTP entry 61 s in the future as evidence and issues nothing', async () => {
    supabaseSaysTotpAt(NOW_SECONDS + 61);

    const error = await completeMfa().then(() => undefined, (e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(401);
    expect(sign).not.toHaveBeenCalled();
    expect(signRefreshToken).not.toHaveBeenCalled();
  });
});

describe('Step-up runs inside AuthGuard behind the production global guard list (ALY-192.4)', () => {
  const revokePat = (authorization: string) => http().delete('/api/auth/pat/pat-9').set('Authorization', authorization);
  const createPat = (authorization: string) =>
    http().post('/api/auth/pat').set('Authorization', authorization).send({ name: 'Minted' });

  it('boots the exported global guard list (McpDelegationGuard, HookCredentialGuard, then UserThrottlerGuard)', () => {
    expect(APP_GLOBAL_GUARDS).toEqual([McpDelegationGuard, expect.any(Function), expect.any(Function)]);
    expect(APP_GLOBAL_GUARDS.map((guard) => guard.name).slice(1)).toEqual(['HookCredentialGuard', 'UserThrottlerGuard']);
  });

  describe('AC-01: a JWT of an MFA tenant without a valid mfaVerifiedAt never performs a sudo action', () => {
    it('real DELETE /auth/pat/:id without mfaVerifiedAt in an MFA tenant is refused', async () => {
      factorLookupFails();
      const res = await revokePat(bearer(await accessToken()));

      expect({ status: res.status, code: res.body.code, revokeCalled: revoke.mock.calls.length }).toEqual({
        status: 503, code: 'AUTH_UNAVAILABLE', revokeCalled: 0,
      });
    });

    it.each([
      ['unparseable', 'not-a-date'],
      ['61 s in the future', new Date(NOW_MS + 61_000).toISOString()],
      ['1 hour in the future', new Date(NOW_MS + 3_600_000).toISOString()],
    ])('refuses an %s mfaVerifiedAt as absent', async (_label, value) => {
      factorLookupFails();
      const res = await revokePat(bearer(await accessToken(value)));

      expect({ status: res.status, code: res.body.code, revokeCalled: revoke.mock.calls.length }).toEqual({
        status: 503, code: 'AUTH_UNAVAILABLE', revokeCalled: 0,
      });
    });

    it('boundary: 2 hours + 1 ms fails', async () => {
      const res = await revokePat(bearer(await accessToken(isoAgo(TWO_HOURS_MS + 1))));

      expect({ status: res.status, code: res.body.code, message: res.body.message, revokeCalled: revoke.mock.calls.length }).toEqual({
        status: 403, code: 'SUDO_REQUIRED', message: 'Sudo verification expired', revokeCalled: 0,
      });
    });

    it('logs auth.rejected with reason, principal, route template and user id, and no token material (NFR-03)', async () => {
      const token = await accessToken(isoAgo(TWO_HOURS_MS + 1));
      await revokePat(bearer(token));

      const rejected = logWarn.mock.calls.filter(([event]) => event === 'auth.rejected');
      expect(rejected).toHaveLength(1);
      expect(rejected[0][1]).toMatchObject({
        user: { id: USER },
        data: { event: 'auth.rejected', reason: 'sudo_required', principal: 'jwt', route: 'DELETE /api/auth/pat/:id' },
      });
      const logged = JSON.stringify(rejected);
      expect(logged).not.toContain(token);
      expect(logged).not.toContain('mfaVerifiedAt');
      expect(logged).not.toContain('pat-9');
    });
  });

  describe('AC-02: a fresh step-up or a non-MFA tenant runs the handler', () => {
    it('exactly 2 hours passes', async () => {
      const res = await revokePat(bearer(await accessToken(isoAgo(TWO_HOURS_MS))));

      expect(res.status).toBe(200);
      expect(revoke).toHaveBeenCalledWith(USER, TENANT, 'pat-9');
    });

    it('a tenant that does not require MFA runs the handler without mfaVerifiedAt', async () => {
      mfaRequired = false;
      listMfaFactors.mockResolvedValue({ factors: [] });
      const res = await revokePat(bearer(await accessToken()));

      expect(res.status).toBe(200);
      expect(revoke).toHaveBeenCalledTimes(1);
    });

    it('a user without the permission who passes step-up gets the permission 403 and the handler does not run', async () => {
      const token = await accessToken(isoAgo(60_000));
      const denied = await http().delete('/api/probe/permitted').set('Authorization', bearer(token));
      expect({ status: denied.status, code: denied.body.code, handled: probe.permitted }).toEqual({
        status: 403, code: 'MISSING_PERMISSION', handled: 0,
      });

      grants = [{ module: 'probe', action: 'delete' }];
      const allowed = await http().delete('/api/probe/permitted').set('Authorization', bearer(token));
      expect({ status: allowed.status, handled: probe.permitted }).toEqual({ status: 200, handled: 1 });
    });

    it('step-up is checked before the permission: a stale step-up without the permission gets SUDO_REQUIRED', async () => {
      const res = await http().delete('/api/probe/permitted').set('Authorization', bearer(await accessToken(isoAgo(TWO_HOURS_MS + 1))));

      expect({ status: res.status, code: res.body.code, handled: probe.permitted }).toEqual({
        status: 403, code: 'SUDO_REQUIRED', handled: 0,
      });
    });
  });

  describe('step-up follows every allowed membership, not only the organization of the session', () => {
    const viaTenantB = async (req: request.Test, mfaVerifiedAt?: string) => req.set('Authorization', bearer(await accessToken(mfaVerifiedAt, TENANT_B)));

    it('a session of a non-MFA tenant does not skip step-up when another membership requires MFA', async () => {
      secondTenantMfa = false; // A requires MFA, B does not

      const minted = await viaTenantB(http().post('/api/auth/pat').send({ name: 'Minted' }));
      const revoked = await viaTenantB(http().delete('/api/auth/pat/pat-9'));
      const probed = await viaTenantB(http().delete('/api/probe/sudo'));

      expect([minted, revoked, probed].map((res) => ({ status: res.status, code: res.body.code }))).toEqual([
        { status: 403, code: 'SUDO_REQUIRED' },
        { status: 403, code: 'SUDO_REQUIRED' },
        { status: 403, code: 'SUDO_REQUIRED' },
      ]);
      expect({ created: create.mock.calls.length, revoked: revoke.mock.calls.length, handled: probe.handled }).toEqual({
        created: 0, revoked: 0, handled: 0,
      });
    });

    it('the same user with a fresh mfaVerifiedAt passes through tenant B', async () => {
      secondTenantMfa = false;
      const res = await viaTenantB(http().post('/api/auth/pat').send({ name: 'Minted' }), isoAgo(60_000));

      expect(res.status).toBe(201);
      expect(create).toHaveBeenCalledTimes(1);
    });

    it('a user whose memberships are all non-MFA passes without mfaVerifiedAt, in either session', async () => {
      mfaRequired = false;
      secondTenantMfa = false;
      listMfaFactors.mockResolvedValue({ factors: [] });

      const selected = await viaTenantB(http().delete('/api/auth/pat/pat-9'));
      const plain = await revokePat(bearer(await accessToken()));

      expect([selected.status, plain.status]).toEqual([200, 200]);
      expect(revoke).toHaveBeenCalledTimes(2);
    });

    it('a session of a non-MFA first tenant does not skip step-up when a later membership requires MFA', async () => {
      mfaRequired = false;
      secondTenantMfa = true;
      const res = await revokePat(bearer(await accessToken()));

      expect({ status: res.status, code: res.body.code, revoked: revoke.mock.calls.length }).toEqual({
        status: 403, code: 'SUDO_REQUIRED', revoked: 0,
      });
    });
  });

  describe('ALY-337 BR-03: a person with an own second factor, in organizations that do not demand one', () => {
    beforeEach(() => {
      mfaRequired = false;
    });

    it.each([
      ['no code', undefined, 'Sudo verification required'],
      ['a code older than 2 hours', isoAgo(TWO_HOURS_MS + 1), 'Sudo verification expired'],
    ])('AC-05: with %s gets 403 SUDO_REQUIRED and nothing happens', async (_label, mfaVerifiedAt, message) => {
      const token = await accessToken(mfaVerifiedAt);
      const plain = await revokePat(bearer(token));
      const selected = await http().delete('/api/auth/pat/pat-9').set('Authorization', bearer(token)).set('X-Tenant-Id', TENANT);

      for (const res of [plain, selected]) expect({ status: res.status, code: res.body.code, message: res.body.message }).toEqual({ status: 403, code: 'SUDO_REQUIRED', message });
      expect(revoke).not.toHaveBeenCalled();
      expect(listMfaFactors).toHaveBeenCalledWith(USER);
    });

    it('with a code of the last 2 hours passes, and the factors are not read', async () => {
      const res = await revokePat(bearer(await accessToken(isoAgo(TWO_HOURS_MS))));
      expect(res.status).toBe(200);
      expect(listMfaFactors).not.toHaveBeenCalled();
    });

    it.each([
      ['fails', () => listMfaFactors.mockRejectedValue(new Error('supabase down'))],
      ['has no list', () => listMfaFactors.mockResolvedValue(undefined)],
    ])('AC-07: 503 and nothing happens when the reading %s', async (_label, arrange) => {
      arrange();
      const res = await revokePat(bearer(await accessToken()));
      expect({ status: res.status, code: res.body.code }).toEqual({ status: 503, code: 'AUTH_UNAVAILABLE' });
      expect(revoke).not.toHaveBeenCalled();
    });

    it('NFR-01: a request that is not sensitive reads no factors', async () => {
      jest.spyOn(pats, 'list').mockResolvedValueOnce([] as never);
      expect((await http().get('/api/auth/pat').set('Authorization', bearer(await accessToken()))).status).toBe(200);
      expect(listMfaFactors).not.toHaveBeenCalled();
    });
  });

  describe('AC-03: a PAT never passes a sudo route', () => {
    it.each([
      ['an MFA tenant', true],
      ['a tenant without MFA', false],
    ])('DELETE /auth/pat/:id with a PAT in %s is 403 SUDO_PAT_FORBIDDEN', async (_label, required) => {
      mfaRequired = required;
      const res = await revokePat(bearer(PAT_TOKEN));

      expect({ status: res.status, code: res.body.code, revokeCalled: revoke.mock.calls.length }).toEqual({
        status: 403, code: 'SUDO_PAT_FORBIDDEN', revokeCalled: 0,
      });
      expect(res.body.message).toBe(
        'This action needs an interactive session with MFA step-up; personal access tokens cannot perform it.',
      );
      const rejected = logWarn.mock.calls.filter(([event]) => event === 'auth.rejected');
      expect(rejected.map(([, meta]) => meta.data)).toEqual([
        { event: 'auth.rejected', reason: 'sudo_pat_forbidden', principal: 'pat', route: 'DELETE /api/auth/pat/:id' },
      ]);
      expect(JSON.stringify(rejected)).not.toContain(PAT_TOKEN);
      expect(JSON.stringify(rejected)).not.toContain(PAT_HASH);
    });

    it('a PAT request followed by a JWT without mfaVerifiedAt: the JWT is still refused', async () => {
      await revokePat(bearer(PAT_TOKEN));
      factorLookupFails();
      const res = await revokePat(bearer(await accessToken()));

      expect({ status: res.status, code: res.body.code, revokeCalled: revoke.mock.calls.length }).toEqual({
        status: 503, code: 'AUTH_UNAVAILABLE', revokeCalled: 0,
      });
    });

    it('a PAT still works on a non-sudo route (GET /auth/pat)', async () => {
      const list = jest.spyOn(pats, 'list').mockResolvedValueOnce([] as never);
      const res = await http().get('/api/auth/pat').set('Authorization', bearer(PAT_TOKEN));

      expect(res.status).toBe(200);
      expect(list).toHaveBeenCalledWith(USER, TENANT);
    });
  });

  describe('AC-25 (D-15): POST /auth/pat is a sudo route', () => {
    it('a PAT cannot mint another PAT', async () => {
      const res = await createPat(bearer(PAT_TOKEN));

      expect({ status: res.status, code: res.body.code, createCalled: create.mock.calls.length }).toEqual({
        status: 403, code: 'SUDO_PAT_FORBIDDEN', createCalled: 0,
      });
    });

    it('a JWT of an MFA tenant without a valid mfaVerifiedAt is refused and nothing is created', async () => {
      factorLookupFails();
      const res = await createPat(bearer(await accessToken()));

      expect({ status: res.status, code: res.body.code, createCalled: create.mock.calls.length }).toEqual({
        status: 503, code: 'AUTH_UNAVAILABLE', createCalled: 0,
      });
    });

    it('a JWT with a fresh step-up mints a PAT', async () => {
      const res = await createPat(bearer(await accessToken(isoAgo(60_000))));

      expect(res.status).toBe(201);
      expect(create).toHaveBeenCalledTimes(1);
    });
  });

  describe('D-03: MCP delegation passes only the exempt sudo route, still subject to its permission', () => {
    const delegated = (req: request.Test) =>
      req
        .set('Authorization', bearer(MCP_SERVICE_TOKEN))
        .set('X-Allye-Grant-Id', 'grant-1')
        .set('X-Allye-Mcp-Resource', 'https://mcp.allye.test');

    it('a delegated DELETE /api/skills/:id runs without step-up when the user holds the permission', async () => {
      grants = [{ module: 'skills', action: 'delete' }];
      const res = await delegated(http().delete('/api/skills/skill-1'));

      expect({ status: res.status, handled: skills.handled }).toEqual({ status: 200, handled: 1 });
    });

    it('a delegated DELETE /api/skills/:id without the permission is 403 and the handler does not run', async () => {
      const res = await delegated(http().delete('/api/skills/skill-1'));

      expect({ status: res.status, code: res.body.code, handled: skills.handled }).toEqual({
        status: 403, code: 'MCP_FORBIDDEN', handled: 0,
      });
    });

    it('a delegation on another sudo route is refused before the handler (403)', async () => {
      const res = await delegated(http().delete('/api/auth/pat/pat-9'));

      expect(res.status).toBe(403);
      expect(revoke).not.toHaveBeenCalled();
    });

    it('AuthGuard answers 403 SUDO_DELEGATION_FORBIDDEN for a delegation on a non-exempt sudo route', async () => {
      const req = { headers: {}, query: {}, method: 'DELETE', mcpDelegation: { ...delegatedPrincipal } } as Record<string, unknown>;
      const context = {
        switchToHttp: () => ({ getRequest: () => req }),
        getHandler: () => PatController.prototype.revoke,
        getClass: () => PatController,
      } as unknown as ExecutionContext;

      const error = await moduleRefGuard.canActivate(context).then(() => undefined, (e: unknown) => e);

      expect(error).toBeInstanceOf(ForbiddenException);
      expect((error as ForbiddenException).getResponse()).toMatchObject({ code: 'SUDO_DELEGATION_FORBIDDEN' });
      expect(req.user).toMatchObject({ principal: 'delegation', isMcpDelegation: true });
    });
  });
});
