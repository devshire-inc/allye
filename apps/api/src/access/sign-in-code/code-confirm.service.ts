import { HttpStatus, Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { AuthenticationService, type ConfirmingCaller } from '../auth/authentication.service.js';
import { bridgeError } from '../auth-bridge/auth-bridge.types.js';
import { CodeMailService } from './code-mail.service.js';
import { SignInCodeService, type CodeRequest, type MadeCode } from './sign-in-code.service.js';

const ROUTE = 'POST /api/auth/code/confirm';

/**
 * Confirms a sensitive action of a signed-in person with a code mailed to their own address. Only for a person who must prove no
 * second step: reading a mailbox must never stand in for one, so it is read at both steps.
 */
@Injectable()
export class CodeConfirmService {
  constructor(
    private readonly codes: SignInCodeService,
    private readonly mail: CodeMailService,
    private readonly prisma: PrismaService,
    private readonly authentication: AuthenticationService,
  ) {}

  /** `deliver` mails the code; call it only after `answer` has left. It never throws. */
  async ask(caller: ConfirmingCaller, userAgent?: string): Promise<{ answer: CodeRequest; deliver: () => Promise<void> }> {
    await this.assertMayUseCode(caller, ROUTE);
    const answer = this.codes.newRequest();
    const askedAt = new Date();
    return { answer, deliver: () => this.mail.send('confirm', () => this.make(answer.requestId, caller.userId), { askedAt, userAgent }) };
  }

  async verify(caller: ConfirmingCaller, input: { requestId: string; code: string }): Promise<{ accessToken: string; refreshToken: string }> {
    await this.assertMayUseCode(caller, `${ROUTE}/verify`);
    const codeAt = Math.floor(Date.now() / 1000);
    await this.codes.useConfirmCode({ ...input, userId: caller.userId });
    return this.authentication.renewAfterCode(caller, codeAt);
  }

  /** To the address stored in the account, never to one of the token. */
  private async make(requestId: string, userId: string): Promise<MadeCode | null> {
    const account = await this.prisma.user.findFirst({ where: { id: userId, status: 'active' }, select: { email: true } });
    return account && this.codes.makeConfirmCode({ requestId, userId, address: account.email });
  }

  private async assertMayUseCode(caller: ConfirmingCaller, route: string): Promise<void> {
    this.authentication.assertWebSession(caller, route);
    const proof = await this.authentication.requiredSecondStep(caller.userId);
    if (!proof) return;
    const message = proof === 'passkey' ? 'Confirm with your passkey.' : 'Confirm with the code of your authenticator app.';
    throw bridgeError(HttpStatus.CONFLICT, 'SECOND_FACTOR_REQUIRED', message);
  }
}
