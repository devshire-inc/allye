/**
 * ALY-191 (M-01) regression: POST /api/auth/mfa/sudo-verify only upgrades the caller's
 * own interactive session, with an aal2 Supabase token of the same user and a fresh TOTP (BR-02,
 * AC-03..AC-06, D-02, D-03).
 *
 * Real AuthController, AuthService and AuthenticationService over HTTP; Prisma, Supabase and the JWT
 * signer are mocked. AuthGuard is overridden to inject the principal, so the PAT, MCP delegation and
 * skill-distribution execution principals can all reach the handler. Date.now is pinned to a whole
 * second so the freshness boundaries are exact.
 */
import { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { I18nService } from 'nestjs-i18n';
import request from 'supertest';
import { AuthController } from '../../../../access/auth/auth.controller.js';
import { AuthService } from '../../../../access/auth/auth.service.js';
import { AuthenticationService } from '../../../../access/auth/authentication.service.js';
import { InviteService } from '../../../../access/auth/invite.service.js';
import { PasswordService } from '../../../../access/auth/password.service.js';
import { ProfileService } from '../../../../access/auth/profile.service.js';
import { SignupService } from '../../../../access/auth/signup.service.js';
import { JwtService } from '../../../../access/jwt/jwt.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { PasskeyNoticeService } from '../../../../access/passkeys/passkey-notice.service.js';
import { MfaTicketService } from '../../../../access/auth-bridge/mfa-ticket.service.js';
import { ConfigService } from '@nestjs/config';
import { AccountFailureLimiter } from '../../../../common/security/account-failure-limiter.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { ResponseEnvelopeInterceptor } from '../../../../common/http/response.interceptor.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { UsersService } from '../../../../modules/users/users.service.js';
import { createMockI18nService } from '../../../mocks.js';

const ROUTE = '/api/auth/mfa/sudo-verify';
const VICTIM = 'user-1';
const ATTACKER = 'user-2';
const TENANT = 'tenant-1';
// Throwaway fake token: never a real credential.
const SUPABASE_TOKEN = 'header.eyJmYWtlIjoic3Vkby12ZXJpZnktdGVzdCJ9.sig';
const NOW_SECONDS = Math.floor(Date.now() / 1000);
const NOW_MS = NOW_SECONDS * 1000;

const INTERACTIVE_REQUIRED = { code: 'INTERACTIVE_SESSION_REQUIRED', message: 'Step-up needs a signed-in web session.' };
const IDENTITY_MISMATCH = { code: 'SUDO_IDENTITY_MISMATCH', message: 'This verification belongs to another account. Sign in again.' };
const MFA_NOT_FRESH = { code: 'SUDO_MFA_NOT_FRESH', message: 'Enter a new code from your authenticator app.' };

const totpAt = (ageSeconds: number) => [{ method: 'totp', timestamp: NOW_SECONDS - ageSeconds }];

describe('ALY-191 POST /api/auth/mfa/sudo-verify is bound to the caller session and a fresh TOTP', () => {
  let app: INestApplication;
  let principal: Record<string, unknown>;
  let validateSupabaseTokenAndGetAal: jest.Mock;
  let findUnique: jest.Mock;
  let jwt: { sign: jest.Mock; signRefreshToken: jest.Mock };
  let logWarn: jest.SpyInstance;
  let dateNow: jest.SpyInstance;

  beforeAll(async () => {
    jest.spyOn(LoggerService, 'logInfo').mockImplementation();
    jest.spyOn(LoggerService, 'logDebug').mockImplementation();
    jest.spyOn(LoggerService, 'logError').mockImplementation();
    logWarn = jest.spyOn(LoggerService, 'logWarn').mockImplementation();

    validateSupabaseTokenAndGetAal = jest.fn();
    findUnique = jest.fn();
    jwt = { sign: jest.fn(), signRefreshToken: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        AuthService,
        AuthenticationService,
        { provide: PrismaService, useValue: { user: { findUnique } } },
        { provide: SupabaseService, useValue: { validateSupabaseTokenAndGetAal } },
        { provide: I18nService, useValue: createMockI18nService() },
        { provide: JwtService, useValue: jwt },
        { provide: PermissionsService, useValue: {} },
        { provide: MfaTicketService, useValue: {} },
        { provide: PasskeyNoticeService, useValue: { tell: jest.fn() } },
        { provide: ConfigService, useValue: { get: (key: string) => (key === 'AUTH_LEGACY_SUPABASE_TOKENS_ENABLED' ? 'true' : undefined) } },
        { provide: AccountFailureLimiter, useValue: { isBlocked: () => false, recordFailure: jest.fn(), clear: jest.fn(), keyFor: () => 'acct:test' } },
        { provide: UsersService, useValue: {} },
        { provide: SignupService, useValue: {} },
        { provide: PasswordService, useValue: {} },
        { provide: ProfileService, useValue: {} },
        { provide: InviteService, useValue: {} },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate: (c: ExecutionContext) => {
          c.switchToHttp().getRequest().user = { ...principal };
          return true;
        },
      })
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    dateNow = jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
    principal = { userId: VICTIM, tenantId: TENANT };
    supabaseSays({ userId: VICTIM, aal: 'aal2', amr: totpAt(10) });
    findUnique.mockResolvedValue({
      id: VICTIM,
      email: 'victim@example.com',
      name: 'Victim',
      status: 'active',
      tenant_users: [{ status: 'active', tenant: { id: TENANT, name: 'T', type: 'individual', status: 'active', plan: null } }],
    });
    jwt.sign.mockResolvedValue('new-access-token');
    jwt.signRefreshToken.mockResolvedValue('new-refresh-token');
  });

  afterEach(() => {
    dateNow.mockRestore();
  });

  function supabaseSays(claims: { userId: string; aal: string; amr?: unknown }) {
    validateSupabaseTokenAndGetAal.mockResolvedValue({ email: `${claims.userId}@example.com`, ...claims });
  }

  const sudoVerify = () =>
    request(app.getHttpServer()).post(ROUTE).send({ supabaseAccessToken: SUPABASE_TOKEN });

  function expectNoTokenIssued(res: request.Response) {
    expect(res.body.data).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('new-access-token');
    expect(JSON.stringify(res.body)).not.toContain('new-refresh-token');
    expect(jwt.sign).not.toHaveBeenCalled();
    expect(jwt.signRefreshToken).not.toHaveBeenCalled();
  }

  function expectRejectionLogged(reason: string) {
    expect(logWarn).toHaveBeenCalledWith('auth.rejected', {
      service: 'AuthenticationService',
      method: 'sudoVerify',
      user: { id: VICTIM },
      data: { event: 'auth.rejected', reason, route: 'POST /api/auth/mfa/sudo-verify' },
    });
    const logged = JSON.stringify(logWarn.mock.calls);
    expect(logged).not.toContain(SUPABASE_TOKEN);
    expect(logged).not.toContain(ATTACKER);
  }

  describe('AC-04: non-interactive principals are refused before Supabase', () => {
    it.each<[string, Record<string, unknown>]>([
      ['a personal access token', { isPat: true }],
      ['an MCP delegation', { isMcpDelegation: true }],
      ['a skill-distribution execution token', { isSkillDistributionExecution: true }],
    ])('answers 403 INTERACTIVE_SESSION_REQUIRED for %s and issues no token', async (_label, flags) => {
      principal = { userId: VICTIM, tenantId: TENANT, ...flags };

      const res = await sudoVerify();

      expect(res.status).toBe(403);
      expect(res.body.error).toEqual({ statusCode: 403, message: INTERACTIVE_REQUIRED });
      expect(validateSupabaseTokenAndGetAal).not.toHaveBeenCalled();
      expect(findUnique).not.toHaveBeenCalled();
      expectNoTokenIssued(res);
      expectRejectionLogged('interactive_session_required');
    });
  });

  describe('AC-03: the aal2 token must belong to the caller', () => {
    it('answers 401 SUDO_IDENTITY_MISMATCH for a victim session presenting the attacker aal2 token with a fresh TOTP', async () => {
      supabaseSays({ userId: ATTACKER, aal: 'aal2', amr: totpAt(10) });

      const res = await sudoVerify();

      expect(res.status).toBe(401);
      expect(res.body.error).toEqual({ statusCode: 401, message: IDENTITY_MISMATCH });
      expect(validateSupabaseTokenAndGetAal).toHaveBeenCalledWith(SUPABASE_TOKEN);
      expect(findUnique).not.toHaveBeenCalled();
      expectNoTokenIssued(res);
      expectRejectionLogged('sudo_identity_mismatch');
    });

    it('checks the identity before the freshness (another user with a stale TOTP is still a mismatch)', async () => {
      supabaseSays({ userId: ATTACKER, aal: 'aal2', amr: totpAt(3600) });

      const res = await sudoVerify();

      expect(res.status).toBe(401);
      expect(res.body.error).toEqual({ statusCode: 401, message: IDENTITY_MISMATCH });
      expectNoTokenIssued(res);
    });
  });

  describe('AC-05: the aal2 token must carry a fresh totp amr entry', () => {
    it.each<[string, unknown]>([
      ['no amr', undefined],
      ['a non-array amr', { method: 'totp', timestamp: NOW_SECONDS }],
      ['a password-only amr', [{ method: 'password', timestamp: NOW_SECONDS - 5 }]],
      ['a client-side method name instead of totp', [{ method: 'mfa/totp', timestamp: NOW_SECONDS - 5 }]],
      ['a totp entry 301 s old', totpAt(301)],
      ['a totp entry 61 s in the future', totpAt(-61)],
      ['a totp entry with a numeric-string timestamp', [{ method: 'totp', timestamp: String(NOW_SECONDS) }]],
      ['a totp entry without a timestamp', [{ method: 'totp' }]],
      ['a null entry', [null]],
    ])('answers 401 SUDO_MFA_NOT_FRESH for %s and issues no token', async (_label, amr) => {
      supabaseSays({ userId: VICTIM, aal: 'aal2', amr });

      const res = await sudoVerify();

      expect(res.status).toBe(401);
      expect(res.body.error).toEqual({ statusCode: 401, message: MFA_NOT_FRESH });
      expect(findUnique).not.toHaveBeenCalled();
      expectNoTokenIssued(res);
      expectRejectionLogged('sudo_mfa_not_fresh');
    });

    it.each<[string, number]>([
      ['exactly 300 s old', 300],
      ['exactly 60 s in the future', -60],
    ])('accepts a totp entry %s', async (_label, ageSeconds) => {
      supabaseSays({ userId: VICTIM, aal: 'aal2', amr: totpAt(ageSeconds) });

      const res = await sudoVerify();

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ accessToken: 'new-access-token', refreshToken: 'new-refresh-token' });
    });

    it('accepts a fresh totp entry next to a stale password entry', async () => {
      supabaseSays({
        userId: VICTIM,
        aal: 'aal2',
        amr: [{ method: 'password', timestamp: NOW_SECONDS - 86400 }, ...totpAt(30)],
      });

      const res = await sudoVerify();

      expect(res.status).toBe(200);
      expect(Object.keys(res.body.data).sort()).toEqual(['accessToken', 'refreshToken']);
    });
  });

  describe('AC-06: a JWT user with their own aal2 token and a fresh TOTP', () => {
    it('issues tokens exactly as today, with a fresh mfaVerifiedAt', async () => {
      const before = Date.parse(new Date().toISOString());

      const res = await sudoVerify();

      expect(res.status).toBe(200);
      expect(res.body.error).toBeUndefined();
      expect(res.body.data).toEqual({ accessToken: 'new-access-token', refreshToken: 'new-refresh-token' });
      expect(findUnique).toHaveBeenCalledWith({
        where: { id: VICTIM },
        include: { tenant_users: { orderBy: [{ created_at: 'asc' }, { id: 'asc' }], include: { tenant: { include: { plan: true } } } } },
      });
      expect(jwt.sign).toHaveBeenCalledTimes(1);
      const [payload, expiresIn] = jwt.sign.mock.calls[0];
      expect(expiresIn).toBe('15m');
      expect(payload).toEqual({
        sub: VICTIM,
        email: 'victim@example.com',
        tenantId: TENANT,
        name: 'Victim',
        mfaVerifiedAt: expect.any(String),
        auth_time: expect.any(Number),
      });
      expect(new Date(payload.mfaVerifiedAt).toISOString()).toBe(payload.mfaVerifiedAt);
      expect(Date.parse(payload.mfaVerifiedAt)).toBeGreaterThanOrEqual(before);
      expect(jwt.signRefreshToken).toHaveBeenCalledWith({
        userId: VICTIM,
        tenantId: TENANT,
        mfaVerifiedAt: payload.mfaVerifiedAt,
        authTime: payload.auth_time,
      });
      expect(logWarn).not.toHaveBeenCalled();
    });
  });

  describe('unchanged failures', () => {
    it('keeps the 401 for an aal1 token (no code)', async () => {
      supabaseSays({ userId: VICTIM, aal: 'aal1', amr: totpAt(10) });

      const res = await sudoVerify();

      expect(res.status).toBe(401);
      expect(res.body.error).toEqual({
        statusCode: 401,
        message: {
          message: 'MFA verification not completed. AAL level must be aal2.',
          error: 'Unauthorized',
          statusCode: 401,
        },
      });
      expectNoTokenIssued(res);
    });

    it('keeps the 500 for an invalid Supabase token', async () => {
      validateSupabaseTokenAndGetAal.mockRejectedValue(new Error('Invalid Supabase token: bad jwt'));

      const res = await sudoVerify();

      expect(res.status).toBe(500);
      expect(res.body.error).toEqual({
        statusCode: 500,
        message: { message: 'Internal Server Error', error: 'Internal Server Error', statusCode: 500 },
      });
      expectNoTokenIssued(res);
    });
  });
});
