/**
 * ALY-192 (SEC-03, SEC-05) regression: only API access tokens are bearers, the refresh endpoint
 * accepts only refresh tokens, a session ends 30 days after its last authentication, and an
 * enrolled user of an MFA-required tenant needs MFA assurance on every bearer and every refresh
 * (BR-05, BR-06, BR-09, AC-12..AC-16, AC-21, AC-24, AC-27, D-07, D-08, D-16, D-19, NFR-03).
 * API tokens are ES256 with the API-only key and kid (D-08): an HS256 token signed with the
 * Supabase secret's value is refused even when it carries every API claim (AC-13).
 *
 * Real AuthGuard, PatService, JwtService, IdentityForConsentService and the six token issuers
 * (AuthenticationService, InviteService); Prisma, Supabase, the reflector and the
 * OAuth transaction are mocked. Keys are throwaway test values generated here. Date.now is pinned
 * to a whole second so the 30-day and clock-skew boundaries are exact.
 */
import { ExecutionContext, HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ALLOW_QUERY_TOKEN } from '../../../../access/permissions/decorators/allow-query-token.decorator.js';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import jwtLib from 'jsonwebtoken';
import { I18nService } from 'nestjs-i18n';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { AuthenticationService } from '../../../../access/auth/authentication.service.js';
import { LinkService } from '../../../../access/auth-bridge/link.service.js';
import { InviteService } from '../../../../access/auth/invite.service.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import { PRIVACY_VERSION, TERMS_VERSION } from '../../../../config/terms-versions.js';
import { JwtService } from '../../../../access/jwt/jwt.service.js';
import { PatService } from '../../../../access/pat/pat.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { PasskeyNoticeService } from '../../../../access/passkeys/passkey-notice.service.js';
import { MfaTicketService } from '../../../../access/auth-bridge/mfa-ticket.service.js';
import { AccountFailureLimiter } from '../../../../common/security/account-failure-limiter.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { clearAllUserContext } from '../../../../common/cache/user-context.cache.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { IdentityForConsentService } from '../../../../modules/oauth/identity-for-consent.service.js';
import { OAuthTransactionService } from '../../../../modules/oauth/infrastructure/oauth-transaction.service.js';
import { OAuthGrantsController } from '../../../../modules/oauth/oauth-grants.controller.js';
import type { OAuthGrantsService } from '../../../../modules/oauth/oauth-grants.service.js';
import type { OAuthSigningKeysService } from '../../../../modules/oauth/oauth-signing-keys.service.js';
import { UsersService } from '../../../../modules/users/users.service.js';
import { createMockI18nService } from '../../../mocks.js';

/** Stands in for the Supabase secret's value, still configured as on Railway (kept for rollback). */
const SUPABASE_SECRET_VALUE = 'test-supabase-jwt-secret-value';
const ecPrivateKeyPem = () =>
  generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const API_PRIVATE_KEY = ecPrivateKeyPem();
const API_PUBLIC_KEY = createPublicKey(API_PRIVATE_KEY);
const OTHER_API_PRIVATE_KEY = ecPrivateKeyPem();
const API_KID = 'test-api-jwt-kid';
const EXECUTION_ISSUER = 'https://api.allye.test';
const EXECUTION_KID = 'test-execution-key';
const EXECUTION_PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const USER = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';
const OTHER_TENANT = '33333333-3333-4333-8333-333333333333';
const TEAM = '44444444-4444-4444-8444-444444444444';
const PAT = 'fnx_aaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
// Throwaway fake Supabase token: never a real credential.
const SUPABASE_TOKEN = 'header.eyJmYWtlIjoidG9rZW4tdHlwaW5nIn0.sig';
const SUPABASE_ISSUER = 'https://abcdefghijklmnop.supabase.co/auth/v1';
const CLIENT_IP = '203.0.113.7';
const ROUTE = 'GET /api/events/stream';
const REFRESH_ROUTE = 'POST /api/auth/refresh-token';
const DAY = 86_400;
const NOW_SECONDS = Math.floor(Date.now() / 1000);
const NOW_MS = NOW_SECONDS * 1000;

const TOKEN_NOT_ACCEPTED = { code: 'TOKEN_NOT_ACCEPTED', message: 'This token cannot be used to call the API; sign in again.' };
const MFA_VERIFICATION_REQUIRED = { code: 'MFA_VERIFICATION_REQUIRED', message: 'Sign in again and complete MFA.' };
const SESSION_EXPIRED = { code: 'SESSION_EXPIRED', message: 'Your session has expired; sign in again.' };
const MFA_CHECK_UNAVAILABLE = { code: 'MFA_CHECK_UNAVAILABLE', message: 'The multi-factor check is temporarily unavailable. Try again shortly.' };
const INVALID_TOKEN = { statusCode: 401, message: 'Invalid token', error: 'Unauthorized' };

const settings: Record<string, string> = {
  API_JWT_PRIVATE_KEY: API_PRIVATE_KEY,
  API_JWT_KID: API_KID,
  SUPABASE_JWT_SECRET: SUPABASE_SECRET_VALUE,
  SKILL_DISTRIBUTION_EXECUTION_ISSUER: EXECUTION_ISSUER,
  SKILL_DISTRIBUTION_EXECUTION_KID: EXECUTION_KID,
  SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY: EXECUTION_PRIVATE_KEY, AUTH_LEGACY_SUPABASE_TOKENS_ENABLED: 'true', // off by default; the rules are tested through the legacy bodies
};

/** Every API claim of D-07; an override replaces a claim, `undefined` drops it. */
function apiClaims(overrides: Record<string, unknown> = {}) {
  const claims: Record<string, unknown> = {
    sub: USER, email: 'user@example.test', name: 'User', tenantId: TENANT,
    typ: 'access', iss: 'allye-api', aud: 'allye-api', auth_time: NOW_SECONDS,
    ...overrides,
  };
  for (const key of Object.keys(claims)) if (claims[key] === undefined) delete claims[key];
  return claims;
}
const expiry = (expiresIn: string | null) => (expiresIn ? { expiresIn: expiresIn as jwtLib.SignOptions['expiresIn'] } : {});

/** Signed like the API signs (ES256, the API kid) with `key`; `null` expiresIn keeps a given exp. */
function handSigned(overrides: Record<string, unknown> = {}, key = API_PRIVATE_KEY, expiresIn: string | null = '15m', kid = API_KID) {
  return jwtLib.sign(apiClaims(overrides), key, { algorithm: 'ES256', keyid: kid, ...expiry(expiresIn) });
}
/** HS256 with the Supabase secret's value: what anyone holding that secret could mint (SEC-03). */
function supabaseSecretSigned(claims: Record<string, unknown>, expiresIn: string | null = '15m') {
  return jwtLib.sign(claims, SUPABASE_SECRET_VALUE, { algorithm: 'HS256', keyid: API_KID, ...expiry(expiresIn) });
}

