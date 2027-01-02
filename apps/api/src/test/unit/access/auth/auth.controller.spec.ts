import { Test, TestingModule } from '@nestjs/testing';
import { AuthController } from '../../../../access/auth/auth.controller.js';
import { AuthService } from '../../../../access/auth/auth.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { HEADERS_METADATA } from '@nestjs/common/constants';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { InviteService } from '../../../../access/auth/invite.service.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import { TermsRepository } from '../../../../modules/terms/infrastructure/terms.repository.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { ResponseEnvelopeInterceptor } from '../../../../common/http/response.interceptor.js';
import { PRIVACY_VERSION, TERMS_VERSION } from '../../../../config/terms-versions.js';

describe('AuthController', () => {
  let controller: AuthController;
  let authService: Record<string, jest.Mock>;

  const mockReq = {
    user: { userId: 'user-1', tenantId: 'tenant-1', teamId: 'team-1', principal: 'jwt' },
    headers: {},
    ip: '127.0.0.1',
  };

  beforeEach(async () => {
    authService = {
      signup: jest.fn(),
      login: jest.fn(),
      socialLogin: jest.fn(),
      forgotPassword: jest.fn(),
      resetPassword: jest.fn(),
      changePassword: jest.fn(),
      refreshToken: jest.fn(),
      logout: jest.fn(),
      getProfile: jest.fn(),
      updateProfile: jest.fn(),
      verifyEmail: jest.fn(),
      resendVerificationEmail: jest.fn(),
      updateLanguage: jest.fn(),
      acceptInvite: jest.fn(),
      previewInvite: jest.fn(),
      joinInvite: jest.fn(),
      switchTeam: jest.fn(),
      switchOrganization: jest.fn(),
      sudoVerify: jest.fn(),
      completeMfa: jest.fn(),
      completeMfaWithTicket: jest.fn(),
      sudoVerifyWithTicket: jest.fn(),
      getMfaStatus: jest.fn(),
      createMfaSetupSession: jest.fn(),
      disableMfa: jest.fn(),
      adminResetMfa: jest.fn(),
      updateTenantSettings: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: authService },
      ],
    })
      .overrideGuard(AuthGuard).useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard).useValue({ canActivate: () => true })
      .compile();

    controller = module.get<AuthController>(AuthController);
  });

  describe('signup', () => {
    it('should call authService.signup with dto and request', async () => {
      const dto = { email: 'test@test.com', password: 'Pass123!', name: 'Test', organizationName: 'Org' };
      const expected = { accessToken: 'token', user: { id: 'user-1' } };
      authService.signup.mockResolvedValue(expected);

      const result = await controller.signup(dto as any, mockReq);

      expect(authService.signup).toHaveBeenCalledWith(dto, mockReq);
      expect(result).toEqual(expected);
    });
  });

  describe('signup body validation (ALY-237 AC-01)', () => {
    it.each([[{}], [{ email: 'not-an-email', extra: 1 }], [{ name: 5 }]])(
      'the global validation pipe lets any body %j reach the handler, so the closed 403 wins over 400',
      async (body) => {
        const paramTypes = Reflect.getMetadata('design:paramtypes', AuthController.prototype, 'signup');
        const out = await createValidationPipe().transform(body, { type: 'body', metatype: paramTypes[0] });
        expect(out).toEqual(body);
      },
    );
  });

  describe('login', () => {
    it('should call authService.login with dto and request', async () => {
      const dto = { email: 'test@test.com', password: 'Pass123!' };
      const expected = { accessToken: 'token', user: { id: 'user-1' } };
      authService.login.mockResolvedValue(expected);

      const result = await controller.login(dto as any, mockReq);

      expect(authService.login).toHaveBeenCalledWith(dto, mockReq);
      expect(result).toEqual(expected);
    });
  });

  describe('socialLogin', () => {
    it('should call authService.socialLogin with dto and request', async () => {
      const dto = { supabaseAccessToken: 'token-123' };
      const expected = { accessToken: 'jwt-token' };
      authService.socialLogin.mockResolvedValue(expected);

      const result = await controller.socialLogin(dto as any, mockReq);

      expect(authService.socialLogin).toHaveBeenCalledWith(dto, mockReq);
      expect(result).toEqual(expected);
    });
  });

  describe('forgotPassword', () => {
    it('should call authService.forgotPassword with dto', async () => {
      const dto = { email: 'test@test.com' };
      const expected = { message: 'Email sent' };
      authService.forgotPassword.mockResolvedValue(expected);

      const result = await controller.forgotPassword(dto as any);

      expect(authService.forgotPassword).toHaveBeenCalledWith(dto);
      expect(result).toEqual(expected);
    });
  });

  describe('resetPassword', () => {
    it('should call authService.resetPassword with dto', async () => {
      const dto = { token: 'reset-token', password: 'NewPass123!' };
      const expected = { message: 'Password reset' };
      authService.resetPassword.mockResolvedValue(expected);

      const result = await controller.resetPassword(dto as any);

      expect(authService.resetPassword).toHaveBeenCalledWith(dto);
      expect(result).toEqual(expected);
    });
  });

  describe('changePassword', () => {
    it('should extract userId from req and call authService.changePassword', async () => {
      const dto = { currentPassword: 'Old123!', newPassword: 'New123!' };
      const expected = { message: 'Password changed' };
      authService.changePassword.mockResolvedValue(expected);

      const result = await controller.changePassword(dto as any, mockReq);

      expect(authService.changePassword).toHaveBeenCalledWith('user-1', dto);
      expect(result).toEqual(expected);
    });
  });

  describe('refreshToken', () => {
    it('should call authService.refreshToken with dto and request', async () => {
      const dto = { refreshToken: 'refresh-token-123' };
      const expected = { accessToken: 'new-token' };
      authService.refreshToken.mockResolvedValue(expected);

      const result = await controller.refreshToken(dto as any, mockReq);

      expect(authService.refreshToken).toHaveBeenCalledWith(dto, mockReq);
      expect(result).toEqual(expected);
    });
  });

  describe('logout', () => {
    it('should call authService.logout with dto', async () => {
      const dto = { refreshToken: 'token-to-invalidate' };
      const expected = { message: 'Logged out' };
      authService.logout.mockResolvedValue(expected);

      const result = await controller.logout(dto as any);

      expect(authService.logout).toHaveBeenCalledWith(dto);
      expect(result).toEqual(expected);
    });
  });

  describe('getProfile', () => {
    // ALY-241 AC-09: the profile answer must never be served from a client/proxy cache
    it('declares Cache-Control: no-store on the profile route only', () => {
      const headersOf = (handler: unknown) =>
        (Reflect.getMetadata(HEADERS_METADATA, handler as object) ?? []) as { name: string; value: string }[];
      expect(headersOf(AuthController.prototype.getProfile)).toContainEqual({ name: 'Cache-Control', value: 'no-store' });
      for (const name of ['updateProfile', 'login', 'socialLogin', 'refreshToken', 'acceptInvite', 'updateLanguage']) {
        const handler = (AuthController.prototype as unknown as Record<string, unknown>)[name];
        expect(headersOf(handler).filter((h) => h.name === 'Cache-Control')).toEqual([]);
      }
    });

    it('passes the validated request id to the profile lookup', async () => {
      authService.getProfile.mockResolvedValue({});
      const req = { requestId: 'req-ctrl-1', user: { userId: 'user-1', tenantId: 'tenant-1', isMcpDelegation: true } };

      await controller.getProfile(req);

      expect(authService.getProfile).toHaveBeenCalledWith('user-1', {
        tenantId: 'tenant-1',
        identityMode: 'mcp',
        requestId: 'req-ctrl-1',
      });
    });

    it.each([['jwt', true], ['pat', false], ['delegation', false], ['hook', false], [undefined, false]])(
      'asks for the organizations of the person only for a web session: principal %s (ALY-331 AC-13)',
      async (principal, asked) => {
        await controller.getProfile({ user: { userId: 'user-1', tenantId: 'tenant-1', principal } });

        expect(authService.getProfile.mock.calls[0][1].withOrganizations === true).toBe(asked);
      },
    );
  });

  describe('updateProfile', () => {
    it('should extract userId and call authService.updateProfile', async () => {
      const dto = { name: 'Updated Name' };
      const expected = { message: 'Updated', user: { name: 'Updated Name' } };
      authService.updateProfile.mockResolvedValue(expected);

      const result = await controller.updateProfile(dto as any, mockReq);

      expect(authService.updateProfile).toHaveBeenCalledWith('user-1', dto);
      expect(result).toEqual(expected);
    });
  });

  describe('verifyEmail', () => {
    it('should call authService.verifyEmail with dto', async () => {
      const dto = { token: 'verify-token' };
      const expected = { message: 'Email verified' };
      authService.verifyEmail.mockResolvedValue(expected);

      const result = await controller.verifyEmail(dto as any);

      expect(authService.verifyEmail).toHaveBeenCalledWith(dto);
      expect(result).toEqual(expected);
    });
  });

  describe('resendVerification', () => {
    it('should call authService.resendVerificationEmail with email', async () => {
      const dto = { email: 'test@test.com' };
      const expected = { message: 'Sent' };
      authService.resendVerificationEmail.mockResolvedValue(expected);

      const result = await controller.resendVerification(dto as any);

      expect(authService.resendVerificationEmail).toHaveBeenCalledWith('test@test.com');
      expect(result).toEqual(expected);
    });
  });

  describe('updateLanguage', () => {
    it('should extract userId and call authService.updateLanguage', async () => {
      const dto = { language: 'pt' };
      const expected = { message: 'Updated', user: { language: 'pt' } };
      authService.updateLanguage.mockResolvedValue(expected);

      const result = await controller.updateLanguage(dto as any, mockReq);

      expect(authService.updateLanguage).toHaveBeenCalledWith('user-1', dto);
      expect(result).toEqual(expected);
    });
  });

  describe('acceptInvite', () => {
    it('should call authService.acceptInvite with dto', async () => {
      const dto = { token: 'invite-token', password: 'Pass123!', name: 'Invitee' };
      const expected = { accessToken: 'token', user: { id: 'user-2' } };
      authService.acceptInvite.mockResolvedValue(expected);

      const result = await controller.acceptInvite(dto as any, { headers: { 'user-agent': 'ua/1' } } as any);

      expect(authService.acceptInvite).toHaveBeenCalledWith(dto, 'ua/1');
      expect(result).toEqual(expected);
    });
  });

  describe('switchTeam', () => {
    it('should extract userId and call authService.switchTeam', async () => {
      const body = { teamId: 'team-2' };
      const expected = { message: 'Switched' };
      authService.switchTeam.mockResolvedValue(expected);

      const result = await controller.switchTeam(body, mockReq);

      expect(authService.switchTeam).toHaveBeenCalledWith('user-1', mockReq.user.tenantId, 'team-2');
      expect(result).toEqual(expected);
    });
  });

  it('switchOrganization passes the principal and the body, 10 per minute (ALY-331 D-05)', async () => {
    const body = { organizationId: 'tenant-2', refreshToken: 'refresh' };
    authService.switchOrganization.mockResolvedValue({ accessToken: 'a', refreshToken: 'r' });

    await expect(controller.switchOrganization(body, { ...mockReq, requestId: 'req-1' })).resolves.toEqual({ accessToken: 'a', refreshToken: 'r' });

    expect(authService.switchOrganization).toHaveBeenCalledWith(mockReq.user, body, 'req-1');
    const { switchOrganization } = AuthController.prototype;
    expect([Reflect.getMetadata('THROTTLER:LIMITdefault', switchOrganization), Reflect.getMetadata('THROTTLER:TTLdefault', switchOrganization)]).toEqual([10, 60000]);
  });

  it('preview and join pass the link, and join the principal, behind the guard only for join (ALY-332 D-04)', async () => {
    authService.previewInvite.mockResolvedValue({ organizationName: 'Acme', step: 'sign_in' });
    authService.joinInvite.mockResolvedValue({ message: 'ok' });

    await expect(controller.previewInvite({ linkToken: 'LT' })).resolves.toEqual({ organizationName: 'Acme', step: 'sign_in' });
    await expect(controller.joinInvite({ linkToken: 'LT' }, mockReq)).resolves.toEqual({ message: 'ok' });

    expect(authService.previewInvite).toHaveBeenCalledWith('LT');
    expect(authService.joinInvite).toHaveBeenCalledWith(mockReq.user, 'LT');
    const guards = (name: 'previewInvite' | 'joinInvite') => Reflect.getMetadata('__guards__', AuthController.prototype[name]);
    expect([guards('previewInvite'), guards('joinInvite')]).toEqual([undefined, [AuthGuard]]);
  });

  describe('MFA endpoints', () => {
    it('mfaSudoVerify should pass the whole req.user to authService.sudoVerify', async () => {
      const body = { supabaseAccessToken: 'supa-token' };
      const expected = { accessToken: 'new-jwt' };
      authService.sudoVerify.mockResolvedValue(expected);

      const result = await controller.mfaSudoVerify(body, mockReq);

      expect(authService.sudoVerify).toHaveBeenCalledWith(mockReq.user, 'supa-token');
      expect(authService.sudoVerify.mock.calls[0][0]).toBe(mockReq.user);
      expect(result).toEqual(expected);
    });

    it('mfaSudoVerify should pass the principal flags through unchanged', async () => {
      const req = { ...mockReq, user: { userId: 'user-1', tenantId: 'tenant-1', isPat: true } };
      authService.sudoVerify.mockResolvedValue({});

      await controller.mfaSudoVerify({ supabaseAccessToken: 'supa-token' }, req);

      expect(authService.sudoVerify).toHaveBeenCalledWith(
        { userId: 'user-1', tenantId: 'tenant-1', isPat: true },
        'supa-token',
      );
    });

    it('mfaComplete routes an mfaTicket body to completeMfaWithTicket and never to the legacy path (ALY-225.6)', async () => {
      authService.completeMfaWithTicket.mockResolvedValue({ ok: true });

      const result = await controller.mfaComplete({ mfaTicket: 'ticket-1' }, mockReq);

      expect(result).toEqual({ ok: true });
      expect(authService.completeMfaWithTicket).toHaveBeenCalledWith('ticket-1', mockReq, undefined, expect.any(Function));

      await controller.mfaComplete({ mfaTicket: 'ticket-1', inviteLinkToken: 'LT' }, mockReq);
      await controller.mfaComplete({ mfaTicket: 'ticket-1', inviteLinkToken: { a: 1 } as never }, mockReq);
      expect(authService.completeMfaWithTicket.mock.calls.slice(1).map((call) => call[2])).toEqual(['LT', undefined]);
      expect(authService.completeMfa).not.toHaveBeenCalled();
    });

    it('mfaSudoVerify routes an mfaTicket body to sudoVerifyWithTicket with the whole principal (ALY-225.6)', async () => {
      authService.sudoVerifyWithTicket.mockResolvedValue({ ok: true });

      await controller.mfaSudoVerify({ mfaTicket: 'ticket-1' }, mockReq);

      expect(authService.sudoVerifyWithTicket).toHaveBeenCalledWith(mockReq.user, 'ticket-1');
      expect(authService.sudoVerifyWithTicket.mock.calls[0][0]).toBe(mockReq.user);
      expect(authService.sudoVerify).not.toHaveBeenCalled();
    });

    it('mfaComplete should call authService.completeMfa', async () => {
      const body = { supabaseAccessToken: 'supa-token' };
      const expected = { accessToken: 'jwt-after-mfa' };
      authService.completeMfa.mockResolvedValue(expected);

      const result = await controller.mfaComplete(body, mockReq);

      expect(authService.completeMfa).toHaveBeenCalledWith('supa-token', mockReq);
      expect(result).toEqual(expected);
    });

    it('mfaStatus should call authService.getMfaStatus', async () => {
      const expected = { enrolled: true };
      authService.getMfaStatus.mockResolvedValue(expected);

      const result = await controller.mfaStatus(mockReq);

      expect(authService.getMfaStatus).toHaveBeenCalledWith('user-1');
      expect(result).toEqual(expected);
    });

    it('mfaSetupSession should call authService.createMfaSetupSession', async () => {
      const body = { password: 'Pass123!' };
      const expected = { supabaseAccessToken: 'supa-session' };
      authService.createMfaSetupSession.mockResolvedValue(expected);

      const result = await controller.mfaSetupSession(body, mockReq);

      expect(authService.createMfaSetupSession).toHaveBeenCalledWith(mockReq.user, 'Pass123!');
      expect(result).toEqual(expected);
    });

    it.each([
      ['a delegation principal', { userId: 'user-1', principal: 'delegation', isMcpDelegation: true }, 'delegation'],
      ['a PAT principal', { userId: 'user-1', principal: 'pat', isPat: true }, 'pat'],
      ['an execution principal', { userId: 'user-1', principal: 'execution', isSkillDistributionExecution: true }, 'execution'],
      ['a req.user without principal', { userId: 'user-1' }, 'unknown'],
    ])('mfaSetupSession refuses %s with 403 INTERACTIVE_SESSION_REQUIRED (ALY-192 BR-10)', async (_label, user, principal) => {
      const logWarn = jest.spyOn(LoggerService, 'logWarn').mockImplementation();
      try {
        const call = controller.mfaSetupSession({ password: 'Pass123!' }, { ...mockReq, user });

        await expect(call).rejects.toMatchObject({
          status: 403,
          response: { code: 'INTERACTIVE_SESSION_REQUIRED', message: 'Step-up needs a signed-in web session.' },
        });
        expect(authService.createMfaSetupSession).not.toHaveBeenCalled();
        expect(logWarn).toHaveBeenCalledWith('auth.rejected', expect.objectContaining({
          user: { id: 'user-1' },
          data: { event: 'auth.rejected', reason: 'interactive_session_required', principal, route: 'POST /api/auth/mfa/setup-session' },
        }));
        expect(JSON.stringify(logWarn.mock.calls)).not.toContain('Pass123!');
      } finally {
        logWarn.mockRestore();
      }
    });

    it('mfaDisable should call authService.disableMfa', async () => {
      const body = { password: 'Pass123!' };
      const expected = { message: 'MFA disabled' };
      authService.disableMfa.mockResolvedValue(expected);

      const result = await controller.mfaDisable(body, mockReq);

      expect(authService.disableMfa).toHaveBeenCalledWith('user-1', 'Pass123!');
      expect(result).toEqual(expected);
    });

    it('mfaAdminReset should pass the target, the acting tenant and the acting user to authService.adminResetMfa', async () => {
      const body = { userId: 'target-user-id' };
      const expected = { message: 'MFA reset' };
      authService.adminResetMfa.mockResolvedValue(expected);

      const result = await controller.mfaAdminReset(body, mockReq);

      expect(authService.adminResetMfa).toHaveBeenCalledWith('target-user-id', 'tenant-1', 'user-1');
      expect(result).toEqual(expected);
    });
  });

  describe('updateTenantSettings', () => {
    it('should extract tenantId and call authService.updateTenantSettings', async () => {
      const body = { mfa_required: true };
      const expected = { message: 'Settings updated' };
      authService.updateTenantSettings.mockResolvedValue(expected);

      const result = await controller.updateTenantSettings(body, mockReq);

      expect(authService.updateTenantSettings).toHaveBeenCalledWith('tenant-1', body);
      expect(result).toEqual(expected);
    });
  });
});

