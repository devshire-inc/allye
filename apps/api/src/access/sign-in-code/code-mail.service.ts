import { Injectable } from '@nestjs/common';
import { MailService } from '../../common/mail/mail.service.js';
import { renderSignInCodeMail } from '../../common/mail/templates/sign-in-code.template.js';
import { CODE_TTL_MS, SignInCodeService, type CodePurpose, type MadeCode } from './sign-in-code.service.js';

/** Mails a code after the answer has left, once. Nobody waits for it, so it only logs what goes wrong. */
@Injectable()
export class CodeMailService {
  constructor(
    private readonly codes: SignInCodeService,
    private readonly mail: MailService,
  ) {}

  async send(purpose: CodePurpose, make: () => Promise<MadeCode | null>, asked: { askedAt: Date; userAgent?: string }): Promise<void> {
    let address: string | undefined;
    try {
      const made = await make();
      if (!made) return;
      address = made.address;
      const mail = renderSignInCodeMail({ code: made.code, purpose, validForMinutes: CODE_TTL_MS / 60_000, ...asked });
      const result = await this.mail.send({ to: made.address, type: 'sign_in_code', ...mail });
      if (result.ok) this.codes.log('sent', purpose, address);
      else this.codes.log('mail_failed', purpose, address, result.code);
    } catch {
      this.codes.log('mail_failed', purpose, address, 'error');
    }
  }
}
