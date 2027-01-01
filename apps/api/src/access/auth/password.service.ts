import { HttpException, Inject, Injectable, Optional, UnauthorizedException, NotFoundException, InternalServerErrorException } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { SupabaseService } from '../supabase/supabase.service.js';
import { ForgotPasswordDto } from './dto/forgot-password.dto.js';
import { ResetPasswordDto } from './dto/reset-password.dto.js';
import { ChangePasswordDto } from './dto/change-password.dto.js';
import { PrismaService } from '../../database/prisma.service.js';
import { AuthBoundaryError } from '../../common/http/auth-boundary-error.js';
import { meetsPendingSignupConditions, pendingSignupWhere } from '../identity/pending-signup.js';
import { ConfigService } from '@nestjs/config';
import { LinkService } from '../auth-bridge/link.service.js';
import { MfaLockService } from '../auth-bridge/mfa-lock.service.js';
import { isOwnMailEnabled } from '../auth-bridge/auth-bridge.config.js';
import { MailService } from '../../common/mail/mail.service.js';
import { renderPasswordChangedMail } from '../../common/mail/templates/password-changed.template.js';
import { renderRecoveryMail } from '../../common/mail/templates/recovery.template.js';
import { LoggerService } from '../../common/logging/logger.service.js';
import { getFrontendUrl } from '../../config/environments.js';
import { SessionEndService } from './session-end.service.js';
import { AuditAction } from '../../modules/audit/types/audit.types.js';
import { PUSH_SUBSCRIPTION_CLEANER, dropPushSubscriptions, type PushSubscriptionCleaner } from '../../modules/live/push/push-subscription-cleaner.port.js';
import { findByAddress } from '../../modules/users/infrastructure/same-address.js';


export const PASSWORD_UPDATE_FAILED = 'PASSWORD_UPDATE_FAILED' as const;

/**
 * 🔑 PASSWORD SERVICE
 * Responsabilidade: Gerenciamento de senhas (forgot, reset, change)
 * Princípio: Single Responsibility
 */
@Injectable()
export class PasswordService {
  constructor(
    private readonly i18n: I18nService,
    private readonly supabaseService: SupabaseService,
    private readonly prisma: PrismaService,
    private readonly linkService: LinkService,
    private readonly mailService: MailService,
    private readonly config: ConfigService,
    private readonly sessions: SessionEndService,
    /** ALY-274 AC-14: best-effort deletion of the user's push subscriptions after a password reset or change. */
    @Optional() @Inject(PUSH_SUBSCRIPTION_CLEANER) private readonly pushCleaner?: PushSubscriptionCleaner,
    /** ALY-337 AC-20: a completed reset through the mailed link ends a running lock of wrong codes. */
    @Optional() private readonly mfaLock?: MfaLockService,
  ) {}

  /** Ends every sign-in of the person, without a change of the password; the caller checked the confirmation. */
  endAllSessions(userId: string): Promise<void> {
    return this.sessions.endAllOnRequest(userId);
  }

  private findUser(typed: string) {
    return findByAddress(this.prisma.user, typed, (email) => this.prisma.user.findUnique({ where: { email } }));
  }

  /**
   * Own-mail recovery (ALY-225 BR-03, BR-11): runs after the neutral answer was returned and is never awaited by the
   * handler. Over the per-recipient cap nothing is generated, so the existing valid link stays. Failures are only
   * logged, never with the recipient, the link token or a provider text.
   */
  private async sendOwnRecovery(email: string): Promise<void> {
    try {
      const user = await this.findUser(email);
      if (!user || (user as { status?: string }).status === 'deleted') return;
      if (!(await this.linkService.checkMailCap('recovery', user.email, undefined, 'neutral'))) return;
      const { linkToken } = await this.linkService.issue('recovery', user.id);
      const linkUrl = `${getFrontendUrl()}/reset-password?t=${encodeURIComponent(linkToken)}`;
      // to the address of the row, never to the typed text
      const result = await this.mailService.send({ to: user.email, type: 'recovery', ...renderRecoveryMail({ linkUrl }) });
      if (!result.ok) LoggerService.logError('auth_mail_failed', { data: { event: 'auth_mail_failed', type: 'recovery', code: result.code } });
    } catch {
      LoggerService.logError('auth_mail_failed', { data: { event: 'auth_mail_failed', type: 'recovery', code: 'error' } });
    }
  }

  /**
   * Tells the owner that the password changed (ALY-321). Never awaited: a slow or failing mail changes neither the answer
   * nor its time, and is only logged, without the recipient. No mail cap on purpose (D-01): it would let whoever changes
   * a stolen password silence the notice.
   */
  private async tellPasswordChanged(userId: string): Promise<void> {
    if (!isOwnMailEnabled(this.config)) return;
    const changedAt = new Date();
    try {
      const user = await this.prisma.user.findUnique({ where: { id: userId } });
      if (!user || (user as { status?: string }).status === 'deleted') return;
      const result = await this.mailService.send({ to: user.email, type: 'password_changed', ...renderPasswordChangedMail(changedAt) });
      if (!result.ok) LoggerService.logError('auth_mail_failed', { data: { event: 'auth_mail_failed', type: 'password_changed', code: result.code } });
    } catch {
      LoggerService.logError('auth_mail_failed', { data: { event: 'auth_mail_failed', type: 'password_changed', code: 'error' } });
    }
  }

