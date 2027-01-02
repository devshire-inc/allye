import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import { AuthService } from '../../../../access/auth/auth.service';
import { I18nService } from 'nestjs-i18n';
import { UsersService } from '../../../../modules/users/users.service';
import { SupabaseService } from '../../../../access/supabase/supabase.service';
import { PrismaService } from '../../../../database/prisma.service';
import { SignupService } from '../../../../access/auth/signup.service';
import { AuthenticationService } from '../../../../access/auth/authentication.service';
import { PasswordService } from '../../../../access/auth/password.service';
import { ProfileService } from '../../../../access/auth/profile.service';
import { InviteService } from '../../../../access/auth/invite.service';
import { createMockI18nService } from '../../../mocks';

// Mock invalidateUserContext
jest.mock('../../../../common/cache/user-context.cache', () => ({
  invalidateUserContext: jest.fn(),
}));

import { invalidateUserContext } from '../../../../common/cache/user-context.cache';

const createMockUsersService = () => ({});

const createMockSupabaseService = () => ({
});

const createMockPrismaService = () => ({
  teamMember: {
    findUnique: jest.fn(),
  },
  tenant: {
    update: jest.fn(),
  },
});

const createMockSignupService = () => ({
  signup: jest.fn().mockResolvedValue({ message: 'signup-ok' }),
  resendVerification: jest.fn().mockResolvedValue({ message: 'Verification email sent' }),
});

const createMockAuthenticationService = () => ({
  login: jest.fn().mockResolvedValue({ access_token: 'token' }),
  socialLogin: jest.fn().mockResolvedValue({ access_token: 'social-token' }),
  refreshToken: jest.fn().mockResolvedValue({ access_token: 'refreshed' }),
  logout: jest.fn().mockResolvedValue({ message: 'logged-out' }),
  completeMfa: jest.fn().mockResolvedValue({ mfa: true }),
  getMfaStatus: jest.fn().mockResolvedValue({ enrolled: false }),
  createMfaSetupSession: jest.fn().mockResolvedValue({ session: 'mfa-setup' }),
  disableMfa: jest.fn().mockResolvedValue({ disabled: true }),
  adminResetMfa: jest.fn().mockResolvedValue({ reset: true }),
  sudoVerify: jest.fn().mockResolvedValue({ verified: true }),
});

const createMockPasswordService = () => ({
  forgotPassword: jest.fn().mockResolvedValue({ message: 'email-sent' }),
  resetPassword: jest.fn().mockResolvedValue({ message: 'password-reset' }),
  changePassword: jest.fn().mockResolvedValue({ message: 'password-changed' }),
});

const createMockProfileService = () => ({
  getProfile: jest.fn().mockResolvedValue({ id: 'user-1', name: 'Alice' }),
  updateProfile: jest.fn().mockResolvedValue({ updated: true }),
  updateLanguage: jest.fn().mockResolvedValue({ language: 'pt' }),
});

const createMockInviteService = () => ({
  acceptInvite: jest.fn().mockResolvedValue({ accepted: true }),
});