describe('AuthController accept-invite (wire, real GlobalExceptionsFilter, ALY-241 AC-10)', () => {
  let app: INestApplication;
  let insertMany: jest.Mock;
  let peek: jest.Mock;
  let acceptSpy: jest.Mock;

  beforeEach(async () => {
    insertMany = jest.fn().mockResolvedValue(undefined);
    peek = jest.fn();
    const terms = new TermsService({ insertMany } as unknown as TermsRepository);
    const invite = new InviteService(
      { translate: jest.fn((k: string) => k) } as never,
      {} as never,
      {} as never,
      { peek } as never,
      terms,
    );
    acceptSpy = jest.fn((dto, ua) => invite.acceptInvite(dto, ua));
    const mod = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [{ provide: AuthService, useValue: { acceptInvite: acceptSpy } }],
    })
      .overrideGuard(AuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  it('missing acceptance is a 422 (never a 400 from the pipe) read at error.message.code, nothing peeked', async () => {
    const r = await request(app.getHttpServer())
      .post('/api/auth/accept-invite')
      .send({ linkToken: 'LT', password: 'Password123!' })
      .expect(422);
    expect(r.body.error.statusCode).toBe(422);
    expect(r.body.error.message).toMatchObject({ code: 'TERMS_NOT_ACCEPTED', termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION });
    expect(peek).not.toHaveBeenCalled();
    expect(insertMany).not.toHaveBeenCalled();
  });

  // ALY-332 D-04, D-08
  it.each<[string, object]>([
    ['a password and a pass', { password: 'Password123!', joinPass: 'P' }],
    ['a weak password beside a pass', { password: 'x', joinPass: 'P' }],
    ['a pass that is not text', { joinPass: { a: 1 } }],
  ])('%s is a 400 VALIDATION_FAILED, nothing peeked', async (_case, body) => {
    const r = await request(app.getHttpServer()).post('/api/auth/accept-invite').send({ linkToken: 'LT', ...body }).expect(400);
    expect(r.body.error.message).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(peek).not.toHaveBeenCalled();
  });

  it('a body with neither a password nor a pass is valid: the terms decide (ALY-373)', async () => {
    const r = await request(app.getHttpServer()).post('/api/auth/accept-invite').send({ linkToken: 'LT' }).expect(422);
    expect(r.body.error.message).toMatchObject({ code: 'TERMS_NOT_ACCEPTED' });
    expect(peek).not.toHaveBeenCalled();
  });

  it('threads the request user agent to the service', async () => {
    await request(app.getHttpServer())
      .post('/api/auth/accept-invite')
      .set('User-Agent', 'wire-agent/9')
      .send({ linkToken: 'LT', password: 'Password123!' })
      .expect(422);
    expect(acceptSpy).toHaveBeenCalledWith(expect.objectContaining({ linkToken: 'LT' }), 'wire-agent/9');
  });
});
