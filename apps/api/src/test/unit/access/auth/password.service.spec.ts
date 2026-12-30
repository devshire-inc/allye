import { Test, TestingModule } from '@nestjs/testing';
import {
  UnauthorizedException,
  BadRequestException,
  NotFoundException,
  InternalServerErrorException,
} from '@nestjs/common';
import { PasswordService } from '../../../../access/auth/password.service';
import { SessionEndService } from '../../../../access/auth/session-end.service.js';
import { AuthBoundaryError } from '../../../../common/http/auth-boundary-error';
import { SupabaseService } from '../../../../access/supabase/supabase.service';
import { PrismaService } from '../../../../database/prisma.service';
import { I18nService } from 'nestjs-i18n';
import { createMockI18nService } from '../../../mocks';
import { ConfigService } from '@nestjs/config';
import { LinkService } from '../../../../access/auth-bridge/link.service.js';
import { MfaLockService } from '../../../../access/auth-bridge/mfa-lock.service.js';
import { MailService } from '../../../../common/mail/mail.service.js';
import { TEST_USER_ID } from '../../../factories';

const SAFE_MESSAGE =
  'If the email exists in our database, you will receive instructions to reset your password.';

const createMockSupabaseService = () => ({
  resetPasswordForEmail: jest.fn(),
  verifyPassword: jest.fn(),
  updateUserPassword: jest.fn(),
});

const createMockPrismaService = () => ({
  user: {
    findUnique: jest.fn(),
  },
});

