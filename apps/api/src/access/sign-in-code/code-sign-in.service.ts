import { BadRequestException, ForbiddenException, HttpException, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { invalidateUserContext } from '../../common/cache/user-context.cache.js';
import { AuthBoundaryError } from '../../common/http/auth-boundary-error.js';
import { PrismaService } from '../../database/prisma.service.js';
import { CODE_TTL_MS as ONE_TIME_CODE_TTL_MS, codeSignInRecord, isPkceChallenge } from '../auth/oauth-bridge/oauth-bridge.service.js';
import { AuthenticationService } from '../auth/authentication.service.js';
import { AuthBridgeStore } from '../auth-bridge/auth-bridge.store.js';
import { LinkService } from '../auth-bridge/link.service.js';
import { SignupGateService, type TermsRequired } from '../gate/signup-gate.service.js';
import { signInMembership } from '../identity/identity-context.js';
import { meetsPendingSignupConditions, pendingSignupWhere } from '../identity/pending-signup.js';
import { mustSignInWithPasskey } from '../permissions/second-step.js';
import { hasVerifiedSecondFactor } from '../permissions/step-up.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { findCodeAccount, type CodeAccount } from './code-address.js';
import { CodeMailService } from './code-mail.service.js';
import { SignInCodeService, type CodeRequest, type ProvedAddress } from './sign-in-code.service.js';

type LoginResult = Awaited<ReturnType<AuthenticationService['buildLoginResult']>>;
type ProviderSession = Awaited<ReturnType<SupabaseService['createSessionFor']>>;

export interface VerifyInput {
  requestId: string;
  code: string;
  inviteLinkToken?: string;
  codeChallenge?: unknown;
  ip: string | undefined;
  deviceMark?: string;
  correlationId?: string;
}

/**
 * Sign-in with a mailed code. Before the right code nothing tells whether an address has an account; the code is only the
 * first factor, and everything after it is the normal sign-in.
 */
@Injectable()
export class CodeSignInService {
  constructor(
    private readonly codes: SignInCodeService,
    private readonly mail: CodeMailService,
    private readonly store: AuthBridgeStore,
    private readonly links: LinkService,
    private readonly prisma: PrismaService,
    private readonly supabase: SupabaseService,
    private readonly authentication: AuthenticationService,
    private readonly signup: SignupGateService,
  ) {}

  /** `deliver` looks up the account and mails the code; call it only after `answer` has left. It never throws. */
  async ask(input: { email: string; challengeToken?: unknown; ip: string | undefined; deviceMark?: string; userAgent?: string }): Promise<{ answer: CodeRequest; deliver: () => Promise<void> }> {
    const { answer, knownUserId } = await this.codes.open(input);
    const askedAt = new Date();
    const make = () => this.codes.makeSignInCode({ requestId: answer.requestId, email: input.email, knownUserId });
    return { answer, deliver: () => this.mail.send('sign_in', make, { askedAt, userAgent: input.userAgent }) };
  }

  /**
   * `signedInUserId` is set only when the whole sign-in is complete, second factor included. An address without an account gets
   * the terms step, or the refusal of the sign-up gate.
   */
  async verify(input: VerifyInput): Promise<{ body: LoginResult | { code: string } | TermsRequired; signedInUserId: string | null }> {
    const { codeChallenge } = input;
    if (codeChallenge !== undefined && !isPkceChallenge(codeChallenge)) {
      throw new BadRequestException('codeChallenge must be an S256 challenge (43 base64url characters).');
    }
    await this.codes.assertCheckAllowed(input);
    const codeAt = Math.floor(Date.now() / 1000);
    const proved = await this.codes.useSignInCode(input);
    const account = await this.accountOf(proved);
    if (!account) {
      const { email } = await this.signup.check(proved.address, input.ip);
      return { body: await this.signup.openIntent({ email, ...(codeChallenge !== undefined && { challenge: codeChallenge }) }), signedInUserId: null };
    }
    const session = await this.openProviderSession(account, input.correlationId);

    if (codeChallenge !== undefined) {
      const code = await this.issueOneTimeCode(account, session, codeAt, codeChallenge);
      return { body: { code }, signedInUserId: (await this.needsNoMoreSteps(account.id)) ? account.id : null };
    }
    const user = await this.authentication.getUserWithTenant(account.id, input.correlationId);
    this.authentication.assertActive(String(user?.status), input.correlationId);
    const body = await this.authentication.buildLoginResult(user, session, input.correlationId, codeAt, input.inviteLinkToken, codeAt);
    return { body, signedInUserId: 'accessToken' in body ? account.id : null };
  }

  /** The account that has the proved address now, if any. It must still be the one the code was made for. */
  private async accountOf(proved: ProvedAddress): Promise<CodeAccount | null> {
    const account = await findCodeAccount(this.prisma, proved.address);
    if (!account) return null;
    if (account.email !== proved.address || (proved.userId !== null && proved.userId !== account.id)) this.codes.refuseOtherAccount(proved.address);
    if (account.status === 'invited') {
      throw new ForbiddenException({ statusCode: 403, code: 'INVITE_PENDING', message: 'Open the invitation in your email to join your organization first.' });
    }
    return account;
  }

  /**
   * Everything is read and decided before anything changes. An address that was never confirmed at the provider may have been
   * prepared by somebody else, so that account is replaced before it gets a session. A failure signs nobody in.
   */
  private async openProviderSession(account: CodeAccount, correlationId?: string): Promise<ProviderSession> {
    try {
      const provider = await this.supabase.readConfirmation(account.id);
      if (account.status !== 'active') {
        const pending = provider?.confirmed === false && (await meetsPendingSignupConditions(this.prisma, account.id));
        if (!pending) this.authentication.assertActive(account.status, correlationId);
      }
      if (!provider?.confirmed) {
        // An open signup link would set the password typed at that signup
        await this.links.revokeOthers(account.id);
        // A passkey of whoever prepared the account would go on opening it: those of every host, also while passkeys are off
        await this.prisma.passkey.deleteMany({ where: { user_id: account.id } });
        invalidateUserContext(account.id);
        // Before the provider: once the address is confirmed there, an inactive account counts as disabled by an admin
        if (account.status !== 'active') await this.activate(account, correlationId);
        await this.supabase.replaceUnconfirmedUser(account);
      }
      return await this.supabase.createSessionFor(account.id);
    } catch (error) {
      throw error instanceof HttpException ? error : new AuthBoundaryError('AUTH_UNAVAILABLE');
    }
  }

  /** The write carries the same conditions as the read, so a change made meanwhile is not overwritten. */
  private async activate(account: CodeAccount, correlationId?: string): Promise<void> {
    const { count } = await this.prisma.user.updateMany({ where: pendingSignupWhere(account.id), data: { status: 'active', updated_at: new Date() } });
    if (count !== 1) this.authentication.assertActive(account.status, correlationId);
    invalidateUserContext(account.id);
  }

  private async issueOneTimeCode(account: CodeAccount, session: ProviderSession, codeAt: number, challenge: string): Promise<string> {
    const code = randomBytes(32).toString('base64url');
    await this.store.put({
      kind: 'oauth_code',
      id: AuthBridgeStore.sha256(code),
      userId: account.id,
      payload: codeSignInRecord({ challenge, email: account.email, session, codeAt }),
      ttlMs: ONE_TIME_CODE_TTL_MS,
    });
    return code;
  }

  /** Whether the app gets a session for the one-time code without a second factor. In doubt no. */
  private async needsNoMoreSteps(userId: string): Promise<boolean> {
    try {
      const user = await this.authentication.getUserWithTenant(userId);
      const membership = signInMembership(user?.tenant_users);
      if (!user || !membership || membership.tenant.mfa_required) return false;
      if (await mustSignInWithPasskey(this.prisma, user)) return false;
      return !hasVerifiedSecondFactor(await this.supabase.listMfaFactors(userId));
    } catch {
      return false;
    }
  }
}