/** The shape of a Supabase user access token, signed with the shared secret's value. */
const supabaseShaped = () =>
  supabaseSecretSigned(apiClaims({ typ: undefined, auth_time: undefined, iss: SUPABASE_ISSUER, aud: 'authenticated', role: 'authenticated', aal: 'aal1' }));
/** Every API claim, HS256-signed with the Supabase secret's value (AC-13, D-08). */
const supabaseSecretAccess = () => supabaseSecretSigned(apiClaims());
const supabaseSecretRefresh = () => supabaseSecretSigned(apiClaims({ typ: 'refresh' }), '7d');
/** A pre-deploy token: no typ, iss, aud or auth_time, signed with the old secret. */
const legacyAccess = () => jwtLib.sign({ sub: USER, email: 'user@example.test', tenantId: TENANT, name: 'User' }, SUPABASE_SECRET_VALUE, { algorithm: 'HS256', expiresIn: '15m' });
const legacyRefresh = () => jwtLib.sign({ sub: USER, tenantId: TENANT }, SUPABASE_SECRET_VALUE, { algorithm: 'HS256', expiresIn: '7d' });
const unsigned = () => `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT', kid: API_KID })).toString('base64url')}.${Buffer.from(JSON.stringify(apiClaims())).toString('base64url')}.`;
/** A JWT-typed token whose payload segment is not JSON: unverified decoding throws on it. */
const notJsonPayload = () => `${Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: API_KID })).toString('base64url')}.${Buffer.from('notjson').toString('base64url')}.sig`;
const rs256WithApiKid = () => jwtLib.sign(apiClaims(), EXECUTION_PRIVATE_KEY, { algorithm: 'RS256', keyid: API_KID, expiresIn: '15m' });

const header = (token: unknown) => JSON.parse(Buffer.from(String(token).split('.')[0], 'base64url').toString()) as Record<string, unknown>;
/** Proves a token is ES256 with the API kid and verifies with the API public key only. */
function expectApiSigned(token: unknown) {
  expect(header(token)).toEqual({ alg: 'ES256', typ: 'JWT', kid: API_KID });
  expect(() => jwtLib.verify(String(token), API_PUBLIC_KEY, { algorithms: ['ES256'] })).not.toThrow();
}

const decoded = (token: unknown) => jwtLib.decode(String(token)) as Record<string, unknown>;

async function expectRefusal(pending: Promise<unknown>, status: number, body: unknown) {
  const error = await pending.then(() => undefined, (e: unknown) => e);
  expect(error).toBeInstanceOf(HttpException);
  expect((error as HttpException).getStatus()).toBe(status);
  expect((error as HttpException).getResponse()).toEqual(body);
}

// These tests isolate the rule under test from the PAT scope rule, which has its own spec.
const savedPatScopeMode = process.env.PAT_SCOPE_MODE;
beforeAll(() => { process.env.PAT_SCOPE_MODE = 'log'; });
afterAll(() => {
  if (savedPatScopeMode === undefined) delete process.env.PAT_SCOPE_MODE;
  else process.env.PAT_SCOPE_MODE = savedPatScopeMode;
});