describe('PasswordService', () => {
  let service: PasswordService;
  let supabaseService: ReturnType<typeof createMockSupabaseService>;
  let prisma: ReturnType<typeof createMockPrismaService>;
  let links: Record<'peek' | 'consume' | 'revokeOthers', jest.Mock>;
  let mfaLock: { endLockAfterReset: jest.Mock };

  beforeEach(async () => {
    links = { peek: jest.fn(), consume: jest.fn(), revokeOthers: jest.fn() };
    mfaLock = { endLockAfterReset: jest.fn().mockResolvedValue(undefined) };
    supabaseService = createMockSupabaseService();
    prisma = createMockPrismaService();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PasswordService,
        { provide: SessionEndService, useValue: { endAll: jest.fn() } },
        { provide: SupabaseService, useValue: supabaseService },
        { provide: PrismaService, useValue: prisma },
        { provide: LinkService, useValue: links },
        { provide: MfaLockService, useValue: mfaLock },
        { provide: MailService, useValue: {} },
        { provide: ConfigService, useValue: { get: (k: string) => (k === 'AUTH_OWN_MAIL_ENABLED' ? 'false' : undefined) } },
        { provide: I18nService, useValue: createMockI18nService() },
      ],
    }).compile();

    service = module.get<PasswordService>(PasswordService);
  });

  // ──────────────────────────────────────────────────────────
  // forgotPassword
  // ──────────────────────────────────────────────────────────
  describe('forgotPassword', () => {
    const dto = { email: 'user@example.com' };

    it('should send reset email and return safe message when user exists', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: TEST_USER_ID, email: dto.email });
      supabaseService.resetPasswordForEmail.mockResolvedValue(undefined);

      const result = await service.forgotPassword(dto);

      expect(result.message).toBe(SAFE_MESSAGE);
      expect(supabaseService.resetPasswordForEmail).toHaveBeenCalledWith(dto.email);
    });

    it('should return same safe message when user does NOT exist (security)', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      const result = await service.forgotPassword(dto);

      expect(result.message).toBe(SAFE_MESSAGE);
      expect(supabaseService.resetPasswordForEmail).not.toHaveBeenCalled();
    });

    it('should return same safe message on unexpected error (security)', async () => {
      prisma.user.findUnique.mockRejectedValue(new Error('DB down'));

      const result = await service.forgotPassword(dto);

      expect(result.message).toBe(SAFE_MESSAGE);
    });
  });

  // ──────────────────────────────────────────────────────────
  // resetPassword
  // ──────────────────────────────────────────────────────────
  describe('resetPassword ends a lock of wrong codes (ALY-337 AC-20)', () => {
    const dto = { linkToken: 'link-1', newPassword: 'N3wP@ss!' };

    beforeEach(() => {
      jest.spyOn(service as unknown as { isPendingSignup: () => Promise<boolean> }, 'isPendingSignup').mockResolvedValue(false);
      links.peek.mockResolvedValue({ userId: TEST_USER_ID });
    });

    it('after the password changed, for the person of the link', async () => {
      await service.resetPassword(dto);
      expect(mfaLock.endLockAfterReset).toHaveBeenCalledWith(TEST_USER_ID);
    });

    it('not when the reset fails', async () => {
      supabaseService.updateUserPassword.mockRejectedValue(new Error('down'));
      await expect(service.resetPassword(dto)).rejects.toBeInstanceOf(AuthBoundaryError);
      expect(mfaLock.endLockAfterReset).not.toHaveBeenCalled();
    });

    it('and a failure of it does not change the answer', async () => {
      mfaLock.endLockAfterReset.mockRejectedValue(new Error('store down'));
      await expect(service.resetPassword(dto)).resolves.toEqual({ message: 'Password reset successfully. You can now login with your new password.' });
      expect(links.revokeOthers).toHaveBeenCalledWith(TEST_USER_ID);
    });
  });

  describe('GoTrue 429 (ALY-226 AC-05)', () => {
    const limited = () => new AuthBoundaryError('AUTH_PROVIDER_RATE_LIMITED');

    it('forgotPassword still returns the generic success (anti-enumeration)', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: TEST_USER_ID, email: 'user@example.com' });
      supabaseService.resetPasswordForEmail.mockRejectedValue(limited());
      const result = await service.forgotPassword({ email: 'user@example.com' });
      expect(result.message).toBe(SAFE_MESSAGE);
    });

    it('changePassword propagates the 429 from verifyPassword, not 500', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: TEST_USER_ID, email: 'u@e.com' });
      supabaseService.verifyPassword.mockRejectedValue(limited());
      const err = await service.changePassword(TEST_USER_ID, { currentPassword: 'a', newPassword: 'b' }).catch((e) => e);
      expect(err).toBeInstanceOf(AuthBoundaryError);
      expect(err.getStatus()).toBe(429);
    });
  });

  // ──────────────────────────────────────────────────────────
  // changePassword
  // ──────────────────────────────────────────────────────────
  describe('changePassword', () => {
    const dto = { currentPassword: 'OldP@ss1', newPassword: 'N3wP@ss!' };

    it('should change password successfully', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: TEST_USER_ID, email: 'u@e.com' });
      supabaseService.verifyPassword.mockResolvedValue(true);
      supabaseService.updateUserPassword.mockResolvedValue(undefined);

      const result = await service.changePassword(TEST_USER_ID, dto);

      expect(result.message).toBe('Password changed successfully.');
      expect(supabaseService.verifyPassword).toHaveBeenCalledWith('u@e.com', dto.currentPassword);
      expect(supabaseService.updateUserPassword).toHaveBeenCalledWith(
        TEST_USER_ID,
        dto.newPassword,
      );
    });

    it('should throw NotFoundException when user not found', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.changePassword(TEST_USER_ID, dto)).rejects.toThrow(NotFoundException);
      expect(supabaseService.verifyPassword).not.toHaveBeenCalled();
    });

    it('should throw UnauthorizedException when current password is wrong', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: TEST_USER_ID, email: 'u@e.com' });
      supabaseService.verifyPassword.mockResolvedValue(false);

      await expect(service.changePassword(TEST_USER_ID, dto)).rejects.toThrow(
        UnauthorizedException,
      );
      expect(supabaseService.updateUserPassword).not.toHaveBeenCalled();
    });

    it('should re-throw NotFoundException through the catch block', async () => {
      prisma.user.findUnique.mockResolvedValue(null);

      await expect(service.changePassword(TEST_USER_ID, dto)).rejects.toThrow(NotFoundException);
    });

    it('should throw InternalServerErrorException on unexpected error', async () => {
      prisma.user.findUnique.mockResolvedValue({ id: TEST_USER_ID, email: 'u@e.com' });
      supabaseService.verifyPassword.mockResolvedValue(true);
      supabaseService.updateUserPassword.mockRejectedValue(new Error('Supabase down'));

      await expect(service.changePassword(TEST_USER_ID, dto)).rejects.toThrow(
        InternalServerErrorException,
      );
    });
  });
});