describe('AuthService', () => {
  let service: AuthService;
  let signupService: ReturnType<typeof createMockSignupService>;
  let authenticationService: ReturnType<typeof createMockAuthenticationService>;
  let passwordService: ReturnType<typeof createMockPasswordService>;
  let profileService: ReturnType<typeof createMockProfileService>;
  let inviteService: ReturnType<typeof createMockInviteService>;
  let supabaseService: ReturnType<typeof createMockSupabaseService>;
  let prisma: ReturnType<typeof createMockPrismaService>;

  beforeEach(async () => {
    signupService = createMockSignupService();
    authenticationService = createMockAuthenticationService();
    passwordService = createMockPasswordService();
    profileService = createMockProfileService();
    inviteService = createMockInviteService();
    supabaseService = createMockSupabaseService();
    prisma = createMockPrismaService();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: I18nService, useValue: createMockI18nService() },
        { provide: UsersService, useValue: createMockUsersService() },
        { provide: SupabaseService, useValue: supabaseService },
        { provide: PrismaService, useValue: prisma },
        { provide: SignupService, useValue: signupService },
        { provide: AuthenticationService, useValue: authenticationService },
        { provide: PasswordService, useValue: passwordService },
        { provide: ProfileService, useValue: profileService },
        { provide: InviteService, useValue: inviteService },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
    (invalidateUserContext as jest.Mock).mockClear();
  });

  // -------------------------------------------------------------------------
  // Delegation: SignupService
  // -------------------------------------------------------------------------
  describe('signup()', () => {
    it('should delegate to signupService.signup', async () => {
      const dto = { email: 'test@test.com', password: '123456', name: 'Test' } as any;
      const req = { ip: '127.0.0.1' };

      const result = await service.signup(dto, req);

      expect(signupService.signup).toHaveBeenCalledWith(dto, req);
      expect(result).toEqual({ message: 'signup-ok' });
    });
  });

  // -------------------------------------------------------------------------
  // Delegation: AuthenticationService
  // -------------------------------------------------------------------------
  describe('login()', () => {
    it('should delegate to authenticationService.login', async () => {
      const dto = { email: 'a@b.com', password: 'pass' } as any;
      const req = { ip: '1.2.3.4' };

      const result = await service.login(dto, req);

      expect(authenticationService.login).toHaveBeenCalledWith(dto, req);
      expect(result).toEqual({ access_token: 'token' });
    });
  });

  describe('socialLogin()', () => {
    it('should delegate to authenticationService.socialLogin', async () => {
      const dto = { provider: 'google', access_token: 'g-token' } as any;
      const req = {};

      const result = await service.socialLogin(dto, req);

      expect(authenticationService.socialLogin).toHaveBeenCalledWith(dto, req);
      expect(result).toEqual({ access_token: 'social-token' });
    });
  });

  describe('refreshToken()', () => {
    it('should delegate to authenticationService.refreshToken', async () => {
      const dto = { refresh_token: 'old-token' } as any;
      const req = {};

      const result = await service.refreshToken(dto, req);

      expect(authenticationService.refreshToken).toHaveBeenCalledWith(dto, req);
      expect(result).toEqual({ access_token: 'refreshed' });
    });
  });

  describe('logout()', () => {
    it('should delegate to authenticationService.logout', async () => {
      const dto = { refresh_token: 'token-to-revoke' } as any;

      const result = await service.logout(dto);

      expect(authenticationService.logout).toHaveBeenCalledWith(dto);
      expect(result).toEqual({ message: 'logged-out' });
    });
  });

  describe('completeMfa()', () => {
    it('should delegate to authenticationService.completeMfa', async () => {
      const result = await service.completeMfa('supabase-token', { ip: '1.2.3.4' });

      expect(authenticationService.completeMfa).toHaveBeenCalledWith('supabase-token', { ip: '1.2.3.4' });
      expect(result).toEqual({ mfa: true });
    });
  });

  describe('getMfaStatus()', () => {
    it('should delegate to authenticationService.getMfaStatus', async () => {
      const result = await service.getMfaStatus('user-1');

      expect(authenticationService.getMfaStatus).toHaveBeenCalledWith('user-1');
      expect(result).toEqual({ enrolled: false });
    });
  });

  describe('createMfaSetupSession()', () => {
    it('should delegate to authenticationService.createMfaSetupSession', async () => {
      const result = await service.createMfaSetupSession({ userId: 'user-1' } as never, 'password');

      expect(authenticationService.createMfaSetupSession).toHaveBeenCalledWith({ userId: 'user-1' }, 'password');
      expect(result).toEqual({ session: 'mfa-setup' });
    });
  });

  describe('disableMfa()', () => {
    it('should delegate to authenticationService.disableMfa', async () => {
      const result = await service.disableMfa('user-1', 'password');

      expect(authenticationService.disableMfa).toHaveBeenCalledWith('user-1', 'password');
      expect(result).toEqual({ disabled: true });
    });
  });

  describe('adminResetMfa()', () => {
    it('should delegate the target, the acting tenant and the acting user to authenticationService.adminResetMfa', async () => {
      const result = await service.adminResetMfa('target-user-id', 'tenant-1', 'user-1');

      expect(authenticationService.adminResetMfa).toHaveBeenCalledWith('target-user-id', 'tenant-1', 'user-1');
      expect(result).toEqual({ reset: true });
    });
  });

  describe('sudoVerify()', () => {
    it('should delegate the caller principal to authenticationService.sudoVerify', async () => {
      const caller = { userId: 'user-1', isPat: true };

      const result = await service.sudoVerify(caller, 'sa-token');

      expect(authenticationService.sudoVerify).toHaveBeenCalledWith(caller, 'sa-token');
      expect(authenticationService.sudoVerify.mock.calls[0][0]).toBe(caller);
      expect(result).toEqual({ verified: true });
    });
  });

  // -------------------------------------------------------------------------
  // Delegation: PasswordService
  // -------------------------------------------------------------------------
  describe('forgotPassword()', () => {
    it('should delegate to passwordService.forgotPassword', async () => {
      const dto = { email: 'a@b.com' } as any;

      const result = await service.forgotPassword(dto);

      expect(passwordService.forgotPassword).toHaveBeenCalledWith(dto);
      expect(result).toEqual({ message: 'email-sent' });
    });
  });

  describe('resetPassword()', () => {
    it('should delegate to passwordService.resetPassword', async () => {
      const dto = { token: 'reset-token', password: 'new-pass' } as any;

      const result = await service.resetPassword(dto);

      expect(passwordService.resetPassword).toHaveBeenCalledWith(dto);
      expect(result).toEqual({ message: 'password-reset' });
    });
  });

  describe('changePassword()', () => {
    it('should delegate to passwordService.changePassword', async () => {
      const dto = { old_password: 'old', new_password: 'new' } as any;

      const result = await service.changePassword('user-1', dto);

      expect(passwordService.changePassword).toHaveBeenCalledWith('user-1', dto);
      expect(result).toEqual({ message: 'password-changed' });
    });
  });

  // -------------------------------------------------------------------------
  // Delegation: ProfileService
  // -------------------------------------------------------------------------
  describe('getProfile()', () => {
    it('should delegate to profileService.getProfile', async () => {
      const result = await service.getProfile('user-1', { tenantId: 't1' });

      expect(profileService.getProfile).toHaveBeenCalledWith('user-1', { tenantId: 't1' });
      expect(result).toEqual({ id: 'user-1', name: 'Alice' });
    });

    it('should work without options', async () => {
      await service.getProfile('user-1');

      expect(profileService.getProfile).toHaveBeenCalledWith('user-1', undefined);
    });
  });

  describe('updateProfile()', () => {
    it('should delegate to profileService.updateProfile', async () => {
      const dto = { name: 'New Name' } as any;

      const result = await service.updateProfile('user-1', dto);

      expect(profileService.updateProfile).toHaveBeenCalledWith('user-1', dto);
      expect(result).toEqual({ updated: true });
    });
  });

  describe('updateLanguage()', () => {
    it('should delegate to profileService.updateLanguage', async () => {
      const dto = { language: 'pt' } as any;

      const result = await service.updateLanguage('user-1', dto);

      expect(profileService.updateLanguage).toHaveBeenCalledWith('user-1', dto);
      expect(result).toEqual({ language: 'pt' });
    });
  });

  // -------------------------------------------------------------------------
  // Delegation: InviteService
  // -------------------------------------------------------------------------
  describe('acceptInvite()', () => {
    it('should delegate to inviteService.acceptInvite', async () => {
      const dto = { token: 'invite-token' } as any;

      const result = await service.acceptInvite(dto, 'ua/1');

      expect(inviteService.acceptInvite).toHaveBeenCalledWith(dto, 'ua/1');
      expect(result).toEqual({ accepted: true });
    });
  });

  // -------------------------------------------------------------------------
  // Direct logic: resendVerificationEmail
  // -------------------------------------------------------------------------
  describe('resendVerificationEmail()', () => {
    // Both flag values are exercised per case (signup is closed, ALY-237).
    beforeEach(() => {
      process.env.AUTH_OWN_MAIL_ENABLED = 'false';
    });
    afterEach(() => {
      delete process.env.AUTH_OWN_MAIL_ENABLED;
    });

    it.each(['false', 'true'])('AC-02/BR-03: with AUTH_OWN_MAIL_ENABLED=%s it delegates to SignupService', async (flag) => {
      process.env.AUTH_OWN_MAIL_ENABLED = flag;
      signupService.resendVerification.mockResolvedValue({ message: 'Verification email sent' });

      const result = await service.resendVerificationEmail('test@test.com');

      expect(signupService.resendVerification).toHaveBeenCalledWith('test@test.com');
      expect(result).toEqual({ message: 'Verification email sent' });
    });
  });

  // -------------------------------------------------------------------------
  // Direct logic: switchTeam
  // -------------------------------------------------------------------------
  describe('switchTeam()', () => {
    it('should switch team when user is a member', async () => {
      const mockMembership = {
        user_id: 'user-1',
        team_id: 'team-2',
        team: { id: 'team-2', name: 'Team Beta', prefix: 'BETA' },
      };
      prisma.teamMember.findUnique.mockResolvedValue(mockMembership);

      const result = await service.switchTeam('user-1', 'tenant-1', 'team-2');

      expect(prisma.teamMember.findUnique).toHaveBeenCalledWith({
        where: { user_id_team_id: { user_id: 'user-1', team_id: 'team-2' }, team: { tenant_id: 'tenant-1', deleted_at: null } },
        include: { team: { select: { id: true, name: true, prefix: true } } },
      });
      expect(invalidateUserContext).toHaveBeenCalledWith('user-1');
      expect(result).toEqual({
        message: 'Team switched successfully',
        team: { id: 'team-2', name: 'Team Beta', prefix: 'BETA' },
      });
    });

    it('should throw ForbiddenException when user is not a member', async () => {
      prisma.teamMember.findUnique.mockResolvedValue(null);

      await expect(service.switchTeam('user-1', 'tenant-1', 'team-99')).rejects.toThrow(ForbiddenException);
      await expect(service.switchTeam('user-1', 'tenant-1', 'team-99')).rejects.toThrow('You are not a member of this team');
    });

    it('should not invalidate cache when membership not found', async () => {
      prisma.teamMember.findUnique.mockResolvedValue(null);

      await expect(service.switchTeam('user-1', 'tenant-1', 'team-99')).rejects.toThrow();
      expect(invalidateUserContext).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Direct logic: updateTenantSettings
  // -------------------------------------------------------------------------
  describe('updateTenantSettings()', () => {
    it('should update tenant MFA settings', async () => {
      const mockTenant = { id: 'tenant-1', mfa_required: true };
      prisma.tenant.update.mockResolvedValue(mockTenant);

      const result = await service.updateTenantSettings('tenant-1', { mfa_required: true });

      expect(prisma.tenant.update).toHaveBeenCalledWith({
        where: { id: 'tenant-1' },
        data: {
          mfa_required: true,
          updated_at: expect.any(Date),
        },
      });
      expect(result).toEqual(mockTenant);
    });

    it('should disable MFA for tenant', async () => {
      const mockTenant = { id: 'tenant-1', mfa_required: false };
      prisma.tenant.update.mockResolvedValue(mockTenant);

      const result = await service.updateTenantSettings('tenant-1', { mfa_required: false });

      expect(prisma.tenant.update).toHaveBeenCalledWith({
        where: { id: 'tenant-1' },
        data: {
          mfa_required: false,
          updated_at: expect.any(Date),
        },
      });
      expect(result).toEqual(mockTenant);
    });
  });
});