  /** The password is already changed here, so a failure is told as what it is (AC-08). */
  private async endSessionsAfterPasswordChange(userId: string, cause: AuditAction.PASSWORD_CHANGE | AuditAction.PASSWORD_RESET) {
    try {
      await this.sessions.endAll(userId, cause);
    } catch {
      LoggerService.logError('session_end_failed', { data: { event: 'session_end_failed', cause } });
      throw new AuthBoundaryError('SESSION_END_FAILED');
    }
  }

  /**
   * 📧 ESQUECI A SENHA
   */
  async forgotPassword(forgotPasswordDto: ForgotPasswordDto) {
    if (isOwnMailEnabled(this.config)) {
      void this.sendOwnRecovery(forgotPasswordDto.email);
      return {
        message: 'If the email exists in our database, you will receive instructions to reset your password.'
      };
    }
    try {
      const { email } = forgotPasswordDto;
      
      // 1. Verificar se usuário existe
      const user = await this.findUser(email);

      if (!user) {
        // Por segurança, sempre retornamos sucesso mesmo se o email não existir
        return { 
          message: 'If the email exists in our database, you will receive instructions to reset your password.' 
        };
      }

      // 2. Solicitar reset de senha no Supabase
      await this.supabaseService.resetPasswordForEmail(user.email);

      return { 
        message: 'If the email exists in our database, you will receive instructions to reset your password.' 
      };
    } catch (error) {
      // Anti-enumeration: a GoTrue 429 is swallowed on purpose (logged as gotrue_429 by the mapper).
      return { 
        message: 'If the email exists in our database, you will receive instructions to reset your password.' 
      };
    }
  }

  /**
   * A signup that never verified its email (ALY-301 D-05): the local conditions, then the email unconfirmed in GoTrue.
   * Read before the reset changes anything, because revoking the sessions confirms the email (D-01).
   */
  private async isPendingSignup(userId: string): Promise<boolean> {
    if (!(await meetsPendingSignupConditions(this.prisma, userId))) return false;
    return !(await this.supabaseService.isEmailConfirmed(userId));
  }

  /**
   * Recovery link redemption (ALY-225 AC-05, AC-07, AC-27, BR-10, BR-15). The password policy is enforced by the DTO
   * before this runs. Order: peek (type/expiry errors change nothing) -> GoTrue password update -> end every session
   * -> consume the link -> delete the user's other open links. A failure before the consume keeps the link and answers a
   * retryable error without provider text. Returns no API session; the user signs in normally.
   */
  async resetPassword({ linkToken, newPassword }: ResetPasswordDto) {
    const { userId } = await this.linkService.peek('recovery', linkToken);
    try {
      const pendingSignup = await this.isPendingSignup(userId);
      await this.supabaseService.updateUserPassword(userId, newPassword);
      void this.tellPasswordChanged(userId);
      // a redeemed recovery link proves the mailbox, so a pending signup becomes active, and nobody else (ALY-301 BR-01,
      // BR-02). The write carries the same conditions, so a change made meanwhile is not overwritten (D-03)
      if (pendingSignup) {
        await this.prisma.user.updateMany({
          where: pendingSignupWhere(userId),
          data: { status: 'active', updated_at: new Date() },
        });
      }
      await this.sessions.endAll(userId, AuditAction.PASSWORD_RESET);
    } catch {
      LoggerService.logError('auth_link_redeem_failed', { data: { event: 'auth_link_redeem_failed', type: 'recovery' } });
      throw new AuthBoundaryError(PASSWORD_UPDATE_FAILED);
    }
    // ALY-274 AC-14, D-13: after the sessions were revoked, outside the try above (a cleanup problem is never a 503); best effort
    await dropPushSubscriptions(this.pushCleaner, userId);
    await this.linkService.consume('recovery', linkToken);
    // best effort (ALY-337 AC-20): the password is changed, whatever happens to the lock
    await this.mfaLock?.endLockAfterReset(userId).catch(() => undefined);
    await this.linkService.revokeOthers(userId);
    return { message: 'Password reset successfully. You can now login with your new password.' };
  }

  /**
   * 🔐 ALTERAR SENHA (usuário logado)
   */
  async changePassword(userId: string, changePasswordDto: ChangePasswordDto) {
    try {
      const { currentPassword, newPassword } = changePasswordDto;
      
      // 1. Buscar usuário
      const user = await this.prisma.user.findUnique({
        where: { id: userId }
      });

      if (!user) {
        throw new NotFoundException('User not found');
      }

      // 2. Verificar senha atual no Supabase
      const isValidPassword = await this.supabaseService.verifyPassword(user.email, currentPassword);
      
      if (!isValidPassword) {
        throw new UnauthorizedException('Current password is incorrect');
      }

      // 3. Atualizar senha no Supabase
      await this.supabaseService.updateUserPassword(userId, newPassword);
      void this.tellPasswordChanged(userId);
      // every sign-in, this one too (AC-02, AC-03)
      await this.endSessionsAfterPasswordChange(userId, AuditAction.PASSWORD_CHANGE);
      // ALY-274 AC-14, D-13: best effort
      await dropPushSubscriptions(this.pushCleaner, userId);

      return { 
        message: 'Password changed successfully.' 
      };
    } catch (error) {
      if (error instanceof AuthBoundaryError || error instanceof HttpException && error.getStatus() >= 500) throw error;
      if (error instanceof UnauthorizedException || error instanceof NotFoundException) {
        throw error;
      }
      
      throw new InternalServerErrorException('Error changing password. Please try again.');
    }
  }
}
