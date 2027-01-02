import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LoggerService } from '../../common/logging/logger.service.js';
import { MailService } from '../../common/mail/mail.service.js';
import { renderPasskeyChangedMail, type PasskeyChange } from '../../common/mail/templates/passkey-changed.template.js';
import { PrismaService } from '../../database/prisma.service.js';
import { isOwnMailEnabled, isPasswordsEnded } from '../auth-bridge/auth-bridge.config.js';
import { readPasskeySettings } from './passkey.config.js';

/** Tells the owner of an account by mail that its passkeys changed. */
@Injectable()
export class PasskeyNoticeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly config: ConfigService,
  ) {}

  /**
   * Returns at once: a slow or failing mail changes neither the answer nor its time, and is only logged, without the recipient. No
   * mail cap on purpose: it would let whoever adds a passkey silence the notice. Without passkeys on this server nothing is sent.
   */
  tell(userId: string, change: PasskeyChange): void {
    void this.send(userId, change, new Date());
  }

  private async send(userId: string, change: PasskeyChange, at: Date): Promise<void> {
    const failed = (code: string) => LoggerService.logError('auth_mail_failed', { data: { event: 'auth_mail_failed', type: 'passkey_changed', code } });
    try {
      if (!readPasskeySettings() || !isOwnMailEnabled(this.config)) return;
      const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true, status: true } });
      if (!user || user.status === 'deleted') return;
      const result = await this.mail.send({ to: user.email, type: 'passkey_changed', ...renderPasskeyChangedMail(change, at, !isPasswordsEnded()) });
      if (!result.ok) failed(result.code);
    } catch {
      failed('error');
    }
  }
}
