import { Test, TestingModule } from '@nestjs/testing';
import {
  UnauthorizedException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { AuthBoundaryError } from '../../../../common/http/auth-boundary-error';
import { AuthenticationService, type ConfirmingCaller } from '../../../../access/auth/authentication.service';
import { JwtService } from '../../../../access/jwt/jwt.service';
import { SupabaseService } from '../../../../access/supabase/supabase.service';
import { PrismaService } from '../../../../database/prisma.service';
import { PermissionsService } from '../../../../access/permissions/permissions.service';
import { AccountFailureLimiter } from '../../../../common/security/account-failure-limiter';
import { LoggerService } from '../../../../common/logging/logger.service';
import { I18nService } from 'nestjs-i18n';
import { ConfigService } from '@nestjs/config';
import { PasskeyNoticeService } from '../../../../access/passkeys/passkey-notice.service';
import { MfaTicketService } from '../../../../access/auth-bridge/mfa-ticket.service';
import { JoinPassService } from '../../../../access/auth-bridge/join-pass.service';
import { authBridgeUnavailable } from '../../../../access/auth-bridge/auth-bridge.types';
import { createMockI18nService } from '../../../mocks';
import { PasskeyTable, turnPasskeysOn } from '../../../support/passkey-table';
import {
  TEST_USER_ID,
  TEST_TENANT_ID,
  TEST_TEAM_ID,
  TEST_TENANT_USER_ID,
  TEST_PLAN_ID,
  createMockUserWithTenant,
} from '../../../factories';

// Suppress LoggerService static methods
jest.spyOn(LoggerService, 'logInfo').mockImplementation();
jest.spyOn(LoggerService, 'logDebug').mockImplementation();
jest.spyOn(LoggerService, 'logWarn').mockImplementation();
jest.spyOn(LoggerService, 'logError').mockImplementation();
jest.spyOn(LoggerService, 'logOperationStart').mockImplementation();
jest.spyOn(LoggerService, 'logOperationEnd').mockImplementation();
jest.spyOn(LoggerService, 'logExternalCall').mockImplementation();

const createMockJwtService = () => ({
  sign: jest.fn().mockResolvedValue('mock-access-token'),
  signRefreshToken: jest.fn().mockResolvedValue('mock-refresh-token'),
  verifyToken: jest.fn(),
  verifyBearer: jest.fn(),
});

const createMockSupabaseService = () => ({
  signInWithPassword: jest.fn().mockResolvedValue({
    user: { id: TEST_USER_ID },
    session: { access_token: 'sa-token', refresh_token: 'sr-token' },
  }),
  listMfaFactors: jest.fn().mockResolvedValue({ factors: [] }),
  validateSupabaseTokenAndGetAal: jest.fn(),
  verifyPassword: jest.fn(),
  deleteMfaFactor: jest.fn(),
});

const createMockPrismaService = () => {
  const findUnique = jest.fn();
  return {
    user: {
      findUnique,
      // no row under another spelling of the address
      findMany: jest.fn(async () => []),
      // The identity loader (refresh) reads the same user row as the issuers' findUnique lookups.
      findFirst: jest.fn((args: unknown) => findUnique(args)),
      update: jest.fn().mockResolvedValue({}),
    },
    passkey: new PasskeyTable(),
    auditLog: { createMany: jest.fn() },
    $queryRaw: jest.fn(async () => []),
    $transaction: jest.fn(),
    $executeRaw: jest.fn(),
    endedSession: { deleteMany: jest.fn() },
    tenantUser: {
      findFirst: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
};

const createMockPermissionsService = () => ({
  getPermissionsAsStrings: jest.fn().mockResolvedValue(['projects:select', 'projects:insert']),
});

describe('AuthenticationService', () => {
  let service: AuthenticationService;
  let jwtService: ReturnType<typeof createMockJwtService>;
  let supabaseService: ReturnType<typeof createMockSupabaseService>;
  let prisma: ReturnType<typeof createMockPrismaService>;
  let permissionsService: ReturnType<typeof createMockPermissionsService>;
  let i18nService: ReturnType<typeof createMockI18nService>;
  let tickets: { issue: jest.Mock; consume: jest.Mock };
  let configGet: jest.Mock;
  let passes: { isLinkOf: jest.Mock; issue: jest.Mock };

  beforeEach(async () => {
    jwtService = createMockJwtService();
    supabaseService = createMockSupabaseService();
    prisma = createMockPrismaService();
    permissionsService = createMockPermissionsService();
    i18nService = createMockI18nService();
    tickets = { issue: jest.fn().mockResolvedValue('ticket-1'), consume: jest.fn() };
    // The checks behind the tokens are tested here through the legacy bodies, which are off unless turned on (ALY-368).
    configGet = jest.fn((k: string) => (k === 'AUTH_LEGACY_SUPABASE_TOKENS_ENABLED' ? 'true' : undefined));
    passes = { isLinkOf: jest.fn(async (_user: string, link: string) => link === 'LIVE'), issue: jest.fn().mockResolvedValue('PASS') };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthenticationService,
        { provide: I18nService, useValue: i18nService },
        { provide: JwtService, useValue: jwtService },
        { provide: SupabaseService, useValue: supabaseService },
        { provide: PrismaService, useValue: prisma },
        { provide: PermissionsService, useValue: permissionsService },
        { provide: MfaTicketService, useValue: tickets },
        { provide: PasskeyNoticeService, useValue: { tell: jest.fn() } },
        { provide: JoinPassService, useValue: passes },
        { provide: ConfigService, useValue: { get: configGet } },
        { provide: AccountFailureLimiter, useValue: { isBlocked: () => false, recordFailure: jest.fn(), clear: jest.fn(), keyFor: () => 'acct:test' } },
      ],
    }).compile();

    service = module.get<AuthenticationService>(AuthenticationService);
  });

  // ==================== login() - Success ====================

  describe('login', () => {
    describe('successful login', () => {
      const loginDto = { email: 'test@example.com', password: 'SecurePass123' };
      const mockUser = createMockUserWithTenant();

      beforeEach(() => {
        supabaseService.signInWithPassword.mockResolvedValue({
          user: { id: TEST_USER_ID },
          session: { access_token: 'sa-token', refresh_token: 'sr-token' },
        });
        prisma.user.findUnique.mockResolvedValue(mockUser);
      });

      it('should authenticate with Supabase and return complete response', async () => {
        const result = await service.login(loginDto);

        expect(result).toHaveProperty('accessToken', 'mock-access-token');
        expect(result).toHaveProperty('refreshToken', 'mock-refresh-token');
        expect(result).toHaveProperty('user');
        expect(result).toHaveProperty('tenant');
        expect(result).toHaveProperty('permissions');
      });

      it('signs in also when the "last active" date of the membership cannot be written (ALY-331 D-08)', async () => {
        prisma.tenantUser.updateMany.mockRejectedValue(new Error('database down'));

        await expect(service.login(loginDto)).resolves.toHaveProperty('accessToken', 'mock-access-token');

        expect(prisma.tenantUser.updateMany).toHaveBeenCalledWith({
          where: { user_id: TEST_USER_ID, tenant_id: TEST_TENANT_ID, status: 'active' },
          data: { last_active_at: expect.any(Date) },
        });
        expect(prisma.user.update).not.toHaveBeenCalled();
      });

      // ALY-241 AC-08: only the profile read carries the terms flag
      it('should not carry the terms acceptance flag', async () => {
        const result = await service.login(loginDto);

        expect(result).not.toHaveProperty('termsAcceptanceRequired');
        expect(result).not.toHaveProperty('termsVersions');
      });

      it('should pass email and password to Supabase', async () => {
        await service.login(loginDto);

        expect(supabaseService.signInWithPassword).toHaveBeenCalledWith(
          'test@example.com',
          'SecurePass123',
        );
      });

      it('should generate access token with 15m expiration', async () => {
        await service.login(loginDto);

        expect(jwtService.sign).toHaveBeenCalledWith(
          expect.objectContaining({
            sub: TEST_USER_ID,
            email: 'test@example.com',
            tenantId: TEST_TENANT_ID,
            name: 'Test User',
          }),
          '15m',
        );
      });

      it('should generate refresh token with correct userId and tenantId', async () => {
        await service.login(loginDto);

        expect(jwtService.signRefreshToken).toHaveBeenCalledWith({
          userId: TEST_USER_ID,
          tenantId: TEST_TENANT_ID,
          mfaVerifiedAt: undefined,
          authTime: expect.any(Number),
        });
      });

      it('should include user data in response (id, name, email, tenantId)', async () => {
        const result = await service.login(loginDto) as any;

        expect(result.user).toEqual({
          id: TEST_USER_ID,
          name: 'Test User',
          email: 'test@example.com',
          tenantId: TEST_TENANT_ID,
        });
      });

      it('should include tenant data with plan information', async () => {
        const result = await service.login(loginDto) as any;

        expect(result.tenant).toEqual({
          id: TEST_TENANT_ID,
          name: 'Test Tenant',
          type: 'individual',
          plan: {
            id: TEST_PLAN_ID,
            name: 'Free',
            type: 'free',
          },
        });
      });

      it('should include team data when user has a team', async () => {
        const result = await service.login(loginDto) as any;

        expect(result.team).toEqual({
          id: TEST_TEAM_ID,
          name: 'Test Team',
        });
      });

      it('should omit team from response when user has no team', async () => {
        prisma.user.findUnique.mockResolvedValue(
          createMockUserWithTenant({ team_members: [] }),
        );

        const result = await service.login(loginDto) as any;

        expect(result.team).toBeUndefined();
      });

      it('should include permissions array in response', async () => {
        const result = await service.login(loginDto) as any;

        expect(result.permissions).toEqual(['projects:select', 'projects:insert']);
      });

      it('should handle tenant without plan gracefully', async () => {
        prisma.user.findUnique.mockResolvedValue(
          createMockUserWithTenant({
            tenant_users: [{
              status: 'active',
              id: TEST_TENANT_USER_ID,
              tenant: {
                id: TEST_TENANT_ID,
                name: 'Test Tenant',
                type: 'individual',
                mfa_required: false,
                plan: null,
              },
            }],
          }),
        );

        const result = await service.login(loginDto) as any;

        expect(result.tenant.plan).toBeUndefined();
      });
    });

    // ==================== login() - MFA branches ====================

    describe('login MFA branches', () => {
      const loginDto = { email: 'test@example.com', password: 'SecurePass123' };

      beforeEach(() => {
        supabaseService.signInWithPassword.mockResolvedValue({
          user: { id: TEST_USER_ID },
          session: { access_token: 'sa-token', refresh_token: 'sr-token' },
        });
      });

      it('should return mfaRequired when user has verified TOTP factor', async () => {
        prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant());
        supabaseService.listMfaFactors.mockResolvedValue({
          factors: [{ id: 'f1', factor_type: 'totp', status: 'verified' }],
        });

        const result = await service.login(loginDto) as any;

        expect(result).toEqual({
          mfaRequired: true,
          mfaEnrolled: true,
          mfaTicket: 'ticket-1',
          supabaseAccessToken: 'sa-token',
          supabaseRefreshToken: 'sr-token',
        });
      });

      it('should return mfaRequired with mfaEnrolled=false when tenant requires MFA but not enrolled', async () => {
        prisma.user.findUnique.mockResolvedValue(
          createMockUserWithTenant({
            tenant_users: [{
              status: 'active',
              id: TEST_TENANT_USER_ID,
              tenant: {
                id: TEST_TENANT_ID,
                name: 'Test Tenant',
                type: 'individual',
                mfa_required: true,
                plan: { id: TEST_PLAN_ID, name: 'Free', type: 'free' },
              },
            }],
          }),
        );
        supabaseService.listMfaFactors.mockResolvedValue({ factors: [] });

        const result = await service.login(loginDto) as any;

        expect(result).toEqual({
          mfaRequired: true,
          mfaEnrolled: false,
          mfaTicket: 'ticket-1',
          supabaseAccessToken: 'sa-token',
          supabaseRefreshToken: 'sr-token',
        });
      });

      it('should throw for Email not confirmed errors from Supabase', async () => {
        supabaseService.signInWithPassword.mockRejectedValue(new Error('Email not confirmed'));

        await expect(service.login(loginDto)).rejects.toThrow(UnauthorizedException);
      });

      it('should throw UnauthorizedException when user status is inactive', async () => {
        prisma.user.findUnique.mockResolvedValue(
          createMockUserWithTenant({ status: 'inactive' }),
        );

        await expect(service.login(loginDto)).rejects.toThrow(UnauthorizedException);
      });
    });

    // ==================== login() - Failures ====================

    describe('login failures', () => {
      const loginDto = { email: 'test@example.com', password: 'WrongPass123' };

      it('should throw UnauthorizedException when Supabase returns null user', async () => {
        supabaseService.signInWithPassword.mockResolvedValue({ user: null, session: null });

        await expect(service.login(loginDto)).rejects.toThrow(UnauthorizedException);
      });

      it('should throw UnauthorizedException when Supabase throws unexpected error', async () => {
        supabaseService.signInWithPassword.mockRejectedValue(new Error('Network error'));

        await expect(service.login(loginDto)).rejects.toThrow(UnauthorizedException);
      });

      it('rethrows a GoTrue 429 AuthBoundaryError instead of 401 and does not count a failure (ALY-226 AC-05)', async () => {
        const limiter = (service as unknown as { accountFailureLimiter: { recordFailure: jest.Mock } }).accountFailureLimiter;
        limiter.recordFailure.mockClear();
        supabaseService.signInWithPassword.mockRejectedValue(new AuthBoundaryError('AUTH_PROVIDER_RATE_LIMITED'));

        const err = await service.login(loginDto).catch((e) => e);

        expect(err).toBeInstanceOf(AuthBoundaryError);
        expect(err).not.toBeInstanceOf(UnauthorizedException);
        expect(err.getStatus()).toBe(429);
        expect(limiter.recordFailure).not.toHaveBeenCalled();
      });

      it('should throw UnauthorizedException when user not found locally', async () => {
        supabaseService.signInWithPassword.mockResolvedValue({
          user: { id: TEST_USER_ID },
          session: { access_token: 'sa-token', refresh_token: 'sr-token' },
        });
        prisma.user.findUnique.mockResolvedValue(null);

        await expect(service.login(loginDto)).rejects.toThrow(UnauthorizedException);
      });

      it('should throw UnauthorizedException when user is inactive', async () => {
        supabaseService.signInWithPassword.mockResolvedValue({
          user: { id: TEST_USER_ID },
          session: { access_token: 'sa-token', refresh_token: 'sr-token' },
        });
        prisma.user.findUnique.mockResolvedValue(
          createMockUserWithTenant({ status: 'inactive' }),
        );

        await expect(service.login(loginDto)).rejects.toThrow(UnauthorizedException);
      });

      it('should throw UnauthorizedException when user has no tenant associations', async () => {
        supabaseService.signInWithPassword.mockResolvedValue({
          user: { id: TEST_USER_ID },
          session: { access_token: 'sa-token', refresh_token: 'sr-token' },
        });
        prisma.user.findUnique.mockResolvedValue(
          createMockUserWithTenant({ tenant_users: [] }),
        );

        await expect(service.login(loginDto)).rejects.toThrow(UnauthorizedException);
      });

      it('should throw InternalServerErrorException for unexpected DB error', async () => {
        supabaseService.signInWithPassword.mockResolvedValue({
          user: { id: TEST_USER_ID },
          session: { access_token: 'sa-token', refresh_token: 'sr-token' },
        });
        prisma.user.findUnique.mockRejectedValue(new Error('DB connection lost'));

        await expect(service.login(loginDto)).rejects.toThrow(InternalServerErrorException);
      });

      it('should translate error message for invalid credentials via i18n', async () => {
        supabaseService.signInWithPassword.mockResolvedValue({ user: null, session: null });

        try {
          await service.login(loginDto);
        } catch {
          // Expected to throw
        }

        expect(i18nService.translate).toHaveBeenCalledWith('auth.login.invalid_credentials');
      });
    });
  });

  // ==================== refreshToken() ====================

  describe('refreshToken', () => {
    // auth_time of the session being refreshed (seconds); refresh carries it (ALY-192 BR-09)
    const AUTH_TIME = Math.floor(Date.now() / 1000) - 3600;

    describe('successful refresh', () => {
      const refreshDto = { refreshToken: 'valid-refresh-token' };
      const mockUser = createMockUserWithTenant();

      beforeEach(() => {
        jwtService.verifyToken.mockResolvedValue({
          userId: TEST_USER_ID,
          email: 'test@example.com',
          tenantId: TEST_TENANT_ID,
          name: 'Test User',
          authTime: AUTH_TIME,
        });
        prisma.user.findUnique.mockResolvedValue(mockUser);
      });

      it('should carry auth_time and mfaVerifiedAt from the old refresh token into both new tokens', async () => {
        const mfaVerifiedAt = '2026-10-22T10:00:00.000Z';
        jwtService.verifyToken.mockResolvedValue({ userId: TEST_USER_ID, tenantId: TEST_TENANT_ID, mfaVerifiedAt, authTime: AUTH_TIME });

        await service.refreshToken(refreshDto);

        expect(jwtService.sign).toHaveBeenCalledWith({
          sub: TEST_USER_ID,
          email: 'test@example.com',
          tenantId: TEST_TENANT_ID,
          name: 'Test User',
          mfaVerifiedAt,
          auth_time: AUTH_TIME,
        });
        expect(jwtService.signRefreshToken).toHaveBeenCalledWith({
          userId: TEST_USER_ID,
          tenantId: TEST_TENANT_ID,
          mfaVerifiedAt,
          authTime: AUTH_TIME,
        });
      });

      it('should verify the refresh token and return new tokens', async () => {
        const result = await service.refreshToken(refreshDto);

        expect(result).toHaveProperty('accessToken', 'mock-access-token');
        expect(result).toHaveProperty('refreshToken', 'mock-refresh-token');
        expect(result).toHaveProperty('user');
      });

      it('should perform token rotation (new refresh token on each refresh)', async () => {
        const result = await service.refreshToken(refreshDto);

        expect(jwtService.signRefreshToken).toHaveBeenCalled();
        expect(result.refreshToken).toBe('mock-refresh-token');
      });

      it('should return updated user data from database', async () => {
        const result = await service.refreshToken(refreshDto);

        expect(result.user).toEqual({
          id: TEST_USER_ID,
          name: 'Test User',
          email: 'test@example.com',
          tenantId: TEST_TENANT_ID,
        });
      });
    });

    describe('refresh failures', () => {
      it('should throw UnauthorizedException when token is invalid (null)', async () => {
        jwtService.verifyToken.mockResolvedValue(null);

        await expect(
          service.refreshToken({ refreshToken: 'invalid-token' }),
        ).rejects.toThrow(UnauthorizedException);
      });

      it('should throw UnauthorizedException when decoded token has no userId', async () => {
        jwtService.verifyToken.mockResolvedValue({
          userId: null,
          email: 'a@b.com',
          tenantId: 't1',
          name: 'Test',
        });

        await expect(
          service.refreshToken({ refreshToken: 'bad-token' }),
        ).rejects.toThrow(UnauthorizedException);
      });

      it('should throw UnauthorizedException when user not found in DB', async () => {
        jwtService.verifyToken.mockResolvedValue({
          userId: TEST_USER_ID,
          email: 'a@b.com',
          tenantId: TEST_TENANT_ID,
          name: 'Test',
          authTime: AUTH_TIME,
        });
        prisma.user.findUnique.mockResolvedValue(null);

        await expect(
          service.refreshToken({ refreshToken: 'valid-but-no-user' }),
        ).rejects.toThrow(UnauthorizedException);
      });

      it('should throw UnauthorizedException when user is inactive', async () => {
        jwtService.verifyToken.mockResolvedValue({
          userId: TEST_USER_ID,
          email: 'a@b.com',
          tenantId: TEST_TENANT_ID,
          name: 'Test',
          authTime: AUTH_TIME,
        });
        prisma.user.findUnique.mockResolvedValue(
          createMockUserWithTenant({ status: 'suspended' }),
        );

        await expect(
          service.refreshToken({ refreshToken: 'suspended-user' }),
        ).rejects.toThrow(UnauthorizedException);
      });

      it('should throw UnauthorizedException when user has no tenant', async () => {
        jwtService.verifyToken.mockResolvedValue({
          userId: TEST_USER_ID,
          email: 'a@b.com',
          tenantId: TEST_TENANT_ID,
          name: 'Test',
          authTime: AUTH_TIME,
        });
        prisma.user.findUnique.mockResolvedValue(
          createMockUserWithTenant({ tenant_users: [] }),
        );

        await expect(
          service.refreshToken({ refreshToken: 'no-tenant' }),
        ).rejects.toThrow(UnauthorizedException);
      });

      it('should throw "Invalid token" without a DB call when the decoded token has no auth_time', async () => {
        jwtService.verifyToken.mockResolvedValue({ userId: TEST_USER_ID, tenantId: TEST_TENANT_ID });

        await expect(service.refreshToken({ refreshToken: 'no-auth-time' })).rejects.toMatchObject({
          status: 401,
          response: { statusCode: 401, message: 'Invalid token', error: 'Unauthorized' },
        });
        expect(prisma.user.findUnique).not.toHaveBeenCalled();
        expect(jwtService.sign).not.toHaveBeenCalled();
      });

      it('should log SESSION_EXPIRED only as auth.rejected, without the IP warn of the shared catch', async () => {
        const logWarn = LoggerService.logWarn as unknown as jest.Mock;
        jwtService.verifyToken.mockResolvedValue({ userId: TEST_USER_ID, tenantId: TEST_TENANT_ID, authTime: Math.floor(Date.now() / 1000) - 31 * 86400 });

        await expect(service.refreshToken({ refreshToken: 'old-session' }, { ip: '203.0.113.9' })).rejects.toMatchObject({
          status: 401,
          response: { code: 'SESSION_EXPIRED', message: 'Your session has expired; sign in again.' },
        });
        expect(logWarn).toHaveBeenCalledTimes(1);
        expect(logWarn).toHaveBeenCalledWith('auth.rejected', expect.objectContaining({ data: expect.objectContaining({ reason: 'session_expired' }) }));
        expect(JSON.stringify(logWarn.mock.calls)).not.toContain('203.0.113.9');
        expect(prisma.user.findUnique).not.toHaveBeenCalled();
      });

      describe('infrastructure failures answer 503 (ALY-278)', () => {
        const decodedOk = () => jwtService.verifyToken.mockResolvedValue({
          userId: TEST_USER_ID, email: 'a@b.com', tenantId: TEST_TENANT_ID, name: 'Test', authTime: AUTH_TIME,
        });
        const expectUnavailable = async (promise: Promise<unknown>) => {
          const error = await promise.then(() => undefined, (e) => e);
          expect(error).toBeInstanceOf(AuthBoundaryError);
          expect(error.getStatus()).toBe(503);
          expect(error.getResponse()).toMatchObject({ code: 'AUTH_REFRESH_UNAVAILABLE' });
        };

        it('answers 503 AUTH_REFRESH_UNAVAILABLE when the first database read fails', async () => {
          decodedOk();
          prisma.user.findFirst.mockRejectedValue(new Error('DB crashed'));
          await expectUnavailable(service.refreshToken({ refreshToken: 'db-error' }));
          expect(jwtService.sign).not.toHaveBeenCalled();
        });

        it('answers 503 for a P2024 pool timeout', async () => {
          decodedOk();
          prisma.user.findFirst.mockRejectedValue(Object.assign(new Error('Timed out fetching a new connection from the pool'), { code: 'P2024' }));
          await expectUnavailable(service.refreshToken({ refreshToken: 'pool' }));
        });

        it('answers 503 and returns no token when signing fails', async () => {
          decodedOk();
          prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant());
          jwtService.sign.mockRejectedValue(new Error('signing key unavailable'));
          await expectUnavailable(service.refreshToken({ refreshToken: 'sign' }));
        });

        it('answers 503 and returns no token when the permissions read fails after signing', async () => {
          decodedOk();
          prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant());
          permissionsService.getPermissionsAsStrings.mockRejectedValue(new Error('permissions db down'));
          const result = await service.refreshToken({ refreshToken: 'perm' }).then((v) => v, (e) => e);
          expect(jwtService.sign).toHaveBeenCalled();
          expect(result).toBeInstanceOf(AuthBoundaryError);
          expect(result).not.toHaveProperty('accessToken');
          expect(result.getStatus()).toBe(503);
        });

        it('gives the revoked user 401 when the same token is retried after the failure ended', async () => {
          decodedOk();
          prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant());
          permissionsService.getPermissionsAsStrings.mockRejectedValueOnce(new Error('permissions db down'));
          await expectUnavailable(service.refreshToken({ refreshToken: 'retry' }));
          prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant({ status: 'suspended' }));
          await expect(service.refreshToken({ refreshToken: 'retry' })).rejects.toMatchObject({
            status: 401,
            response: { code: 'USER_INACTIVE' },
          });
        });

        it('passes a ForbiddenException thrown inside the try unchanged', async () => {
          decodedOk();
          const forbidden = new ForbiddenException('nope');
          prisma.user.findFirst.mockRejectedValue(forbidden);
          await expect(service.refreshToken({ refreshToken: 'f' })).rejects.toBe(forbidden);
        });

        it('passes a BadRequestException thrown inside the try unchanged', async () => {
          const bad = new BadRequestException('bad');
          jwtService.verifyToken.mockRejectedValue(bad);
          await expect(service.refreshToken({ refreshToken: 'b' })).rejects.toBe(bad);
        });

        it('passes an AuthBoundaryError built on the path unchanged', async () => {
          decodedOk();
          const boundary = new AuthBoundaryError('MFA_CHECK_UNAVAILABLE');
          prisma.user.findFirst.mockRejectedValue(boundary);
          await expect(service.refreshToken({ refreshToken: 'm' })).rejects.toBe(boundary);
        });

        describe('MFA factor lookup failure (ALY-278 D-15)', () => {
          const arrange = () => {
            decodedOk();
            jest.spyOn(service as unknown as { refreshIdentity: () => Promise<unknown> }, 'refreshIdentity')
              .mockResolvedValue({ tenantId: TEST_TENANT_ID, allowedTenants: [{ mfaRequired: true }] });
            prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant());
          };

          it.each([
            ['a network error', new Error('Network error')],
            ['a GoTrue 401-style error', Object.assign(new Error('Invalid API key'), { status: 401 })],
            ['a GoTrue 404-style error', Object.assign(new Error('User not found'), { status: 404 })],
          ])('answers 503 MFA_CHECK_UNAVAILABLE for %s and mints nothing', async (_label, failure) => {
            arrange();
            supabaseService.listMfaFactors.mockRejectedValue(failure);
            const error = await service.refreshToken({ refreshToken: 'mfa' }).then(() => undefined, (e) => e);
            expect(error).toBeInstanceOf(AuthBoundaryError);
            expect(error.getStatus()).toBe(503);
            expect(error.getResponse()).toEqual({ code: 'MFA_CHECK_UNAVAILABLE', message: expect.not.stringContaining('sign in again') });
            expect(jwtService.sign).not.toHaveBeenCalled();
            expect(jwtService.signRefreshToken).not.toHaveBeenCalled();
          });

          it('keeps 401 MFA_VERIFICATION_REQUIRED when a verified factor exists', async () => {
            arrange();
            supabaseService.listMfaFactors.mockResolvedValue({ factors: [{ id: 'f1', factor_type: 'totp', status: 'verified' }] });
            await expect(service.refreshToken({ refreshToken: 'mfa' })).rejects.toMatchObject({
              status: 401,
              response: { code: 'MFA_VERIFICATION_REQUIRED' },
            });
          });
        });

        it('keeps status and code of a refusal, 401 Invalid token for a bad signature', async () => {
          jwtService.verifyToken.mockRejectedValue(new UnauthorizedException('Invalid token'));
          await expect(service.refreshToken({ refreshToken: 'x' })).rejects.toMatchObject({
            status: 401,
            response: { message: 'Invalid token' },
          });
        });

        it('logs the invalid_token refusal (verifyToken resolves null) without the IP', async () => {
          const logWarn = LoggerService.logWarn as unknown as jest.Mock;
          const logError = LoggerService.logError as unknown as jest.Mock;
          logWarn.mockClear();
          logError.mockClear();
          jwtService.verifyToken.mockResolvedValue(null);
          await expect(service.refreshToken({ refreshToken: 'tok-456' }, { ip: '203.0.113.9' })).rejects.toMatchObject({
            status: 401,
            response: { message: 'Invalid token' },
          });
          expect(logWarn).toHaveBeenCalled();
          const logged = JSON.stringify([...logWarn.mock.calls, ...logError.mock.calls]);
          expect(logged).not.toContain('203.0.113.9');
          expect(logged).not.toContain('tok-456');
        });

        it('logs a 503 and a refusal without token, IP or raw error message', async () => {
          const logWarn = LoggerService.logWarn as unknown as jest.Mock;
          const logError = LoggerService.logError as unknown as jest.Mock;
          logWarn.mockClear();
          logError.mockClear();
          decodedOk();
          prisma.user.findFirst.mockRejectedValueOnce(new Error('SECRET-RAW-MESSAGE'));
          await expectUnavailable(service.refreshToken({ refreshToken: 'tok-123' }, { ip: '203.0.113.9' }));
          jwtService.verifyToken.mockRejectedValueOnce(new UnauthorizedException('Invalid token'));
          await service.refreshToken({ refreshToken: 'tok-123' }, { ip: '203.0.113.9' }).catch(() => undefined);
          const logged = JSON.stringify([...logWarn.mock.calls, ...logError.mock.calls]);
          expect(logged).not.toContain('tok-123');
          // the catch itself logs no raw message; the factory's error-level entry carries the sanitized cause
          expect(JSON.stringify(logWarn.mock.calls)).not.toContain('SECRET-RAW-MESSAGE');
          expect(logError).toHaveBeenCalledWith('auth_refresh.unavailable', expect.objectContaining({ data: expect.objectContaining({ site: 'refresh-token', causeClass: 'Error' }) }));
          expect(logged).not.toContain('203.0.113.9');
        });
      });
    });
  });

  // ==================== logout() ====================

  describe('logout', () => {
    describe('successful logout', () => {
      it('should verify token and return success message', async () => {
        jwtService.verifyToken.mockResolvedValue({
          userId: TEST_USER_ID,
          email: 'test@example.com',
          tenantId: TEST_TENANT_ID,
          name: 'Test User',
          authTime: 1_800_000_000,
        });

        const result = await service.logout({ token: 'valid-token' });

        expect(result).toEqual({ message: 'Logout completed successfully.' });
        expect(jwtService.verifyToken).toHaveBeenCalledWith('valid-token');
        expect(prisma.$executeRaw).toHaveBeenCalledWith(expect.anything(), BigInt(1_800_000_000), TEST_USER_ID);
      });
    });

    describe('logout failures', () => {
      it('should throw UnauthorizedException when token is invalid', async () => {
        jwtService.verifyToken.mockResolvedValue(null);

        await expect(
          service.logout({ token: 'invalid-token' }),
        ).rejects.toThrow(UnauthorizedException);
      });

      it('should throw InternalServerErrorException for unexpected errors', async () => {
        jwtService.verifyToken.mockRejectedValue(new Error('Unexpected'));

        await expect(
          service.logout({ token: 'error-token' }),
        ).rejects.toThrow(InternalServerErrorException);
      });
    });
  });

  // ==================== socialLogin() ====================

  describe('socialLogin', () => {
    const socialDto = { supabaseAccessToken: 'sb-access-token' };
    const supabaseSays = (identity: { userId: string; email: string | null } | null, extra: Record<string, unknown> = {}) =>
      supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue(
        identity && {
          ...identity,
          aal: 'aal1',
          provider: 'google',
          emailConfirmed: true,
          amr: [{ method: 'oauth', timestamp: Math.floor(Date.now() / 1000) - 60 }],
          ...extra,
        },
      );
    const mockUser = createMockUserWithTenant({ email: 'social@example.com' });

    describe('successful social login', () => {
      beforeEach(() => {
        supabaseSays({ userId: 'sb-user-id', email: 'test@example.com' });
        prisma.user.findUnique.mockResolvedValue(mockUser);
        supabaseService.listMfaFactors.mockResolvedValue({ factors: [] });
      });

      it('should authenticate via Supabase token and return tokens', async () => {
        const result = await service.socialLogin(socialDto) as any;

        expect(result).toHaveProperty('accessToken', 'mock-access-token');
        expect(result).toHaveProperty('refreshToken', 'mock-refresh-token');
        expect(result).toHaveProperty('user');
        expect(result).toHaveProperty('tenant');
        expect(result).toHaveProperty('permissions');
      });

      it('should include teams array in response', async () => {
        const result = await service.socialLogin(socialDto) as any;

        expect(result.teams).toEqual([
          { id: TEST_TEAM_ID, name: 'Test Team', prefix: 'TEST', role: 'member' },
        ]);
      });
    });

    describe('social login MFA branches', () => {
      it('should return mfaRequired when user has verified factor', async () => {
        supabaseSays({ userId: 'sb-id', email: 'test@example.com' });
        prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant());
        supabaseService.listMfaFactors.mockResolvedValue({
          factors: [{ id: 'f1', factor_type: 'totp', status: 'verified' }],
        });

        const result = await service.socialLogin(socialDto) as any;

        expect(result).toEqual({ mfaRequired: true, mfaEnrolled: true });
      });

      it('should return mfaRequired when tenant requires MFA (not enrolled)', async () => {
        supabaseSays({ userId: 'sb-id', email: 'test@example.com' });
        prisma.user.findUnique.mockResolvedValue(
          createMockUserWithTenant({
            tenant_users: [{
              status: 'active',
              id: TEST_TENANT_USER_ID,
              tenant: { id: TEST_TENANT_ID, name: 'T', type: 'individual', mfa_required: true, plan: null },
            }],
          }),
        );
        supabaseService.listMfaFactors.mockResolvedValue({ factors: [] });

        const result = await service.socialLogin(socialDto) as any;

        expect(result).toEqual({ mfaRequired: true, mfaEnrolled: false });
      });
    });

    describe('ALY-247.5 legacy social-login (AC-10, AC-24, BR-16, D-65)', () => {
      const flag = (value: string) =>
        configGet.mockImplementation((k: string) => (k === 'AUTH_LEGACY_SUPABASE_TOKENS_ENABLED' ? value : undefined));

      it('answers 410 LEGACY_AUTH_DISABLED with the flag off, without touching Supabase or the database', async () => {
        flag('false');
        await expect(service.socialLogin(socialDto)).rejects.toMatchObject({
          status: 410,
          response: { statusCode: 410, code: 'LEGACY_AUTH_DISABLED' },
        });
        expect(supabaseService.validateSupabaseTokenAndGetAal).not.toHaveBeenCalled();
        expect(prisma.user.findUnique).not.toHaveBeenCalled();
      });

      it('with the flag on logs legacy_token_path_hit with the path name only', async () => {
        flag('true');
        supabaseSays({ userId: 'sb-user-id', email: 'test@example.com' });
        prisma.user.findUnique.mockResolvedValue(mockUser);
        supabaseService.listMfaFactors.mockResolvedValue({ factors: [] });
        const info = jest.spyOn(LoggerService, 'logInfo');
        await service.socialLogin(socialDto);
        const hit = info.mock.calls.find(([message]) => message === 'legacy_token_path_hit');
        expect(hit?.[1]).toEqual({ data: { event: 'legacy_token_path_hit', path: 'social-login' } });
      });

      it.each([
        ['facebook provider', { provider: 'facebook' }],
        ['email provider', { provider: 'email' }],
        ['missing provider', { provider: undefined }],
        ['unconfirmed email', { emailConfirmed: false }],
        ['unknown confirmation', { emailConfirmed: undefined }],
      ])('rejects a token with %s and looks up nothing', async (_n, extra) => {
        supabaseSays({ userId: 'sb-user-id', email: 'test@example.com' }, extra);
        prisma.user.findUnique.mockResolvedValue(mockUser);
        await expect(service.socialLogin(socialDto)).rejects.toThrow(UnauthorizedException);
        expect(prisma.user.findUnique).not.toHaveBeenCalled();
      });

      it('accepts github as a provider', async () => {
        supabaseSays({ userId: 'sb-user-id', email: 'test@example.com' }, { provider: 'github' });
        prisma.user.findUnique.mockResolvedValue(mockUser);
        supabaseService.listMfaFactors.mockResolvedValue({ factors: [] });
        await expect(service.socialLogin(socialDto)).resolves.toHaveProperty('accessToken');
      });

      it('unknown email: 401 without naming the waitlist, creates nothing, logs no email', async () => {
        supabaseSays({ userId: 'id', email: 'unknown@test.com' });
        prisma.user.findUnique.mockResolvedValue(null);
        const warn = jest.spyOn(LoggerService, 'logWarn');
        const error = await service.socialLogin(socialDto).catch((e) => e);
        expect(error).toBeInstanceOf(UnauthorizedException);
        expect(error.message).toBe('No account for this email.');
        expect(JSON.stringify(warn.mock.calls)).not.toContain('unknown@test.com');
      });
    });

    describe('social login failures', () => {
      it('should throw when Supabase user is null', async () => {
        supabaseSays(null);

        await expect(service.socialLogin(socialDto)).rejects.toThrow(UnauthorizedException);
      });

      it('should throw when Supabase user has no email', async () => {
        supabaseSays({ userId: 'id', email: null });

        await expect(service.socialLogin(socialDto)).rejects.toThrow(UnauthorizedException);
      });

      it('should throw when local user not found', async () => {
        supabaseSays({ userId: 'id', email: 'unknown@test.com' });
        prisma.user.findUnique.mockResolvedValue(null);

        await expect(service.socialLogin(socialDto)).rejects.toThrow(UnauthorizedException);
      });

      it('should throw when user is not active', async () => {
        supabaseSays({ userId: 'id', email: 'test@example.com' });
        prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant({ status: 'suspended' }));

        await expect(service.socialLogin(socialDto)).rejects.toThrow(UnauthorizedException);
      });

      it('should throw when user has no tenant', async () => {
        supabaseSays({ userId: 'id', email: 'test@example.com' });
        prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant({ tenant_users: [] }));

        await expect(service.socialLogin(socialDto)).rejects.toThrow(UnauthorizedException);
      });

      it('should throw UnauthorizedException when the Supabase token is invalid', async () => {
        supabaseService.validateSupabaseTokenAndGetAal.mockRejectedValue(new Error('Invalid Supabase token'));

        await expect(service.socialLogin(socialDto)).rejects.toThrow(UnauthorizedException);
      });

      it('should throw InternalServerErrorException for unexpected errors', async () => {
        supabaseSays({ userId: 'id', email: 'test@example.com' });
        prisma.user.findUnique.mockRejectedValue(new Error('Network error'));

        await expect(service.socialLogin(socialDto)).rejects.toThrow(InternalServerErrorException);
      });
    });
  });

  // ==================== ALY-305: the membership a sign-in serves ====================

  describe('sign-in membership (ALY-305)', () => {
    const DEACTIVATED_TEXT = "Your access to this organization was deactivated. Contact the organization's administrator.";

    const membership = (tenantId: string, status: string, tenant: Record<string, unknown> = {}) => ({
      tenant_id: tenantId,
      status,
      tenant: { id: tenantId, name: tenantId, type: 'team', status: 'active', mfa_required: false, plan: null, ...tenant },
    });
    const teamIn = (tenantId: string) => ({
      role: 'member',
      team: { id: `team-${tenantId}`, name: tenantId, prefix: tenantId, tenant_id: tenantId },
    });
    const userWith = (memberships: Array<ReturnType<typeof membership>>, overrides: Record<string, unknown> = {}) =>
      createMockUserWithTenant({
        tenant_users: memberships,
        team_members: memberships.map((m) => teamIn(m.tenant_id)),
        ...overrides,
      });

    const signIns: Array<[string, () => Promise<any>]> = [
      ['password', () => service.login({ email: 'test@example.com', password: 'SecurePass123' })],
      ['Google or GitHub', () => service.socialLogin({ supabaseAccessToken: 'sb-token' })],
      ['MFA completion', () => service.completeMfa('sb-token')],
    ];

    beforeEach(() => {
      const now = Math.floor(Date.now() / 1000) - 10;
      supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue({
        userId: TEST_USER_ID,
        email: 'test@example.com',
        provider: 'google',
        emailConfirmed: true,
        aal: 'aal2',
        amr: [{ method: 'totp', timestamp: now }, { method: 'oauth', timestamp: now }],
      });
      jwtService.sign.mockImplementation(async (payload: any) => `access:${payload.tenantId}`);
      permissionsService.getPermissionsAsStrings.mockImplementation(async (_user: string, tenantId: string) => [`of:${tenantId}`]);
    });

    it.each(signIns)('%s serves the active organization, not the deactivated or removed one listed first (AC-14)', async (_name, signIn) => {
      prisma.user.findUnique.mockResolvedValue(
        userWith([
          membership('org-deactivated', 'suspended', { mfa_required: true }),
          membership('org-removed', 'inactive', { mfa_required: true }),
          membership('org-active', 'active'),
        ]),
      );

      const result = await signIn();

      expect(result.accessToken).toBe('access:org-active');
      expect(result.tenant.id).toBe('org-active');
      expect(result.teams.map((t: any) => t.id)).toEqual(['team-org-active']);
      expect(result.permissions).toEqual(['of:org-active']);
    });

    it('prefers an active membership in an organization that is allowed in (AC-14, D-09)', async () => {
      prisma.user.findUnique.mockResolvedValue(
        userWith([membership('org-closed', 'active', { status: 'suspended' }), membership('org-open', 'active')]),
      );

      await expect(signIns[0][1]()).resolves.toMatchObject({ tenant: { id: 'org-open' } });
    });

    it.each(signIns)('%s says the access was deactivated and gives no token or MFA challenge (AC-15)', async (_name, signIn) => {
      prisma.user.findUnique.mockResolvedValue(
        userWith([membership('org-removed', 'inactive'), membership('org-deactivated', 'suspended')]),
      );

      const error = await signIn().catch((e) => e);

      expect(error).toBeInstanceOf(UnauthorizedException);
      expect(error.getResponse()).toEqual({ code: 'MEMBERSHIP_INACTIVE', message: DEACTIVATED_TEXT });
      expect(jwtService.sign).not.toHaveBeenCalled();
      expect(tickets.issue).not.toHaveBeenCalled();
    });

    it('keeps the answers of today for wrong credentials, an unverified account and a removed person (AC-15)', async () => {
      prisma.user.findUnique.mockResolvedValue(userWith([membership('org-a', 'suspended')], { status: 'inactive' }));
      await expect(signIns[0][1]()).rejects.toThrow('Please verify your email before logging in.');

      prisma.user.findUnique.mockResolvedValue(userWith([membership('org-a', 'inactive')]));
      await expect(signIns[0][1]()).rejects.toThrow('User not associated with any organization');

      prisma.user.findUnique.mockResolvedValue(userWith([membership('org-a', 'suspended')]));
      supabaseService.signInWithPassword.mockRejectedValue(new Error('Invalid login credentials'));
      const error = await signIns[0][1]().catch((e) => e);
      expect(error).toBeInstanceOf(UnauthorizedException);
      expect(JSON.stringify(error.getResponse())).not.toContain('MEMBERSHIP_INACTIVE');
    });

    it.each([
      ['refuses when a later active organization requires MFA', 'active', true],
      ['ignores the rule of an organization where the person is deactivated', 'suspended', false],
      ['ignores the rule of an organization the person was removed from', 'inactive', false],
    ])('turning MFA off %s (AC-16, D-10)', async (_name, status, refused) => {
      // A refusal must see past the first row; an ignored rule must not come from the first row either.
      const free = membership('org-free', 'active');
      const strict = membership('org-strict', status, { mfa_required: true });
      prisma.user.findUnique.mockResolvedValue(userWith(refused ? [free, strict] : [strict, free]));
      supabaseService.verifyPassword.mockResolvedValue(true);

      const outcome = service.disableMfa(TEST_USER_ID, 'password123');

      if (refused) await expect(outcome).rejects.toThrow(BadRequestException);
      else await expect(outcome).resolves.toEqual({ message: 'MFA disabled successfully' });
    });
  });

  it.each(['pat', 'delegation', 'hook', 'execution', undefined])(
    'switchOrganization refuses the principal %s before it reads anything (ALY-331 AC-13)',
    async (principal) => {
      jwtService.verifyToken.mockResolvedValue({ userId: TEST_USER_ID, sessionStart: 1, authTime: 1 });

      await expect(
        service.switchOrganization({ principal, userId: TEST_USER_ID, sessionStart: 1 } as never, { organizationId: 'b', refreshToken: 'r' }),
      ).rejects.toMatchObject({ status: 403, response: { code: 'INTERACTIVE_SESSION_REQUIRED' } });

      for (const untouched of [jwtService.verifyToken, jwtService.sign, prisma.user.findFirst, supabaseService.listMfaFactors]) {
        expect(untouched).not.toHaveBeenCalled();
      }
    },
  );

  // ==================== completeMfa() ====================

  describe('completeMfa', () => {
    describe('successful MFA completion', () => {
      beforeEach(() => {
        supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue({
          userId: 'sb-user-id',
          email: 'test@example.com',
          aal: 'aal2',
          amr: [{ method: 'password', timestamp: Math.floor(Date.now() / 1000) - 20 }, { method: 'totp', timestamp: Math.floor(Date.now() / 1000) - 10 }],
        });
        prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant());
      });

      it('should return tokens with user and tenant data', async () => {
        const result = await service.completeMfa('sb-token') as any;

        expect(result).toHaveProperty('accessToken', 'mock-access-token');
        expect(result).toHaveProperty('refreshToken', 'mock-refresh-token');
        expect(result).toHaveProperty('user');
        expect(result).toHaveProperty('tenant');
        expect(result).toHaveProperty('permissions');
      });

      it('should generate tokens with mfaVerifiedAt', async () => {
        await service.completeMfa('sb-token');

        expect(jwtService.sign).toHaveBeenCalledWith(
          expect.objectContaining({ mfaVerifiedAt: expect.any(String) }),
          '15m',
        );
      });

      it('should include teams in response', async () => {
        const result = await service.completeMfa('sb-token') as any;

        expect(result.teams).toBeDefined();
        expect(Array.isArray(result.teams)).toBe(true);
      });
    });

    describe('MFA completion failures', () => {
      it('should throw when AAL is not aal2', async () => {
        supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue({
          userId: 'id',
          email: 'test@example.com',
          aal: 'aal1',
        });

        await expect(service.completeMfa('sb-token')).rejects.toThrow(UnauthorizedException);
      });

      it('should throw when user not found', async () => {
        supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue({
          userId: 'id',
          email: 'unknown@test.com',
          aal: 'aal2',
          amr: [{ method: 'password', timestamp: Math.floor(Date.now() / 1000) - 20 }, { method: 'totp', timestamp: Math.floor(Date.now() / 1000) - 10 }],
        });
        prisma.user.findUnique.mockResolvedValue(null);

        await expect(service.completeMfa('sb-token')).rejects.toThrow(UnauthorizedException);
      });

      it('should throw when user is not active', async () => {
        supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue({
          userId: 'id',
          email: 'test@example.com',
          aal: 'aal2',
          amr: [{ method: 'password', timestamp: Math.floor(Date.now() / 1000) - 20 }, { method: 'totp', timestamp: Math.floor(Date.now() / 1000) - 10 }],
        });
        prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant({ status: 'suspended' }));

        await expect(service.completeMfa('sb-token')).rejects.toThrow(UnauthorizedException);
      });

      it('should throw when user has no tenant', async () => {
        supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue({
          userId: 'id',
          email: 'test@example.com',
          aal: 'aal2',
          amr: [{ method: 'password', timestamp: Math.floor(Date.now() / 1000) - 20 }, { method: 'totp', timestamp: Math.floor(Date.now() / 1000) - 10 }],
        });
        prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant({ tenant_users: [] }));

        await expect(service.completeMfa('sb-token')).rejects.toThrow(UnauthorizedException);
      });

      it('should throw InternalServerErrorException for unexpected errors', async () => {
        supabaseService.validateSupabaseTokenAndGetAal.mockRejectedValue(new Error('fail'));

        await expect(service.completeMfa('sb-token')).rejects.toThrow(InternalServerErrorException);
      });
    });
  });

  // ==================== getMfaStatus() ====================

  describe('getMfaStatus', () => {
    it('should return enrolled=true when user has verified TOTP factor', async () => {
      supabaseService.listMfaFactors.mockResolvedValue({
        factors: [{ id: 'f1', factor_type: 'totp', status: 'verified' }],
      });

      const result = await service.getMfaStatus(TEST_USER_ID);

      expect(result).toEqual({ enrolled: true, factorType: 'totp', passkeys: 0, passkeyOnly: false });
    });

    it('should return enrolled=false when no verified factors', async () => {
      supabaseService.listMfaFactors.mockResolvedValue({
        factors: [{ id: 'f1', factor_type: 'totp', status: 'unverified' }],
      });

      const result = await service.getMfaStatus(TEST_USER_ID);

      expect(result).toEqual({ enrolled: false, factorType: undefined, passkeys: 0, passkeyOnly: false });
    });

    it('should return enrolled=false when factors is empty', async () => {
      supabaseService.listMfaFactors.mockResolvedValue({ factors: [] });

      const result = await service.getMfaStatus(TEST_USER_ID);

      expect(result).toEqual({ enrolled: false, factorType: undefined, passkeys: 0, passkeyOnly: false });
    });

    it('should return enrolled=false on error (silent catch)', async () => {
      supabaseService.listMfaFactors.mockRejectedValue(new Error('Network error'));

      const result = await service.getMfaStatus(TEST_USER_ID);

      expect(result).toEqual({ enrolled: false, passkeys: 0, passkeyOnly: false });
    });
  });

  // ==================== createMfaSetupSession() ====================

  describe('createMfaSetupSession', () => {
    const caller = { userId: TEST_USER_ID } as ConfirmingCaller;

    it('should return Supabase session tokens on success', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: TEST_USER_ID, email: 'test@example.com' });
      supabaseService.signInWithPassword.mockResolvedValue({
        user: { id: TEST_USER_ID },
        session: { access_token: 'setup-at', refresh_token: 'setup-rt' },
      });

      const result = await service.createMfaSetupSession(caller, 'password123');

      expect(result).toEqual({
        mfaTicket: 'ticket-1',
        supabaseAccessToken: 'setup-at',
        supabaseRefreshToken: 'setup-rt',
      });
      expect(tickets.issue).toHaveBeenCalledWith({
        userId: TEST_USER_ID,
        purpose: 'setup',
        session: { accessToken: 'setup-at', refreshToken: 'setup-rt' },
      });
    });

    it.each(['false', undefined])('returns no supabase* field with the legacy flag %s (AC-08, ALY-368)', async (value) => {
      configGet.mockImplementation((k: string) => (k === 'AUTH_LEGACY_SUPABASE_TOKENS_ENABLED' ? value : undefined));
      prisma.user.findUnique.mockResolvedValue({ id: TEST_USER_ID, email: 'test@example.com' });
      supabaseService.signInWithPassword.mockResolvedValue({
        user: { id: TEST_USER_ID },
        session: { access_token: 'setup-at', refresh_token: 'setup-rt' },
      });

      const result = await service.createMfaSetupSession(caller, 'password123');

      expect(result).toEqual({ mfaTicket: 'ticket-1' });
    });

    it('answers 503 (not 401) when the ticket store is down and returns no secret (AC-21)', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: TEST_USER_ID, email: 'test@example.com' });
      tickets.issue.mockRejectedValue(authBridgeUnavailable());

      await expect(service.createMfaSetupSession(caller, 'password123')).rejects.toMatchObject({ status: 503 });
    });

    it('should throw NotFoundException when user not found', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.createMfaSetupSession({ ...caller, userId: 'missing-id' }, 'pass')).rejects.toThrow(NotFoundException);
    });

    it('propagates a GoTrue 429 instead of Invalid password (ALY-226 AC-05)', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: TEST_USER_ID, email: 'test@example.com' });
      supabaseService.signInWithPassword.mockRejectedValue(new AuthBoundaryError('AUTH_PROVIDER_RATE_LIMITED'));
      const err = await service.createMfaSetupSession(caller, 'pw').catch((e) => e);
      expect(err).toBeInstanceOf(AuthBoundaryError);
      expect(err.getStatus()).toBe(429);
    });

    it('disableMfa propagates a GoTrue 429 from verifyPassword, not 401 or 500 (ALY-226 AC-05)', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: TEST_USER_ID, email: 'test@example.com', tenant_users: [] });
      supabaseService.verifyPassword.mockRejectedValue(new AuthBoundaryError('AUTH_PROVIDER_RATE_LIMITED'));
      const err = await service.disableMfa(TEST_USER_ID, 'pw').catch((e) => e);
      expect(err).toBeInstanceOf(AuthBoundaryError);
      expect(err.getStatus()).toBe(429);
    });

    it('should throw UnauthorizedException when password is wrong', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: TEST_USER_ID, email: 'test@example.com' });
      supabaseService.signInWithPassword.mockRejectedValue(new Error('Invalid credentials'));

      await expect(service.createMfaSetupSession(caller, 'wrong-pass')).rejects.toThrow(UnauthorizedException);
    });
  });

  // ==================== disableMfa() ====================

  describe('disableMfa', () => {
    it('should delete all MFA factors on success', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: TEST_USER_ID,
        email: 'test@example.com',
        tenant_users: [{ status: 'active', tenant: { mfa_required: false } }],
      });
      supabaseService.verifyPassword.mockResolvedValue(true);
      supabaseService.listMfaFactors.mockResolvedValue({
        factors: [{ id: 'f1' }, { id: 'f2' }],
      });

      const result = await service.disableMfa(TEST_USER_ID, 'password123');

      expect(result).toEqual({ message: 'MFA disabled successfully' });
      expect(supabaseService.deleteMfaFactor).toHaveBeenCalledTimes(2);
      expect(supabaseService.deleteMfaFactor).toHaveBeenCalledWith(TEST_USER_ID, 'f1');
      expect(supabaseService.deleteMfaFactor).toHaveBeenCalledWith(TEST_USER_ID, 'f2');
    });

    it('should throw NotFoundException when user not found', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.disableMfa('missing', 'pass')).rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException when tenant requires MFA', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: TEST_USER_ID,
        email: 'test@example.com',
        tenant_users: [{ status: 'active', tenant: { mfa_required: true } }],
      });

      await expect(service.disableMfa(TEST_USER_ID, 'pass')).rejects.toThrow(BadRequestException);
    });

    it('should throw UnauthorizedException when password is invalid', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: TEST_USER_ID,
        email: 'test@example.com',
        tenant_users: [{ status: 'active', tenant: { mfa_required: false } }],
      });
      supabaseService.verifyPassword.mockResolvedValue(false);

      await expect(service.disableMfa(TEST_USER_ID, 'wrong-pass')).rejects.toThrow(UnauthorizedException);
    });

    it('should handle empty factors list', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: TEST_USER_ID,
        email: 'test@example.com',
        tenant_users: [{ status: 'active', tenant: { mfa_required: false } }],
      });
      supabaseService.verifyPassword.mockResolvedValue(true);
      supabaseService.listMfaFactors.mockResolvedValue({ factors: [] });

      const result = await service.disableMfa(TEST_USER_ID, 'pass');

      expect(result).toEqual({ message: 'MFA disabled successfully' });
      expect(supabaseService.deleteMfaFactor).not.toHaveBeenCalled();
    });

    it('should throw InternalServerErrorException for unexpected errors', async () => {
      prisma.user.findUnique.mockResolvedValue({
        id: TEST_USER_ID,
        email: 'test@example.com',
        tenant_users: [{ status: 'active', tenant: { mfa_required: false } }],
      });
      supabaseService.verifyPassword.mockResolvedValue(true);
      supabaseService.listMfaFactors.mockRejectedValue(new Error('unexpected'));

      await expect(service.disableMfa(TEST_USER_ID, 'pass')).rejects.toThrow(InternalServerErrorException);
    });
  });

  // ==================== adminResetMfa() ====================

  describe('adminResetMfa', () => {
    const notFound = { status: 404, response: { code: 'USER_NOT_FOUND', message: 'User not found in this organization.' } };
    beforeEach(() => void prisma.$transaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => work(prisma)));

    it('looks up the target by both ids, only as a member or a deactivated one, never a pending person (ALY-332 AC-23)', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue({ id: TEST_TENANT_USER_ID });

      await service.adminResetMfa('target-user-id', TEST_TENANT_ID, 'admin-user-id');

      expect(prisma.tenantUser.findFirst).toHaveBeenCalledWith({
        where: {
          tenant_id: TEST_TENANT_ID,
          user_id: 'target-user-id',
          OR: [{ status: 'suspended' }, { status: 'active', user: { status: { not: 'invited' } } }],
        },
        select: { id: true },
      });
    });

    it('should delete all factors for a member of the acting tenant', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue({ id: TEST_TENANT_USER_ID });
      supabaseService.listMfaFactors.mockResolvedValue({
        factors: [{ id: 'f1' }, { id: 'f2' }],
      });

      const result = await service.adminResetMfa('target-user-id', TEST_TENANT_ID, 'admin-user-id');

      expect(result).toEqual({ message: 'MFA reset successfully' });
      expect(supabaseService.deleteMfaFactor).toHaveBeenCalledTimes(2);
      expect(supabaseService.deleteMfaFactor).toHaveBeenCalledWith('target-user-id', 'f1');
      expect(supabaseService.deleteMfaFactor).toHaveBeenCalledWith('target-user-id', 'f2');
    });

    it('should succeed with empty factors list', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue({ id: TEST_TENANT_USER_ID });
      supabaseService.listMfaFactors.mockResolvedValue({ factors: [] });

      const result = await service.adminResetMfa('target-user-id', TEST_TENANT_ID, 'admin-user-id');

      expect(result).toEqual({ message: 'MFA reset successfully' });
    });

    it('answers 503 on a Supabase error after the membership is found, so it can be repeated (ALY-404 AC-16)', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue({ id: TEST_TENANT_USER_ID });
      supabaseService.listMfaFactors.mockRejectedValue(new Error('fail'));

      await expect(service.adminResetMfa('target-user-id', TEST_TENANT_ID, 'admin-user-id')).rejects.toMatchObject({ status: 503, response: { code: 'AUTH_UNAVAILABLE' } });
    });

    it('should throw 404 USER_NOT_FOUND and never call Supabase when the target is not in the acting tenant', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue(null);

      await expect(service.adminResetMfa('foreign-user-id', TEST_TENANT_ID, 'admin-user-id')).rejects.toMatchObject(notFound);

      expect(supabaseService.listMfaFactors).not.toHaveBeenCalled();
      expect(supabaseService.deleteMfaFactor).not.toHaveBeenCalled();
    });

    it('should log auth.rejected with the acting user id only when the target is not in the acting tenant', async () => {
      prisma.tenantUser.findFirst.mockResolvedValue(null);

      await expect(service.adminResetMfa('foreign-user-id', TEST_TENANT_ID, 'admin-user-id')).rejects.toMatchObject(notFound);

      expect(LoggerService.logWarn).toHaveBeenCalledWith('auth.rejected', {
        service: 'AuthenticationService',
        method: 'adminResetMfa',
        user: { id: 'admin-user-id' },
        data: { event: 'auth.rejected', reason: 'admin_reset_foreign_user', route: 'POST /api/auth/mfa/admin-reset' },
      });
    });

    it.each<[string, string, string | null | undefined]>([
      ['no acting tenant', 'target-user-id', undefined],
      ['a null acting tenant', 'target-user-id', null],
      ['an empty target id', '', TEST_TENANT_ID],
      ['a non-string target id', { not: 'nobody' } as unknown as string, TEST_TENANT_ID],
    ])('should throw 404 USER_NOT_FOUND without querying Prisma or Supabase for %s', async (_label, targetUserId, tenantId) => {
      await expect(service.adminResetMfa(targetUserId, tenantId, 'admin-user-id')).rejects.toMatchObject(notFound);

      expect(prisma.tenantUser.findFirst).not.toHaveBeenCalled();
      expect(supabaseService.listMfaFactors).not.toHaveBeenCalled();
    });
  });

  // ==================== sudoVerify() ====================

  describe('sudoVerify', () => {
    const NOW_SECONDS = 1_800_000_000;
    const jwtCaller = { userId: TEST_USER_ID, tenantId: TEST_TENANT_ID };
    const freshTotp = (ageSeconds = 10) => [{ method: 'totp', timestamp: NOW_SECONDS - ageSeconds }];
    const activeUser = {
      id: TEST_USER_ID,
      email: 'test@example.com',
      name: 'Test User',
      status: 'active',
      tenant_users: [{
        status: 'active',
        tenant: { id: TEST_TENANT_ID, name: 'T', type: 'individual', status: 'active', plan: null },
      }],
    };
    let dateNow: jest.SpyInstance;

    beforeEach(() => {
      dateNow = jest.spyOn(Date, 'now').mockReturnValue(NOW_SECONDS * 1000);
    });

    afterEach(() => {
      dateNow.mockRestore();
    });

    const supabaseSays = (claims: { userId?: string; aal?: string; amr?: unknown }) =>
      supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue({
        userId: TEST_USER_ID,
        email: 'test@example.com',
        aal: 'aal2',
        amr: freshTotp(),
        ...claims,
      });

    const expectNoTokenIssued = () => {
      expect(jwtService.sign).not.toHaveBeenCalled();
      expect(jwtService.signRefreshToken).not.toHaveBeenCalled();
    };

    it('should return tokens with mfaVerifiedAt on success', async () => {
      supabaseSays({});
      prisma.user.findUnique.mockResolvedValue(activeUser);

      const result = await service.sudoVerify(jwtCaller, 'sb-token');

      expect(result).toEqual({ accessToken: 'mock-access-token', refreshToken: 'mock-refresh-token' });
      expect(supabaseService.validateSupabaseTokenAndGetAal).toHaveBeenCalledWith('sb-token');
      expect(prisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: TEST_USER_ID } }));
      expect(jwtService.sign).toHaveBeenCalledWith(
        expect.objectContaining({ sub: TEST_USER_ID, tenantId: TEST_TENANT_ID, mfaVerifiedAt: expect.any(String) }),
        '15m',
      );
      const { mfaVerifiedAt } = jwtService.sign.mock.calls[0][0];
      expect(jwtService.signRefreshToken).toHaveBeenCalledWith({ userId: TEST_USER_ID, tenantId: TEST_TENANT_ID, mfaVerifiedAt, authTime: expect.any(Number) });
    });

    it.each<[string, Record<string, unknown>]>([
      ['a PAT', { isPat: true }],
      ['an MCP delegation', { isMcpDelegation: true }],
      ['a skill-distribution execution token', { isSkillDistributionExecution: true }],
    ])('should throw 403 INTERACTIVE_SESSION_REQUIRED for %s before calling Supabase', async (_label, flags) => {
      await expect(service.sudoVerify({ ...jwtCaller, ...flags }, 'sb-token')).rejects.toMatchObject({
        status: 403,
        response: { code: 'INTERACTIVE_SESSION_REQUIRED', message: 'Step-up needs a signed-in web session.' },
      });

      expect(supabaseService.validateSupabaseTokenAndGetAal).not.toHaveBeenCalled();
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expectNoTokenIssued();
      expect(LoggerService.logWarn).toHaveBeenCalledWith('auth.rejected', expect.objectContaining({
        user: { id: TEST_USER_ID },
        data: expect.objectContaining({ reason: 'interactive_session_required' }),
      }));
    });

    it('should not treat a falsy principal flag as a non-interactive caller', async () => {
      supabaseSays({});
      prisma.user.findUnique.mockResolvedValue(activeUser);

      const caller = { ...jwtCaller, isPat: false, isMcpDelegation: undefined, isSkillDistributionExecution: false };
      await expect(service.sudoVerify(caller, 'sb-token')).resolves.toHaveProperty('accessToken', 'mock-access-token');
    });

    it('should throw 401 SUDO_IDENTITY_MISMATCH when the aal2 token belongs to another user', async () => {
      supabaseSays({ userId: 'another-user-id' });

      await expect(service.sudoVerify(jwtCaller, 'sb-token')).rejects.toMatchObject({
        status: 401,
        response: { code: 'SUDO_IDENTITY_MISMATCH', message: 'This verification belongs to another account. Sign in again.' },
      });

      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expectNoTokenIssued();
      const logged = JSON.stringify((LoggerService.logWarn as jest.Mock).mock.calls);
      expect(logged).toContain('sudo_identity_mismatch');
      expect(logged).not.toContain('another-user-id');
      expect(logged).not.toContain('sb-token');
    });

    it('should check the identity before the TOTP freshness', async () => {
      supabaseSays({ userId: 'another-user-id', amr: undefined });

      await expect(service.sudoVerify(jwtCaller, 'sb-token')).rejects.toMatchObject({
        status: 401,
        response: { code: 'SUDO_IDENTITY_MISMATCH' },
      });
    });

    it.each<[string, unknown]>([
      ['no amr', undefined],
      ['a password-only amr', [{ method: 'password', timestamp: NOW_SECONDS - 5 }]],
      ['a totp entry 301 s old', freshTotp(301)],
      ['a totp entry 61 s in the future', freshTotp(-61)],
      ['a non-numeric timestamp', [{ method: 'totp', timestamp: 'now' }]],
      ['a non-finite timestamp', [{ method: 'totp', timestamp: Number.POSITIVE_INFINITY }]],
    ])('should throw 401 SUDO_MFA_NOT_FRESH for %s', async (_label, amr) => {
      supabaseSays({ amr });

      await expect(service.sudoVerify(jwtCaller, 'sb-token')).rejects.toMatchObject({
        status: 401,
        response: { code: 'SUDO_MFA_NOT_FRESH', message: 'Enter a new code from your authenticator app.' },
      });

      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expectNoTokenIssued();
      expect(LoggerService.logWarn).toHaveBeenCalledWith('auth.rejected', expect.objectContaining({
        data: expect.objectContaining({ reason: 'sudo_mfa_not_fresh' }),
      }));
    });

    it.each<[string, number]>([
      ['exactly 300 s old', 300],
      ['exactly 60 s in the future', -60],
    ])('should accept a totp entry %s', async (_label, ageSeconds) => {
      supabaseSays({ amr: freshTotp(ageSeconds) });
      prisma.user.findUnique.mockResolvedValue(activeUser);

      await expect(service.sudoVerify(jwtCaller, 'sb-token')).resolves.toEqual({
        accessToken: 'mock-access-token',
        refreshToken: 'mock-refresh-token',
      });
    });

    it('should throw UnauthorizedException when AAL is not aal2', async () => {
      supabaseSays({ aal: 'aal1' });

      await expect(service.sudoVerify(jwtCaller, 'sb-token')).rejects.toThrow(
        'MFA verification not completed. AAL level must be aal2.',
      );
      expectNoTokenIssued();
    });

    it('should throw when user not found', async () => {
      supabaseSays({});
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.sudoVerify(jwtCaller, 'sb-token')).rejects.toThrow(
        new UnauthorizedException('User not found or inactive'),
      );
    });

    it('should throw when user is not active', async () => {
      supabaseSays({});
      prisma.user.findUnique.mockResolvedValue({
        id: TEST_USER_ID,
        status: 'suspended',
        tenant_users: [],
      });

      await expect(service.sudoVerify(jwtCaller, 'sb-token')).rejects.toThrow(
        new UnauthorizedException('User not found or inactive'),
      );
    });

    it('refuses when the person lost the organization of the session, and never steps up in another one (ALY-331 AC-06)', async () => {
      supabaseSays({});
      const other = { status: 'active', tenant: { id: 'other-tenant', name: 'O', type: 'team', status: 'active', plan: null } };
      const lost = { ...activeUser.tenant_users[0], status: 'suspended' };
      prisma.user.findUnique.mockResolvedValue({ ...activeUser, tenant_users: [other, lost] });

      await expect(service.sudoVerify(jwtCaller, 'sb-token')).rejects.toThrow(UnauthorizedException);
      expectNoTokenIssued();
    });

    it('should throw InternalServerErrorException for unexpected errors', async () => {
      supabaseService.validateSupabaseTokenAndGetAal.mockRejectedValue(new Error('fail'));

      await expect(service.sudoVerify(jwtCaller, 'sb-token')).rejects.toThrow(InternalServerErrorException);
    });
  });

  // ==================== ALY-332 AC-18: a pass instead of a session ====================

  describe('a sign-in with an invite link and no open organization (ALY-332 AC-18)', () => {
    const body = (inviteLinkToken?: string) => ({ email: 'test@example.com', password: 'SecurePass123', inviteLinkToken });
    const row = (status: string, tenantStatus = 'active') => ({
      id: `tu-${status}`,
      status,
      tenant: { id: TEST_TENANT_ID, name: 'T', type: 'individual', status: tenantStatus, mfa_required: false, plan: null },
    });
    const person = (...tenant_users: object[]) => prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant({ tenant_users } as never));
    const withFactor = () => supabaseService.listMfaFactors.mockResolvedValue({ factors: [{ id: 'f1', factor_type: 'totp', status: 'verified' }] });
    const noTokens = () => {
      expect(jwtService.sign).not.toHaveBeenCalled();
      expect(jwtService.signRefreshToken).not.toHaveBeenCalled();
    };
    const outcome = (call: Promise<unknown>) => call.then((value) => value, (e) => [e.getStatus(), e.message]);

    it.each<[string, object[]]>([
      ['no membership at all', []],
      ['only pending invites', [row('invited')]],
      ['only a deactivated membership', [row('suspended')]],
      ['an active membership in a suspended organization', [row('active', 'suspended')]],
      ['an active membership in a closed organization', [row('active', 'cancelled')]],
    ])('%s: a pass and no tokens', async (_case, rows) => {
      person(...rows);

      await expect(service.login(body('LIVE'))).resolves.toEqual({ joinPass: 'PASS' });

      expect(passes.issue.mock.calls).toEqual([[TEST_USER_ID, 'LIVE']]);
      noTokens();
    });

    it('two-step verification comes first, and the pass only after it', async () => {
      person(row('invited'));
      withFactor();

      await expect(service.login(body('LIVE'))).resolves.toEqual({ mfaRequired: true, mfaEnrolled: true, mfaTicket: 'ticket-1' });
      expect(passes.issue).not.toHaveBeenCalled();

      tickets.consume.mockResolvedValue({ userId: TEST_USER_ID, purpose: 'login_mfa', aal: 'aal2', attempts: 0, session: { accessToken: 'aal2-at', refreshToken: 'aal2-rt' } });
      supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue({
        userId: TEST_USER_ID,
        email: 'test@example.com',
        aal: 'aal2',
        amr: [{ method: 'totp', timestamp: Math.floor(Date.now() / 1000) - 10 }],
      });
      await expect(service.completeMfaWithTicket('ticket-1', undefined, 'LIVE')).resolves.toEqual({ joinPass: 'PASS' });
      noTokens();

      // without the link, or with a dead one, as before; a store that is down stays a 503
      expect(await outcome(service.completeMfaWithTicket('ticket-1'))).toEqual([401, 'User not associated with any organization']);
      expect(await outcome(service.completeMfaWithTicket('ticket-1', undefined, 'DEAD'))).toEqual([401, 'User not associated with any organization']);
      passes.issue.mockRejectedValue(authBridgeUnavailable());
      await expect(service.completeMfaWithTicket('ticket-1', undefined, 'LIVE')).rejects.toMatchObject({ status: 503 });
      noTokens();
    });

    it.each([undefined, '', 'DEAD'])('with the link %p it answers as without one', async (link) => {
      person(row('invited'));
      expect(await outcome(service.login(body(link)))).toEqual([401, 'User not associated with any organization']);

      person(row('active', 'suspended'));
      await expect(service.login(body(link))).resolves.toHaveProperty('accessToken');
      expect(passes.issue).not.toHaveBeenCalled();
    });

    it('with an open organization the link changes nothing: the usual session', async () => {
      person(row('active', 'suspended'), row('active'), row('invited'));

      await expect(service.login(body('LIVE'))).resolves.toHaveProperty('accessToken', 'mock-access-token');

      expect(passes.isLinkOf).not.toHaveBeenCalled();
    });

    it.each(['invited', 'inactive', 'suspended'])('an account that is %s gets no pass', async (status) => {
      prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant({ status, tenant_users: [row('invited')] } as never));

      await expect(service.login(body('LIVE'))).rejects.toMatchObject({ status: 401 });

      expect(passes.issue).not.toHaveBeenCalled();
    });

    it('a wrong password gets no pass, and the link is not even looked at', async () => {
      person(row('invited'));
      supabaseService.signInWithPassword.mockRejectedValue(new Error('Invalid login credentials'));

      await expect(service.login(body('LIVE'))).rejects.toMatchObject({ status: 401 });

      expect(passes.isLinkOf).not.toHaveBeenCalled();
    });

    it('the old provider-token path never gives a pass, whatever is sent along', async () => {
      configGet.mockReturnValue('true');
      person(row('invited'));
      supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue({
        userId: TEST_USER_ID,
        email: 'test@example.com',
        aal: 'aal1',
        amr: [{ method: 'oauth', timestamp: Math.floor(Date.now() / 1000) - 10 }],
      });

      await expect(service.socialLogin({ supabaseToken: 'sb', provider: 'google', inviteLinkToken: 'LIVE' } as never)).rejects.toMatchObject({ status: 401 });

      expect(passes.isLinkOf).not.toHaveBeenCalled();
      expect(passes.issue).not.toHaveBeenCalled();
      noTokens();
    });
  });

  // ==================== ALY-225.6: mfaTicket ====================

  describe('ALY-225.6 mfaTicket', () => {
    const loginDto = { email: 'test@example.com', password: 'SecurePass123' };
    const flag = (value: string | undefined) =>
      configGet.mockImplementation((k: string) => (k === 'AUTH_LEGACY_SUPABASE_TOKENS_ENABLED' ? value : undefined));
    const enrolledUser = () => {
      prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant());
      supabaseService.listMfaFactors.mockResolvedValue({ factors: [{ id: 'f1', factor_type: 'totp', status: 'verified' }] });
    };

    it.each(['false', undefined])('login with the flag %s returns the ticket and no supabase* field in the body (AC-08, ALY-368)', async (value) => {
      flag(value);
      enrolledUser();

      const result = (await service.login(loginDto)) as Record<string, unknown>;

      expect(result).toEqual({ mfaRequired: true, mfaEnrolled: true, mfaTicket: 'ticket-1' });
      expect(Object.keys(result).filter((k) => /supabase/i.test(k))).toEqual([]);
      expect(tickets.issue).toHaveBeenCalledWith({
        userId: TEST_USER_ID,
        purpose: 'login_mfa',
        session: { accessToken: 'sa-token', refreshToken: 'sr-token' },
      });
    });

    it('login with the flag on also returns the legacy tokens and logs legacy_token_path_hit without identity (BR-07, AC-23)', async () => {
      flag('true');
      enrolledUser();
      const info = jest.spyOn(LoggerService, 'logInfo');
      info.mockClear();

      const result = (await service.login(loginDto)) as Record<string, unknown>;

      expect(result).toMatchObject({ mfaTicket: 'ticket-1', supabaseAccessToken: 'sa-token', supabaseRefreshToken: 'sr-token' });
      const hit = info.mock.calls.find(([message]) => message === 'legacy_token_path_hit');
      expect(hit?.[1]).toEqual({ data: { event: 'legacy_token_path_hit', path: 'login' } });
    });

    it('login for a tenant that requires MFA without a factor issues a setup ticket', async () => {
      flag('false');
      prisma.user.findUnique.mockResolvedValue(
        createMockUserWithTenant({
          tenant_users: [{
            status: 'active',
            id: TEST_TENANT_USER_ID,
            tenant: { id: TEST_TENANT_ID, name: 'T', type: 'individual', mfa_required: true, plan: { id: TEST_PLAN_ID, name: 'Free', type: 'free' } },
          }],
        }),
      );

      const result = await service.login(loginDto);

      expect(result).toEqual({ mfaRequired: true, mfaEnrolled: false, mfaTicket: 'ticket-1' });
      expect(tickets.issue).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'setup' }));
    });

    it('login answers 503 when the ticket store is down (AC-21)', async () => {
      enrolledUser();
      tickets.issue.mockRejectedValue(authBridgeUnavailable());

      await expect(service.login(loginDto)).rejects.toMatchObject({ status: 503 });
    });

    it('buildLoginResult is a public method of the service (reused by the OAuth exchange)', async () => {
      prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant());
      expect(typeof service.buildLoginResult).toBe('function');
      const user = createMockUserWithTenant();

      const result = (await service.buildLoginResult(user as any, { access_token: 'a', refresh_token: 'r' })) as any;

      expect(result).toHaveProperty('accessToken', 'mock-access-token');
      expect(result).toHaveProperty('permissions');
    });

    describe('completeMfaWithTicket', () => {
      const freshAal2 = () => ({
        userId: TEST_USER_ID,
        email: 'test@example.com',
        aal: 'aal2',
        amr: [{ method: 'totp', timestamp: Math.floor(Date.now() / 1000) - 10 }],
      });

      it('consumes a valid aal2 ticket and finishes as the legacy path does (AC-11)', async () => {
        tickets.consume.mockResolvedValue({ userId: TEST_USER_ID, purpose: 'login_mfa', aal: 'aal2', attempts: 0, session: { accessToken: 'aal2-at', refreshToken: 'aal2-rt' } });
        supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue(freshAal2());
        prisma.user.findUnique.mockResolvedValue(createMockUserWithTenant());

        const result = (await service.completeMfaWithTicket('ticket-1')) as any;

        expect(tickets.consume).toHaveBeenCalledWith('ticket-1', { purposes: ['login_mfa', 'setup'], checkLock: true });
        expect(supabaseService.validateSupabaseTokenAndGetAal).toHaveBeenCalledWith('aal2-at');
        expect(result).toHaveProperty('accessToken', 'mock-access-token');
        expect(result).toHaveProperty('user');
        expect(Object.keys(result).filter((k) => /supabase/i.test(k))).toEqual([]);
      });

      it('issues nothing when the ticket is invalid (AC-10)', async () => {
        tickets.consume.mockRejectedValue(Object.assign(new UnauthorizedException({ code: 'MFA_TICKET_INVALID' })));

        await expect(service.completeMfaWithTicket('ticket-1')).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
        expect(jwtService.sign).not.toHaveBeenCalled();
      });

      it('lets MFA_LOCKED (429) and 503 through unchanged', async () => {
        tickets.consume.mockRejectedValue(authBridgeUnavailable());
        await expect(service.completeMfaWithTicket('ticket-1')).rejects.toMatchObject({ status: 503 });
      });

      it('refuses when the stored session belongs to another account than the ticket user', async () => {
        tickets.consume.mockResolvedValue({ userId: TEST_USER_ID, purpose: 'login_mfa', aal: 'aal2', attempts: 0, session: { accessToken: 'x', refreshToken: 'y' } });
        supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue({ ...freshAal2(), userId: 'someone-else' });

        await expect(service.completeMfaWithTicket('ticket-1')).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
        expect(jwtService.sign).not.toHaveBeenCalled();
      });
    });

    describe('legacy bodies', () => {
      it('completeMfa with the flag off answers 410 and never reads the token (AC-19 style gate)', async () => {
        flag('false');
        await expect(service.completeMfa('sb-token')).rejects.toMatchObject({ status: 410 });
        expect(supabaseService.validateSupabaseTokenAndGetAal).not.toHaveBeenCalled();
      });

      it('sudoVerify with the flag off answers 410', async () => {
        flag('false');
        await expect(service.sudoVerify({ userId: TEST_USER_ID }, 'sb-token')).rejects.toMatchObject({ status: 410 });
        expect(supabaseService.validateSupabaseTokenAndGetAal).not.toHaveBeenCalled();
      });

      it('completeMfa with the flag on logs legacy_token_path_hit with the path name only', async () => {
        flag('true');
        supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue({ userId: TEST_USER_ID, email: 'test@example.com', aal: 'aal1' });
        const info = jest.spyOn(LoggerService, 'logInfo');
        info.mockClear();

        await expect(service.completeMfa('sb-token')).rejects.toThrow(UnauthorizedException);

        const hit = info.mock.calls.find(([message]) => message === 'legacy_token_path_hit');
        expect(hit?.[1]).toEqual({ data: { event: 'legacy_token_path_hit', path: 'mfa-complete' } });
      });
    });

    describe('sudoVerifyWithTicket', () => {
      const caller = { userId: TEST_USER_ID, tenantId: TEST_TENANT_ID };
      const activeUser = {
        id: TEST_USER_ID, email: 'test@example.com', name: 'T', status: 'active',
        tenant_users: [{ status: 'active', tenant: { id: TEST_TENANT_ID, name: 'T', type: 'individual', status: 'active', plan: null } }],
      };

      it('consumes a sudo ticket bound to the caller and re-issues tokens with fresh mfaVerifiedAt (AC-11)', async () => {
        tickets.consume.mockResolvedValue({ userId: TEST_USER_ID, purpose: 'sudo', aal: 'aal2', attempts: 0, session: { accessToken: 'aal2-at', refreshToken: 'aal2-rt' } });
        supabaseService.validateSupabaseTokenAndGetAal.mockResolvedValue({
          userId: TEST_USER_ID, email: 'test@example.com', aal: 'aal2',
          amr: [{ method: 'totp', timestamp: Math.floor(Date.now() / 1000) - 5 }],
        });
        prisma.user.findUnique.mockResolvedValue(activeUser);

        const result = await service.sudoVerifyWithTicket(caller, 'ticket-1');

        expect(tickets.consume).toHaveBeenCalledWith('ticket-1', { purposes: ['sudo'], userId: TEST_USER_ID });
        expect(result).toEqual({ accessToken: 'mock-access-token', refreshToken: 'mock-refresh-token' });
        expect(jwtService.sign).toHaveBeenCalledWith(expect.objectContaining({ mfaVerifiedAt: expect.any(String) }), '15m');
      });

      it('a PAT or MCP principal is refused before the ticket is touched', async () => {
        await expect(service.sudoVerifyWithTicket({ userId: TEST_USER_ID, isPat: true }, 'ticket-1')).rejects.toMatchObject({ status: 403 });
        expect(tickets.consume).not.toHaveBeenCalled();
      });

      it('an invalid ticket (other user, wrong purpose, replay) issues no token (AC-10)', async () => {
        tickets.consume.mockRejectedValue(new UnauthorizedException({ code: 'MFA_TICKET_INVALID' }));

        await expect(service.sudoVerifyWithTicket(caller, 'ticket-1')).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
        expect(jwtService.sign).not.toHaveBeenCalled();
      });

      it('answers 503 when the store is down (AC-21)', async () => {
        tickets.consume.mockRejectedValue(authBridgeUnavailable());
        await expect(service.sudoVerifyWithTicket(caller, 'ticket-1')).rejects.toMatchObject({ status: 503 });
      });
    });
  });

  describe('passkeys as a second step (ALY-404 BR-01, BR-06, BR-07, AC-04, AC-09 to AC-11, AC-13, AC-17)', () => {
    const TOTP_FACTOR = { id: 'f1', factor_type: 'totp', status: 'verified' };
    const NOW = () => Math.floor(Date.now() / 1000);
    const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
    let restore: () => void;
    let person: ReturnType<typeof createMockUserWithTenant>;

    beforeEach(() => {
      restore = turnPasskeysOn();
      configGet.mockReturnValue(undefined);
      person = createMockUserWithTenant();
      // what the database answers, with the number of passkeys when the query asks for it
      prisma.user.findUnique.mockImplementation(async ({ where, select }: { where: { id: string }; select?: object }) => ({ ...person, ...prisma.passkey.countOf(where.id, select) }));
      prisma.passkey.add({ user_id: TEST_USER_ID });
    });
    afterEach(() => restore());

    const organization = (values: object) => Object.assign(person.tenant_users[0].tenant, values);
    /** A second organization of the person, newer than the one the sign-in serves. */
    const alsoIn = (values: object, status = 'active') =>
      person.tenant_users.push({ ...person.tenant_users[0], id: 'm2', tenant_id: 't2', status, tenant: { ...person.tenant_users[0].tenant, id: 't2', ...values } });
    const caller = (values: object = {}) =>
      ({ principal: 'jwt', userId: TEST_USER_ID, email: 'test@example.com', name: 'T', tenantId: TEST_TENANT_ID, authTime: NOW(), sessionStart: NOW(), ...values }) as ConfirmingCaller;
    const REAUTH = { status: 403, response: { code: 'REAUTH_REQUIRED' } };

    describe('sign-in with a password', () => {
      const login = () => service.login({ email: 'test@example.com', password: 'SecurePass123' });
      const REFUSED = { status: 401, response: { code: 'PASSKEY_REQUIRED', message: 'Your organization requires two-step verification. Sign in with your passkey.' } };

      it('only a passkey and an organization that requires two steps: 401 PASSKEY_REQUIRED, no token, no ticket (AC-10)', async () => {
        organization({ mfa_required: true });
        await expect(login()).rejects.toMatchObject(REFUSED);
        expect(tickets.issue).not.toHaveBeenCalled();
        expect(jwtService.sign).not.toHaveBeenCalled();
      });

      it('any available organization counts, not only the one of the sign-in; a closed or lost one does not', async () => {
        alsoIn({ mfa_required: true });
        await expect(login()).rejects.toMatchObject(REFUSED);
        for (const [values, status] of [[{ status: 'cancelled' }, 'active'], [{}, 'suspended']] as const) {
          person.tenant_users.pop();
          alsoIn({ mfa_required: true, ...values }, status);
          await expect(login()).resolves.toHaveProperty('accessToken');
        }
      });

      it('without such an organization all goes as without a passkey, and no passkey is read (AC-11)', async () => {
        await expect(login()).resolves.toHaveProperty('accessToken');
        expect(prisma.passkey.reads).toBe(0);
      });

      it('with an authenticator app the code is asked, as before', async () => {
        organization({ mfa_required: true });
        supabaseService.listMfaFactors.mockResolvedValue({ factors: [TOTP_FACTOR] });
        await expect(login()).resolves.toMatchObject({ mfaRequired: true, mfaEnrolled: true, mfaTicket: 'ticket-1' });
      });

      it('without a passkey, or without the setting, the set-up starts as before', async () => {
        organization({ mfa_required: true });
        restore();
        await expect(login()).resolves.toMatchObject({ mfaRequired: true, mfaEnrolled: false });
        expect(prisma.passkey.reads).toBe(0);
        restore = turnPasskeysOn();
        prisma.passkey.rows.length = 0;
        await expect(login()).resolves.toMatchObject({ mfaRequired: true, mfaEnrolled: false });
      });

      it('passkeys that cannot be read are a 503: no set-up on a guess', async () => {
        organization({ mfa_required: true });
        prisma.passkey.isDown = true;
        await expect(login()).rejects.toMatchObject({ status: 503 });
        expect(tickets.issue).not.toHaveBeenCalled();
      });
    });

    describe('refresh', () => {
      const refresh = (mfaVerifiedAt?: string) => {
        jwtService.verifyToken.mockResolvedValue({ userId: TEST_USER_ID, tenantId: TEST_TENANT_ID, authTime: NOW() - 86_400, mfaVerifiedAt });
        return service.refreshToken({ refreshToken: 'r' });
      };
      beforeEach(() => void organization({ mfa_required: true }));

      it('keeps the proof, also after a day, without the provider (AC-04)', async () => {
        const proof = ago(86_400);
        await refresh(proof);
        expect(jwtService.signRefreshToken).toHaveBeenCalledWith(expect.objectContaining({ mfaVerifiedAt: proof }));
        expect(supabaseService.listMfaFactors).not.toHaveBeenCalled();
      });

      it('a session without a proof is refused as with an authenticator app, also while the provider is down', async () => {
        supabaseService.listMfaFactors.mockRejectedValue(new Error('down'));
        await expect(refresh()).rejects.toMatchObject({ status: 401, response: { code: 'MFA_VERIFICATION_REQUIRED' } });
        expect(jwtService.sign).not.toHaveBeenCalled();
      });

      it('passkeys that cannot be read are a 503', async () => {
        prisma.passkey.isDown = true;
        await expect(refresh()).rejects.toMatchObject({ status: 503 });
        expect(jwtService.sign).not.toHaveBeenCalled();
      });
    });

    describe('switch of organization', () => {
      const switchTo = (mfaVerifiedAt?: string) => {
        const from = caller({ mfaVerifiedAt, sessionStart: 5000, authTime: NOW() - 100 });
        jwtService.verifyToken.mockResolvedValue({ userId: TEST_USER_ID, sessionStart: 5000, authTime: NOW() - 100 });
        return service.switchOrganization(from, { organizationId: 't2', refreshToken: 'r' });
      };
      beforeEach(() => void alsoIn({ mfa_required: true }));

      it('opens with the proof; without it a proof is asked, not a set-up', async () => {
        supabaseService.listMfaFactors.mockRejectedValue(new Error('down'));
        await expect(switchTo(ago(7200))).resolves.toEqual({ accessToken: 'mock-access-token', refreshToken: 'mock-refresh-token' });
        await expect(switchTo()).rejects.toMatchObject({ status: 403, response: { code: 'SUDO_REQUIRED' } });
      });

      it('with neither proof the answer is the one of today', async () => {
        prisma.passkey.rows.length = 0;
        await expect(switchTo(ago(10))).rejects.toMatchObject({ status: 403, response: { code: 'MFA_ENROLLMENT_REQUIRED' } });
      });
    });

    describe('the 5-minute confirmation', () => {
      const confirm = (values: object = {}) => service.assertFreshConfirmation(caller(values), 'POST /x');

      it('needs the second step when a passkey is the proof, and accepts one of the last 5 minutes', async () => {
        organization({ mfa_required: true });
        await expect(confirm()).rejects.toMatchObject(REAUTH);
        await expect(confirm({ mfaVerifiedAt: ago(301) })).rejects.toMatchObject(REAUTH);
        await expect(confirm({ mfaVerifiedAt: ago(290) })).resolves.toBeUndefined();
        await expect(confirm({ mfaVerifiedAt: ago(10), authTime: NOW() - 301 })).rejects.toMatchObject(REAUTH);
      });

      it('a passkey alone makes no duty (AC-11)', async () => {
        await expect(confirm()).resolves.toBeUndefined();
      });

      it('memberships that cannot be read are a 503', async () => {
        prisma.passkey.isDown = true;
        await expect(confirm()).rejects.toMatchObject({ status: 503 });
      });
    });

    describe('set-up of an authenticator app with the password (AC-09)', () => {
      it('needs a fresh proof as well when a passkey is the proof, and is refused before the password is tried', async () => {
        organization({ mfa_required: true });
        for (const mfaVerifiedAt of [undefined, ago(301)]) {
          await expect(service.createMfaSetupSession(caller({ mfaVerifiedAt }), 'pw')).rejects.toMatchObject(REAUTH);
        }
        expect(supabaseService.signInWithPassword).not.toHaveBeenCalled();
        expect(tickets.issue).not.toHaveBeenCalled();
        await expect(service.createMfaSetupSession(caller({ mfaVerifiedAt: ago(290) }), 'pw')).resolves.toEqual({ mfaTicket: 'ticket-1' });
      });

      it('with a passkey and no such organization the password is enough', async () => {
        await expect(service.createMfaSetupSession(caller(), 'pw')).resolves.toEqual({ mfaTicket: 'ticket-1' });
      });
    });

    describe('turning the authenticator app off (AC-13, D-16)', () => {
      beforeEach(() => {
        organization({ mfa_required: true });
        supabaseService.verifyPassword.mockResolvedValue(true);
        supabaseService.listMfaFactors.mockResolvedValue({ factors: [TOTP_FACTOR] });
      });

      it('works in an organization that requires two steps while a passkey stays', async () => {
        await expect(service.disableMfa(TEST_USER_ID, 'pw')).resolves.toEqual({ message: 'MFA disabled successfully' });
        await expect(service.disableConfirmedMfa(caller({ mfaVerifiedAt: ago(10) }))).resolves.toEqual({ message: 'MFA disabled successfully' });
        expect(supabaseService.deleteMfaFactor).toHaveBeenCalledTimes(2);
      });

      it.each(['no passkey', 'a passkey of another host', 'no setting'])('is refused there with %s', async (what) => {
        if (what === 'no passkey') prisma.passkey.rows.length = 0;
        if (what === 'a passkey of another host') prisma.passkey.rows[0].rp_id = 'beta.example.test';
        if (what === 'no setting') restore();
        await expect(service.disableMfa(TEST_USER_ID, 'pw')).rejects.toThrow('MFA is required by your organization and cannot be disabled');
        expect(supabaseService.deleteMfaFactor).not.toHaveBeenCalled();
      });

      it('passkeys that cannot be read are a 503, and nothing is removed', async () => {
        prisma.passkey.isDown = true;
        await expect(service.disableMfa(TEST_USER_ID, 'pw')).rejects.toMatchObject({ status: 503 });
        expect(supabaseService.deleteMfaFactor).not.toHaveBeenCalled();
      });
    });

    describe('the status (D-01)', () => {
      const status = () => service.getMfaStatus(TEST_USER_ID);

      it('tells the number of passkeys, and whether one is the only proof', async () => {
        expect(await status()).toEqual({ enrolled: false, factorType: undefined, passkeys: 1, passkeyOnly: false });
        organization({ mfa_required: true });
        expect(await status()).toEqual({ enrolled: false, factorType: undefined, passkeys: 1, passkeyOnly: true });
        supabaseService.listMfaFactors.mockResolvedValue({ factors: [TOTP_FACTOR] });
        expect(await status()).toEqual({ enrolled: true, factorType: 'totp', passkeys: 1, passkeyOnly: false });
      });

      it('an authenticator app that cannot be read is no "only a passkey"', async () => {
        organization({ mfa_required: true });
        supabaseService.listMfaFactors.mockRejectedValue(new Error('down'));
        expect(await status()).toEqual({ enrolled: false, passkeys: 1, passkeyOnly: false });
        supabaseService.listMfaFactors.mockResolvedValue({} as never);
        expect(await status()).toEqual({ enrolled: false, passkeys: 1, passkeyOnly: false });
      });

      it('without the setting passkeys count for nothing and nobody is read', async () => {
        organization({ mfa_required: true });
        restore();
        expect(await status()).toEqual({ enrolled: false, factorType: undefined, passkeys: 0, passkeyOnly: false });
        expect(prisma.user.findUnique).not.toHaveBeenCalled();
      });
    });
  });
});