describe('ALY-192 token typing, 30-day sessions and MFA assurance', () => {
  let guard: AuthGuard;
  let jwt: JwtService;
  let auth: AuthenticationService;
  let invites: InviteService;
  let consent: IdentityForConsentService;
  let now: number;
  let dateNow: jest.SpyInstance;
  let tenantMfaRequired: boolean;
  let userRow: () => Record<string, unknown>;
  let prisma: {
    authPat: { findFirst: jest.Mock; update: jest.Mock };
    user: { findFirst: jest.Mock; findUnique: jest.Mock; update: jest.Mock };
    $transaction: jest.Mock;
  };
  let supabase: Record<string, jest.Mock>;
  let reflector: { getAllAndOverride: jest.Mock };
  let consentQuery: jest.Mock;
  let logWarn: jest.SpyInstance;
  let sign: jest.SpyInstance;
  let signRefreshToken: jest.SpyInstance;
  let configGet: jest.Mock;

  beforeAll(() => {
    jest.spyOn(LoggerService, 'logInfo').mockImplementation();
    jest.spyOn(LoggerService, 'logDebug').mockImplementation();
    jest.spyOn(LoggerService, 'logError').mockImplementation();
    jest.spyOn(LoggerService, 'logOperationStart').mockImplementation();
    jest.spyOn(LoggerService, 'logOperationEnd').mockImplementation();
    jest.spyOn(LoggerService, 'logExternalCall').mockImplementation();
    logWarn = jest.spyOn(LoggerService, 'logWarn').mockImplementation();
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(async () => {
    clearAllUserContext();
    now = NOW_MS;
    dateNow = jest.spyOn(Date, 'now').mockImplementation(() => now);
    tenantMfaRequired = false;
    // One row shape for every loader: the guard and PAT loaders, and the issuers' user lookups.
    userRow = () => ({
      id: USER,
      email: 'user@example.test',
      name: 'User',
      status: 'active',
      tenant_users: [{
        id: 'membership-1',
        tenant_id: TENANT,
        status: 'active',
        tenant: { id: TENANT, name: 'Tenant', type: 'individual', status: 'active', mfa_required: tenantMfaRequired, plan: null },
      }],
      team_members: [{ team_id: TEAM, role: 'member', team: { id: TEAM, name: 'Team', prefix: 'TT', tenant_id: TENANT } }],
    });
    prisma = {
      authPat: {
        findFirst: jest.fn().mockResolvedValue({ id: 'pat-1', user_id: USER, tenant_id: TENANT }),
        update: jest.fn().mockResolvedValue({}),
      },
      user: {
        findFirst: jest.fn(async () => userRow()),
        findUnique: jest.fn(async () => userRow()),
        update: jest.fn().mockResolvedValue({}),
      },
      $transaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) =>
        work({
          // ALY-214 D-01: claimInvite locks the user row, then re-checks it is not deleted
          $queryRaw: jest.fn().mockResolvedValue([{ id: USER }]),
          user: {
            findFirst: jest.fn().mockResolvedValue({ status: 'invited' }),
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
          },
          tenantUser: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        })),
    };
    supabase = {
      listMfaFactors: jest.fn().mockResolvedValue({ factors: [] }),
      signInWithPassword: jest.fn().mockResolvedValue({ user: { id: USER }, session: { access_token: 'sa', refresh_token: 'sr' } }),
      validateSupabaseTokenAndGetAal: jest.fn().mockResolvedValue({
        userId: USER, email: 'user@example.test', aal: 'aal2', provider: 'google', emailConfirmed: true, amr: [{ method: 'totp', timestamp: NOW_SECONDS }, { method: 'oauth', timestamp: NOW_SECONDS }],
      }),
      updateUserPassword: jest.fn().mockResolvedValue(undefined),
      confirmUserEmail: jest.fn().mockResolvedValue(undefined),
    };
    // the stream route carries @AllowQueryToken() (ALY-99 AC-04); the execution-token marker stays off by default
    reflector = { getAllAndOverride: jest.fn((key: string) => key === ALLOW_QUERY_TOKEN) };
    consentQuery = jest.fn().mockResolvedValue({ rowCount: 1, rows: [{ id: USER }] });
    configGet = jest.fn((key: string) => settings[key]);

    const moduleRef = await Test.createTestingModule({
      providers: [
        AuthGuard,
        PatService,
        { provide: PlanLimitsService, useValue: { assertWithinLimit: jest.fn(), assertNotOver: jest.fn() } },
        JwtService,
        AuthenticationService,
        InviteService,
        IdentityForConsentService,
        { provide: ConfigService, useValue: { get: configGet } },
        { provide: LinkService, useValue: {} },
        { provide: PrismaService, useValue: prisma },
        { provide: SupabaseService, useValue: supabase },
        { provide: Reflector, useValue: reflector },
        { provide: PermissionsService, useValue: { getPermissionsAsStrings: jest.fn().mockResolvedValue([]) } },
        { provide: MfaTicketService, useValue: {} },
        { provide: PasskeyNoticeService, useValue: { tell: jest.fn() } },
        { provide: TermsService, useValue: new TermsService({ insertMany: jest.fn().mockResolvedValue(undefined), findAccepted: jest.fn().mockResolvedValue([]) } as never) },
        { provide: AccountFailureLimiter, useValue: { isBlocked: () => false, recordFailure: jest.fn(), clear: jest.fn(), keyFor: () => 'acct:test' } },
        { provide: I18nService, useValue: createMockI18nService() },
        { provide: UsersService, useValue: {} },
        { provide: OAuthTransactionService, useValue: { query: consentQuery } },
      ],
    }).compile();

    guard = moduleRef.get(AuthGuard);
    jwt = moduleRef.get(JwtService);
    auth = moduleRef.get(AuthenticationService);
    invites = moduleRef.get(InviteService);
    consent = moduleRef.get(IdentityForConsentService);
    sign = jest.spyOn(jwt, 'sign');
    signRefreshToken = jest.spyOn(jwt, 'signRefreshToken');
  });

  afterEach(() => {
    dateNow.mockRestore();
  });

  /** A guard request; `?token=` travels in the URL, so the logged route must drop the query. */
  function call(options: { authorization?: string; queryToken?: unknown; headers?: Record<string, string> }) {
    const query = options.queryToken === undefined ? {} : { token: options.queryToken };
    const req: Record<string, unknown> = {
      headers: { ...options.headers, ...(options.authorization ? { authorization: options.authorization } : {}) },
      query,
      method: 'GET',
      originalUrl: options.queryToken === undefined ? '/api/events/stream' : `/api/events/stream?token=${String(options.queryToken)}`,
      ip: CLIENT_IP,
    };
    const context = {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => ({}),
      getClass: () => AuthGuard,
    } as unknown as ExecutionContext;
    return { req, pending: guard.canActivate(context) };
  }

  const accessToken = (claims: Record<string, unknown> = {}) =>
    jwt.sign({ sub: USER, email: 'user@example.test', tenantId: TENANT, name: 'User', ...claims });
  const refreshToken = (claims: { mfaVerifiedAt?: string; authTime?: number } = {}) => {
    const payload: { userId: string; tenantId: string; mfaVerifiedAt?: string; authTime?: number } = { userId: USER, tenantId: TENANT, ...claims };
    return jwt.signRefreshToken(payload);
  };
  const refresh = (token: string) => auth.refreshToken({ refreshToken: token }, { ip: CLIENT_IP, correlationId: 'corr-1' });

  const membership = (tenantId: string, status: string, mfaRequired: boolean) => ({
    id: `membership-${tenantId}`,
    tenant_id: tenantId,
    status,
    tenant: { id: tenantId, name: 'Tenant', type: 'individual', status: 'active', mfa_required: mfaRequired, plan: null },
  });
  /** The user's memberships, in the order the database returns them (tenant_users[0] first). */
  function setMemberships(...memberships: Array<ReturnType<typeof membership>>) {
    const base = userRow();
    userRow = () => ({ ...base, tenant_users: memberships });
  }

  function expectTokenRejectionLogged(reason: string, ...secrets: string[]) {
    expect(logWarn).toHaveBeenCalledWith('auth.rejected', {
      service: 'AuthGuard',
      method: 'canActivate',
      data: { event: 'auth.rejected', reason, principal: 'jwt', route: ROUTE },
    });
    const logged = JSON.stringify(logWarn.mock.calls);
    for (const value of [USER, CLIENT_IP, SUPABASE_ISSUER, ...secrets]) expect(logged).not.toContain(value);
  }

  function expectRefreshRejectionLogged(reason: string, token: string) {
    expect(logWarn).toHaveBeenCalledWith('auth.rejected', {
      service: 'AuthenticationService',
      method: 'refreshToken',
      user: { id: USER },
      data: { event: 'auth.rejected', reason, principal: 'refresh', route: REFRESH_ROUTE },
    });
    expect(logWarn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(logWarn.mock.calls);
    expect(logged).not.toContain(CLIENT_IP);
    expect(logged).not.toContain(token);
  }

  function expectNothingIssued() {
    expect(sign).not.toHaveBeenCalled();
    expect(signRefreshToken).not.toHaveBeenCalled();
  }

  describe('controls: the harness serves every credential where it belongs', () => {
    it('serves an API access token in the Authorization header and in ?token=', async () => {
      const token = await accessToken();

      const header = call({ authorization: `Bearer ${token}` });
      await expect(header.pending).resolves.toBe(true);
      expect(header.req.user).toMatchObject({ userId: USER, tenantId: TENANT, teamId: TEAM });

      const query = call({ queryToken: token });
      await expect(query.pending).resolves.toBe(true);
      expect(query.req.user).toMatchObject({ userId: USER, tenantId: TENANT });
    });

    it('serves a hand-built token carrying every API claim (so each negative below fails on its one claim)', async () => {
      await expect(call({ authorization: `Bearer ${handSigned()}` }).pending).resolves.toBe(true);
      await expect(call({ authorization: `Bearer ${handSigned({ auth_time: NOW_SECONDS + 60 })}` }).pending).resolves.toBe(true);
    });

    it('serves a PAT and an allowed execution token in the Authorization header', async () => {
      const pat = call({ authorization: `Bearer ${PAT}` });
      await expect(pat.pending).resolves.toBe(true);
      expect(pat.req.user).toMatchObject({ userId: USER, isPat: true });

      reflector.getAllAndOverride.mockImplementation(() => true);
      const { executionToken } = await jwt.signSkillDistributionExecution(executionClaims());
      const execution = call({ authorization: `Bearer ${executionToken}` });
      await expect(execution.pending).resolves.toBe(true);
      expect(execution.req.user).toMatchObject({ userId: USER, isSkillDistributionExecution: true });
    });
  });

  describe('AC-12: a refresh token is not accepted as an access bearer', () => {
    it('answers 401 TOKEN_NOT_ACCEPTED in the Authorization header', async () => {
      const token = await refreshToken();

      await expectRefusal(call({ authorization: `Bearer ${token}` }).pending, 401, TOKEN_NOT_ACCEPTED);
      expectTokenRejectionLogged('token_type', token);
    });

    it('answers 401 TOKEN_NOT_ACCEPTED in ?token=', async () => {
      const token = await refreshToken();

      await expectRefusal(call({ queryToken: token }).pending, 401, TOKEN_NOT_ACCEPTED);
      expectTokenRejectionLogged('token_type', token);
    });
  });

  describe('AC-13, AC-21: foreign, mistyped and pre-deploy bearers', () => {
    it.each<[string, () => string, string]>([
      ['typ refresh', () => handSigned({ typ: 'refresh' }), 'token_type'],
      ['typ id', () => handSigned({ typ: 'id' }), 'token_type'],
      ['no typ', () => handSigned({ typ: undefined }), 'token_type'],
      ['no iss', () => handSigned({ iss: undefined }), 'issuer'],
      ['a foreign iss', () => handSigned({ iss: 'https://evil.example' }), 'issuer'],
      ['no aud', () => handSigned({ aud: undefined }), 'audience'],
      ['a foreign aud', () => handSigned({ aud: 'authenticated' }), 'audience'],
      ['aud as a list', () => handSigned({ aud: ['allye-api'] }), 'audience'],
      ['no auth_time', () => handSigned({ auth_time: undefined }), 'token_type'],
      ['an auth_time 61 s in the future', () => handSigned({ auth_time: NOW_SECONDS + 61 }), 'token_type'],
      ['no subject', () => handSigned({ sub: undefined }), 'token_type'],
      ['the Supabase access token shape', supabaseShaped, 'issuer'],
      ['every API claim, HS256-signed with the Supabase secret value (D-08)', supabaseSecretAccess, 'token_type'],
      ['a pre-deploy token (AC-21)', legacyAccess, 'issuer'],
      ['another P-256 key with the API kid', () => handSigned({}, OTHER_API_PRIVATE_KEY), 'token_type'],
      ['the API key with another kid', () => handSigned({}, API_PRIVATE_KEY, '15m', 'another-kid'), 'token_type'],
      ['an RS256 signature with the API kid', rs256WithApiKid, 'token_type'],
      ['alg none', unsigned, 'token_type'],
      ['a JWT-typed token whose payload is not JSON', notJsonPayload, 'token_type'],
      ['a malformed token', () => 'not-a-jwt', 'token_type'],
    ])('answers 401 TOKEN_NOT_ACCEPTED for %s in the header and in ?token=', async (_label, build, reason) => {
      const token = build();

      await expectRefusal(call({ authorization: `Bearer ${token}` }).pending, 401, TOKEN_NOT_ACCEPTED);
      await expectRefusal(call({ queryToken: token }).pending, 401, TOKEN_NOT_ACCEPTED);
      expectTokenRejectionLogged(reason, token, SUPABASE_SECRET_VALUE);
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
    });

    it('keeps the expiry error for an expired API access token and checks the claims first', async () => {
      const expired = handSigned({ exp: NOW_SECONDS - 1 }, API_PRIVATE_KEY, null);

      await expectRefusal(call({ authorization: `Bearer ${expired}` }).pending, 401, {
        statusCode: 401, message: 'Invalid token (TokenExpiredError)', error: 'Unauthorized',
      });
      await expectRefusal(
        call({ authorization: `Bearer ${handSigned({ exp: NOW_SECONDS - 1, iss: SUPABASE_ISSUER }, API_PRIVATE_KEY, null)}` }).pending,
        401,
        TOKEN_NOT_ACCEPTED,
      );
    });

    it.each<[string, () => Promise<string> | string]>([
      ['a refresh token', () => refreshToken()],
      ['the Supabase access token shape', supabaseShaped],
      ['every API claim, HS256-signed with the Supabase secret value (D-08)', supabaseSecretAccess],
      ['another P-256 key with the API kid', () => handSigned({}, OTHER_API_PRIVATE_KEY)],
      ['the API key with another kid', () => handSigned({}, API_PRIVATE_KEY, '15m', 'another-kid')],
      ['a pre-deploy token', legacyAccess],
      ['a foreign iss', () => handSigned({ iss: 'https://evil.example' })],
      ['typ id', () => handSigned({ typ: 'id' })],
      ['a JWT-typed token whose payload is not JSON', notJsonPayload],
    ])('answers 401 in the OAuth consent identity check for %s', async (_label, build) => {
      const token = await build();

      const error = await consent.authenticate(`Bearer ${token}`).then(() => undefined, (e: unknown) => e);

      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(401);
      expect(consentQuery).not.toHaveBeenCalled();
    });

    it.each<[string, () => string]>([
      ['a JWT-typed token whose payload is not JSON', notJsonPayload],
      ['every API claim, HS256-signed with the Supabase secret value (D-08)', supabaseSecretAccess],
    ])('answers 401 on the OAuth grants inventory and revoke routes for %s', async (_label, build) => {
      // Only the identity check runs before these routes refuse; grants and signing keys are never reached.
      const controller = new OAuthGrantsController(consent, {} as OAuthGrantsService, {} as OAuthSigningKeysService);
      const authorization = `Bearer ${build()}`;
      const request = {} as Parameters<OAuthGrantsController['list']>[5];

      for (const route of [
        () => controller.list(authorization, undefined, undefined, undefined, undefined, request),
        () => controller.revoke(authorization, undefined, 'grant-1', request),
      ]) {
        const error = await route().then(() => undefined, (e: unknown) => e);
        expect(error).toBeInstanceOf(HttpException);
        expect((error as HttpException).getStatus()).toBe(401);
      }
      expect(consentQuery).not.toHaveBeenCalled();
    });

    it('CONTROL: the consent identity check accepts an API access token', async () => {
      await expect(consent.authenticate(`Bearer ${await accessToken()}`)).resolves.toEqual({ userId: USER, authTime: NOW_SECONDS, sessionStart: NOW_SECONDS, assurance: 'aal1' });
      await expect(consent.authenticate(`Bearer ${handSigned()}`)).resolves.toMatchObject({ userId: USER });
    });
  });

  describe('AC-27: ?token= carries API access tokens only', () => {
    it('answers 401 TOKEN_NOT_ACCEPTED for a PAT that the PAT store would resolve, without a PAT lookup', async () => {
      await expectRefusal(call({ queryToken: PAT }).pending, 401, TOKEN_NOT_ACCEPTED);
      expect(prisma.authPat.findFirst).not.toHaveBeenCalled();
      expectTokenRejectionLogged('token_type', PAT);
    });

    it('answers 401 TOKEN_NOT_ACCEPTED for an execution token on a route that accepts execution tokens', async () => {
      reflector.getAllAndOverride.mockImplementation(() => true);
      const { executionToken } = await jwt.signSkillDistributionExecution(executionClaims());

      await expectRefusal(call({ queryToken: executionToken }).pending, 401, TOKEN_NOT_ACCEPTED);
      expectTokenRejectionLogged('issuer', executionToken);
    });
  });

  describe('AC-14, AC-21: the refresh endpoint accepts refresh tokens only', () => {
    it.each<[string, () => Promise<string> | string]>([
      ['an API access token', () => accessToken()],
      ['the Supabase access token shape', supabaseShaped],
      ['a pre-deploy refresh token (AC-21)', legacyRefresh],
      ['a pre-deploy access token (AC-21)', legacyAccess],
      ['a refresh-typed token with a foreign iss', () => handSigned({ typ: 'refresh', iss: 'https://evil.example' }, API_PRIVATE_KEY, '7d')],
      ['a refresh-typed token with a foreign aud', () => handSigned({ typ: 'refresh', aud: 'authenticated' }, API_PRIVATE_KEY, '7d')],
      ['a refresh-typed token without auth_time', () => handSigned({ typ: 'refresh', auth_time: undefined }, API_PRIVATE_KEY, '7d')],
      ['a refresh-typed token signed with another P-256 key', () => handSigned({ typ: 'refresh' }, OTHER_API_PRIVATE_KEY, '7d')],
      ['a refresh-typed token with another kid', () => handSigned({ typ: 'refresh' }, API_PRIVATE_KEY, '7d', 'another-kid')],
      ['a refresh token HS256-signed with the Supabase secret value (D-08)', supabaseSecretRefresh],
    ])('answers 401 "Invalid token" for %s and issues nothing', async (_label, build) => {
      const token = await build();
      sign.mockClear();
      signRefreshToken.mockClear();

      await expectRefusal(refresh(token), 401, INVALID_TOKEN);
      expectNothingIssued();
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('AC-24, BR-09: a session lives 30 days from its last authentication', () => {
    it('answers 401 SESSION_EXPIRED 30 days and 1 s after auth_time, before any database call', async () => {
      const token = await refreshToken({ authTime: NOW_SECONDS - 30 * DAY - 1 });
      sign.mockClear();
      signRefreshToken.mockClear();

      await expectRefusal(refresh(token), 401, SESSION_EXPIRED);
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expectNothingIssued();
      expectRefreshRejectionLogged('session_expired', token);
    });

    it('refreshes exactly 30 days after auth_time and the new tokens keep it', async () => {
      const authTime = NOW_SECONDS - 30 * DAY;

      const result = await refresh(await refreshToken({ authTime }));

      expect(decoded(result.accessToken)).toMatchObject({ typ: 'access', auth_time: authTime });
      expect(decoded(result.refreshToken)).toMatchObject({ typ: 'refresh', auth_time: authTime });
    });

    it('carries auth_time through a chain of refreshes instead of resetting it to now', async () => {
      const authTime = NOW_SECONDS - 10 * DAY;
      const first = await refresh(await refreshToken({ authTime }));
      now += DAY * 1000;

      const second = await refresh(first.refreshToken);

      expect(decoded(second.accessToken).auth_time).toBe(authTime);
      expect(decoded(second.refreshToken).auth_time).toBe(authTime);
    });
  });

  describe('AC-24, BR-09, D-16: MFA completion and social login take auth_time from the Supabase amr evidence (ALY-192.7)', () => {
    const INVALID_SOCIAL_LOGIN = { statusCode: 401, message: 'Invalid social login token', error: 'Unauthorized' };
    /** A session with a second factor always began with a first one; a social login is proved by its `oauth` entry alone. */
    const withPassword = (method: string, timestamp: number) => (method === 'totp' ? [{ method: 'password', timestamp }] : []);
    const completeMfa = () => auth.completeMfa(SUPABASE_TOKEN, { correlationId: 'corr-1' }) as Promise<{ accessToken: string; refreshToken: string }>;
    const socialLogin = () => auth.socialLogin({ supabaseAccessToken: SUPABASE_TOKEN }, { correlationId: 'corr-1' }) as Promise<{ accessToken: string; refreshToken: string }>;
    const supabaseSaysAmr = (amr: unknown) =>
      supabase.validateSupabaseTokenAndGetAal.mockResolvedValue({ userId: USER, email: 'user@example.test', aal: 'aal2', provider: 'google', emailConfirmed: true, amr });

    it.each<[string, () => Promise<unknown>, string]>([
      ['MFA completion', completeMfa, 'totp'],
      ['social login', socialLogin, 'oauth'],
    ])('%s answers 401 SESSION_EXPIRED for evidence 30 days and 1 s old and issues nothing', async (_label, issue, method) => {
      supabaseSaysAmr([...withPassword(method, NOW_SECONDS - 30 * DAY - 1), { method, timestamp: NOW_SECONDS - 30 * DAY - 1 }]);

      await expectRefusal(issue(), 401, SESSION_EXPIRED);
      expectNothingIssued();
      expect(JSON.stringify(logWarn.mock.calls)).not.toContain(String(NOW_SECONDS - 30 * DAY - 1));
    });

    it.each<[string, () => Promise<unknown>, string]>([
      ['MFA completion', completeMfa, 'totp'],
      ['social login', socialLogin, 'oauth'],
    ])('%s accepts evidence exactly 30 days old', async (_label, issue, method) => {
      supabaseSaysAmr([...withPassword(method, NOW_SECONDS - 30 * DAY), { method, timestamp: NOW_SECONDS - 30 * DAY }]);

      const issued = (await issue()) as { accessToken: string };

      expect(decoded(issued.accessToken).auth_time).toBe(NOW_SECONDS - 30 * DAY);
    });

    it('MFA completion stamps mfaVerifiedAt and auth_time from the newest valid totp entry', async () => {
      const totpAt = NOW_SECONDS - 3600.5;
      supabaseSaysAmr([
        { method: 'password', timestamp: NOW_SECONDS - 10 },
        { method: 'totp', timestamp: NOW_SECONDS - 5 * DAY },
        { method: 'totp', timestamp: totpAt },
        { method: 'totp', timestamp: NOW_SECONDS + 61 },
        { method: 'totp', timestamp: 'not-a-number' },
        { method: 'mfa/totp', timestamp: NOW_SECONDS },
      ]);

      const issued = await completeMfa();

      for (const token of [issued.accessToken, issued.refreshToken]) {
        expect(decoded(token)).toMatchObject({ auth_time: Math.floor(totpAt), mfaVerifiedAt: new Date(totpAt * 1000).toISOString() });
      }
    });

    it.each<[string, unknown]>([
      ['no amr', undefined],
      ['a password-only amr', [{ method: 'password', timestamp: NOW_SECONDS }]],
      ['a totp entry 61 s in the future', [{ method: 'totp', timestamp: NOW_SECONDS + 61 }]],
      ['an mfa/totp entry', [{ method: 'mfa/totp', timestamp: NOW_SECONDS }]],
      ['a totp entry with a string timestamp', [{ method: 'totp', timestamp: String(NOW_SECONDS) }]],
    ])('MFA completion refuses an aal2 token with %s and issues nothing', async (_label, amr) => {
      supabaseSaysAmr(amr);

      const error = await completeMfa().then(() => undefined, (e: unknown) => e);

      expect((error as HttpException).getStatus()).toBe(401);
      expectNothingIssued();
    });

    it.each<[string, string]>([['oauth', 'oauth'], ['password', 'password']])(
      'social login stamps auth_time from the newest valid %s entry',
      async (_label, method) => {
        const evidenceAt = NOW_SECONDS - 10 * DAY + 0.75;
        supabaseSaysAmr([
          { method, timestamp: NOW_SECONDS - 20 * DAY },
          { method, timestamp: evidenceAt },
          { method, timestamp: NOW_SECONDS + 61 },
          { method: 'totp', timestamp: NOW_SECONDS },
        ]);

        const issued = await socialLogin();

        expect(decoded(issued.accessToken).auth_time).toBe(Math.floor(evidenceAt));
        expect(decoded(issued.refreshToken).auth_time).toBe(Math.floor(evidenceAt));
      },
    );

    it.each<[string, () => void]>([
      ['the Supabase token is invalid', () => supabase.validateSupabaseTokenAndGetAal.mockRejectedValue(new Error('Invalid Supabase token'))],
      ['the token has no email', () => supabase.validateSupabaseTokenAndGetAal.mockResolvedValue({ userId: USER, email: undefined, aal: 'aal1', amr: [{ method: 'oauth', timestamp: NOW_SECONDS }] })],
      ['the amr has no oauth or password entry', () => supabaseSaysAmr([{ method: 'otp', timestamp: NOW_SECONDS }, { method: 'totp', timestamp: NOW_SECONDS }])],
      ['the amr is missing', () => supabaseSaysAmr(undefined)],
      ['the only oauth entry is 61 s in the future', () => supabaseSaysAmr([{ method: 'oauth', timestamp: NOW_SECONDS + 61 }])],
    ])('social login answers 401 "Invalid social login token" when %s and issues nothing', async (_label, arrange) => {
      arrange();

      await expectRefusal(socialLogin(), 401, INVALID_SOCIAL_LOGIN);
      expectNothingIssued();
    });

    it.each<[string, () => Promise<unknown>, string]>([
      ['MFA completion', completeMfa, 'totp'],
      ['social login', socialLogin, 'oauth'],
    ])('a %s session refreshes exactly 30 days after the evidence and is refused 1 s later', async (_label, issue, method) => {
      // Issued now from evidence 30 days minus 60 s old, so both refreshes fall inside the refresh token's own lifetime.
      const evidenceAt = NOW_SECONDS - 30 * DAY + 60;
      supabaseSaysAmr([...withPassword(method, evidenceAt), { method, timestamp: evidenceAt }]);
      const issued = (await issue()) as { refreshToken: string };

      now = (evidenceAt + 30 * DAY) * 1000;
      const renewed = await refresh(issued.refreshToken);
      expect(decoded(renewed.accessToken).auth_time).toBe(evidenceAt);

      now += 1000;
      sign.mockClear();
      signRefreshToken.mockClear();
      await expectRefusal(refresh(renewed.refreshToken), 401, SESSION_EXPIRED);
      expectNothingIssued();
    });
  });

  describe('AC-15, BR-06: MFA assurance on the bearer', () => {
    beforeEach(() => {
      tenantMfaRequired = true;
      supabase.listMfaFactors.mockResolvedValue({ factors: [{ factor_type: 'totp', status: 'verified' }] });
    });

    it.each<[string, Record<string, unknown>]>([
      ['without mfaVerifiedAt', {}],
      ['with an unparseable mfaVerifiedAt', { mfaVerifiedAt: 'not-a-date' }],
      ['with an mfaVerifiedAt 61 s in the future', { mfaVerifiedAt: new Date(NOW_MS + 61_000).toISOString() }],
      ['with the epoch as mfaVerifiedAt', { mfaVerifiedAt: new Date(0).toISOString() }],
    ])('answers 401 MFA_VERIFICATION_REQUIRED for an enrolled user %s', async (_label, claims) => {
      const token = await accessToken(claims);

      await expectRefusal(call({ authorization: `Bearer ${token}` }).pending, 401, MFA_VERIFICATION_REQUIRED);
      expect(logWarn).toHaveBeenCalledWith('auth.rejected', {
        service: 'AuthGuard',
        method: 'canActivate',
        user: { id: USER },
        data: { event: 'auth.rejected', reason: 'mfa_verification_required', principal: 'jwt', route: ROUTE },
      });
      const logged = JSON.stringify(logWarn.mock.calls);
      expect(logged).not.toContain(token);
      expect(logged).not.toContain(CLIENT_IP);
    });

    it.each<[string, string]>([
      ['a past mfaVerifiedAt', new Date(NOW_MS - 3_600_000).toISOString()],
      ['an mfaVerifiedAt exactly 60 s in the future', new Date(NOW_MS + 60_000).toISOString()],
    ])('serves an enrolled user with %s', async (_label, mfaVerifiedAt) => {
      const { req, pending } = call({ authorization: `Bearer ${await accessToken({ mfaVerifiedAt })}` });

      await expect(pending).resolves.toBe(true);
      expect(req.user).toMatchObject({ userId: USER, tenantMfaRequired: true, mfaVerifiedAt });
    });

    it('serves a user without a factor in a tenant that does not require MFA, without a factor lookup', async () => {
      tenantMfaRequired = false;

      await expect(call({ authorization: `Bearer ${await accessToken()}` }).pending).resolves.toBe(true);
      expect(supabase.listMfaFactors).not.toHaveBeenCalled();
    });

    it('refuses the session when the factor lookup fails and logs mfa_lookup_failed with the user id only (D-19)', async () => {
      supabase.listMfaFactors.mockRejectedValue(new Error('upstream detail that must stay out of logs'));

      await expect(call({ authorization: `Bearer ${await accessToken()}` }).pending).rejects.toThrow('Authentication is temporarily unavailable');
      expect(logWarn).toHaveBeenCalledWith('mfa_lookup_failed', {
        service: 'AuthGuard',
        method: 'loadUserContext',
        user: { id: USER },
        data: { event: 'mfa_lookup_failed' },
      });
      expect(JSON.stringify(logWarn.mock.calls)).not.toContain('upstream detail');
    });
  });

  describe('AC-15, BR-06, D-19: MFA assurance on refresh', () => {
    beforeEach(() => {
      tenantMfaRequired = true;
      supabase.listMfaFactors.mockResolvedValue({ factors: [{ factor_type: 'totp', status: 'verified' }] });
    });

    it.each<[string, { mfaVerifiedAt?: string }]>([
      ['without mfaVerifiedAt', {}],
      ['with an unparseable mfaVerifiedAt', { mfaVerifiedAt: 'not-a-date' }],
      ['with an mfaVerifiedAt 61 s in the future', { mfaVerifiedAt: new Date(NOW_MS + 61_000).toISOString() }],
    ])('answers 401 MFA_VERIFICATION_REQUIRED for an enrolled user %s and issues nothing', async (_label, claims) => {
      const token = await refreshToken(claims);
      sign.mockClear();
      signRefreshToken.mockClear();

      await expectRefusal(refresh(token), 401, MFA_VERIFICATION_REQUIRED);
      expect(supabase.listMfaFactors).toHaveBeenCalledWith(USER);
      expectNothingIssued();
      expectRefreshRejectionLogged('mfa_verification_required', token);
    });

    it('answers 503 MFA_CHECK_UNAVAILABLE when the factor lookup fails and issues nothing', async () => {
      supabase.listMfaFactors.mockRejectedValue(new Error('upstream detail that must stay out of logs'));
      const token = await refreshToken();
      sign.mockClear();
      signRefreshToken.mockClear();

      await expectRefusal(refresh(token), 503, MFA_CHECK_UNAVAILABLE);
      expectNothingIssued();
      // the factory logs the 503 itself at error level; no auth.rejected refusal entry exists for it
      expect(JSON.stringify(logWarn.mock.calls)).not.toContain('upstream detail');
      expect(JSON.stringify(logWarn.mock.calls)).not.toContain(token);
    });

    it('refreshes a user without a verified factor (the enrollment gate handles them)', async () => {
      supabase.listMfaFactors.mockResolvedValue({ factors: [{ factor_type: 'totp', status: 'unverified' }] });

      const result = await refresh(await refreshToken());

      expect(decoded(result.accessToken)).toMatchObject({ typ: 'access', sub: USER });
    });

    it('refreshes a token with a valid mfaVerifiedAt without a factor lookup and keeps it', async () => {
      const mfaVerifiedAt = new Date(NOW_MS - 3_600_000).toISOString();

      const result = await refresh(await refreshToken({ mfaVerifiedAt }));

      expect(supabase.listMfaFactors).not.toHaveBeenCalled();
      expect(decoded(result.accessToken).mfaVerifiedAt).toBe(mfaVerifiedAt);
      expect(decoded(result.refreshToken).mfaVerifiedAt).toBe(mfaVerifiedAt);
    });

    it('refreshes without a factor lookup when the tenant does not require MFA', async () => {
      tenantMfaRequired = false;

      await refresh(await refreshToken());

      expect(supabase.listMfaFactors).not.toHaveBeenCalled();
    });

    it('refuses like the guard when the organization of the session requires MFA, so the client never loops between refresh and 401', async () => {
      setMemberships(membership(OTHER_TENANT, 'active', false), membership(TENANT, 'active', true));
      await expectRefusal(call({ authorization: `Bearer ${await accessToken()}` }).pending, 401, MFA_VERIFICATION_REQUIRED);
      const token = await refreshToken();
      sign.mockClear();
      signRefreshToken.mockClear();
      logWarn.mockClear();

      await expectRefusal(refresh(token), 401, MFA_VERIFICATION_REQUIRED);
      expectNothingIssued();
      expectRefreshRejectionLogged('mfa_verification_required', token);
    });

    it('refuses the refresh when another active organization of the person requires MFA', async () => {
      setMemberships(membership(TENANT, 'active', false), membership(OTHER_TENANT, 'active', true));
      const token = await refreshToken();
      sign.mockClear();
      signRefreshToken.mockClear();

      await expectRefusal(refresh(token), 401, MFA_VERIFICATION_REQUIRED);
      expectNothingIssued();
    });

    it('refreshes without a factor lookup when no active membership requires MFA', async () => {
      setMemberships(membership(TENANT, 'active', false), membership(OTHER_TENANT, 'suspended', true));

      const result = await refresh(await refreshToken());

      expect(supabase.listMfaFactors).not.toHaveBeenCalled();
      expect(decoded(result.accessToken)).toMatchObject({ typ: 'access', sub: USER, tenantId: TENANT });
    });
  });

  describe('AC-16: the five issuers mint typed tokens that round-trip', () => {
    const issuers: Array<[string, () => Promise<unknown>]> = [
      ['password login', () => auth.login({ email: 'user@example.test', password: 'Password123!' }, { correlationId: 'corr-1' })],
      ['social login', () => auth.socialLogin({ supabaseAccessToken: SUPABASE_TOKEN }, { correlationId: 'corr-1' })],
      ['MFA completion', () => auth.completeMfa(SUPABASE_TOKEN, { correlationId: 'corr-1' })],
      ['sudo-verify', () => auth.sudoVerify({ userId: USER, tenantId: TENANT }, SUPABASE_TOKEN)],
      ['refresh', async () => refresh(await refreshToken())],
    ];

    it.each(issuers)('%s issues D-07 claims and an integer auth_time, served by AuthGuard and refresh', async (_label, issue) => {
      const issued = (await issue()) as { accessToken?: unknown; refreshToken?: unknown };
      expect(typeof issued.accessToken).toBe('string');
      expect(typeof issued.refreshToken).toBe('string');
      const access = decoded(issued.accessToken);
      const refreshClaims = decoded(issued.refreshToken);

      expect(access).toMatchObject({ sub: USER, tenantId: TENANT, typ: 'access', iss: 'allye-api', aud: 'allye-api' });
      expect(refreshClaims).toMatchObject({ sub: USER, tenantId: TENANT, typ: 'refresh', iss: 'allye-api', aud: 'allye-api' });
      expect(Number.isInteger(access.auth_time)).toBe(true);
      expect(refreshClaims.auth_time).toBe(access.auth_time);
      expectApiSigned(issued.accessToken);
      expectApiSigned(issued.refreshToken);

      const { req, pending } = call({ authorization: `Bearer ${String(issued.accessToken)}` });
      await expect(pending).resolves.toBe(true);
      expect(req.user).toMatchObject({ userId: USER, tenantId: TENANT });

      now += DAY * 1000;
      const renewed = await refresh(String(issued.refreshToken));
      expect(decoded(renewed.accessToken).auth_time).toBe(access.auth_time);
      expect(decoded(renewed.refreshToken).auth_time).toBe(access.auth_time);
      expectApiSigned(renewed.accessToken);
      expectApiSigned(renewed.refreshToken);
    });

    describe('in an MFA-required tenant, for an enrolled user', () => {
      beforeEach(() => {
        tenantMfaRequired = true;
        supabase.listMfaFactors.mockResolvedValue({ factors: [{ factor_type: 'totp', status: 'verified' }] });
        // These issuers stamp mfaVerifiedAt from the real clock: pin Date.now to its next whole second.
        now = Math.ceil(new Date().getTime() / 1000) * 1000;
        supabase.validateSupabaseTokenAndGetAal.mockResolvedValue({
          userId: USER, email: 'user@example.test', aal: 'aal2', amr: [{ method: 'password', timestamp: now / 1000 }, { method: 'totp', timestamp: now / 1000 }],
        });
      });

      it.each(issuers.filter(([label]) => label === 'MFA completion' || label === 'sudo-verify'))(
        '%s tokens are served by AuthGuard and renewed by refresh keeping auth_time and mfaVerifiedAt',
        async (_label, issue) => {
          const issued = (await issue()) as { accessToken: string; refreshToken: string };
          const access = decoded(issued.accessToken);
          expect(typeof access.mfaVerifiedAt).toBe('string');

          const first = call({ authorization: `Bearer ${issued.accessToken}` });
          await expect(first.pending).resolves.toBe(true);
          expect(first.req.user).toMatchObject({ userId: USER, tenantMfaRequired: true, mfaVerifiedAt: access.mfaVerifiedAt });

          now += DAY * 1000;
          const renewed = await refresh(issued.refreshToken);
          for (const token of [renewed.accessToken, renewed.refreshToken]) {
            expect(decoded(token)).toMatchObject({ auth_time: access.auth_time, mfaVerifiedAt: access.mfaVerifiedAt });
          }
          await expect(call({ authorization: `Bearer ${renewed.accessToken}` }).pending).resolves.toBe(true);
        },
      );
    });
  });

  describe('D-08: the API reads only its own key, never the Supabase secret', () => {
    it('never asks the configuration for SUPABASE_JWT_SECRET at startup, signing or verification, though it is still set', async () => {
      jwt.onModuleInit();
      const access = await accessToken();
      const refreshed = await refresh(await refreshToken());
      await expect(call({ authorization: `Bearer ${access}` }).pending).resolves.toBe(true);
      await expect(consent.authenticate(`Bearer ${access}`)).resolves.toMatchObject({ userId: USER });
      await expectRefusal(call({ authorization: `Bearer ${supabaseSecretAccess()}` }).pending, 401, TOKEN_NOT_ACCEPTED);
      expect(await jwt.verifyToken(refreshed.refreshToken)).toMatchObject({ userId: USER });

      const requested = configGet.mock.calls.map(([key]) => key);
      expect(requested).toEqual(expect.arrayContaining(['API_JWT_PRIVATE_KEY', 'API_JWT_KID']));
      expect(requested).not.toContain('SUPABASE_JWT_SECRET');
    });

    it('no file under src/ outside src/test/ names SUPABASE_JWT_SECRET', () => {
      const src = join(__dirname, '..', '..', '..', '..');
      const files = (readdirSync(src, { recursive: true }) as string[])
        .map((relative) => join(src, relative))
        .filter((path) => !path.startsWith(join(src, 'test') + sep) && statSync(path).isFile());

      expect(files.length).toBeGreaterThan(100);
      expect(files).toContain(join(src, 'access', 'jwt', 'jwt.service.ts'));
      expect(files.filter((path) => readFileSync(path, 'utf8').includes('SUPABASE_JWT_SECRET'))).toEqual([]);
    });

    it('neither deploy workflow maps or requires SUPABASE_JWT_SECRET any more (ALY-199 D-13)', () => {
      const workflows = join(__dirname, '..', '..', '..', '..', '..', '..', '..', '.github', 'workflows');
      for (const file of ['api-hml.yml', 'api-prod.yml']) {
        expect(readFileSync(join(workflows, file), 'utf8').includes('SUPABASE_JWT_SECRET')).toBe(false);
      }
    });
  });
});

function executionClaims() {
  return {
    typ: 'skill_distribution_execution' as const,
    actor: USER,
    skillId: 'skill-1',
    distributionId: 'distribution-1',
    releaseId: 'release-1',
    version: '1.0.0',
    origin: null,
    runtime: 'pi',
    target: 'workspace:/repo',
    expectedHash: 'a'.repeat(64),
  };
}
