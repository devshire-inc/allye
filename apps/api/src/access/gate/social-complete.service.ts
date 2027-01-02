import { randomBytes, randomUUID } from 'node:crypto';
import { HttpException, Injectable, InternalServerErrorException } from '@nestjs/common';
import { LoggerService } from '../../common/logging/logger.service.js';
import { PrismaService } from '../../database/prisma.service.js';
import { TermsService } from '../../modules/terms/terms.service.js';
import { UsersRepository } from '../../modules/users/infrastructure/users.repository.js';
import { AuthenticationService } from '../auth/authentication.service.js';
import { CODE_TTL_MS, codeSignInRecord } from '../auth/oauth-bridge/oauth-bridge.service.js';
import { AuthBridgeStore } from '../auth-bridge/auth-bridge.store.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { normalizeWaitlistEmail } from '../waitlist/email-normalize.js';
import { accessAlreadyRedeemedError } from './create-account.tx.js';
import type { SocialCompleteDto } from './dto/social-complete.dto.js';
import { OrphanGotrueCleanup } from './orphan-gotrue.cleanup.js';
import { RedeemService } from './redeem.service.js';
import { SignupGateService, intentExpired, nameFromAddress, type SignupIntent } from './signup-gate.service.js';
import type { SocialFlags } from './social-gate.service.js';

const MAX_NAME_LENGTH = 100;

type ProviderSession = { access_token: string; refresh_token: string };
type LoginResult = Awaited<ReturnType<AuthenticationService['buildLoginResult']>>;

export interface CompleteContext {
  ip: string | undefined;
  userAgent?: string | null;
  correlationId?: string;
}

/**
 * Last step of every sign-up, after the address was proved by a mailed code, Google or GitHub: the terms, then the account.
 * 1. The terms are checked first, so a stale version does not spend the intent.
 * 2. The intent is taken, once.
 * 3. The provider user: of the session for Google and GitHub; for a code a new confirmed one with a password nobody knows.
 * 4. One transaction takes the place at the sign-up gate and creates the account.
 * A failure after 3 deletes the provider user, and the person starts again. Logs hold no address, token, code or intent.
 */
@Injectable()
export class SocialCompleteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gate: SignupGateService,
    private readonly store: AuthBridgeStore,
    private readonly terms: TermsService,
    private readonly supabase: SupabaseService,
    private readonly users: UsersRepository,
    private readonly redeem: RedeemService,
    private readonly cleanup: OrphanGotrueCleanup,
    private readonly authentication: AuthenticationService,
  ) {}

  /** `{ code }` for POST /auth/oauth/exchange when an app sent its challenge, else the payload of a sign-in with a code. */
  async complete(dto: SocialCompleteDto, context: CompleteContext): Promise<LoginResult | { code: string }> {
    this.terms.assertCurrentPayload({
      acceptedTerms: dto.acceptedTerms as boolean | undefined,
      termsVersion: dto.termsVersion as string | undefined,
      privacyVersion: dto.privacyVersion as string | undefined,
    });
    const { intent, provedAt } = await this.gate.takeIntent(dto.intent);
    const name = (dto.name?.trim() || intent.social?.name || nameFromAddress(intent.email)).slice(0, MAX_NAME_LENGTH);
    const { userId, session } = await this.gate.exclusively(intent.email, (assertInTime) => this.createAccount(intent, name, context, assertInTime));

    if (intent.challenge !== undefined) return { code: await this.mintCode(intent, intent.challenge, userId, name, session, provedAt) };
    const user = await this.authentication.getUserWithTenant(userId, context.correlationId);
    return this.authentication.buildLoginResult(user, session, context.correlationId, provedAt, undefined, provedAt);
  }

  private async createAccount(
    intent: SignupIntent,
    name: string,
    context: CompleteContext,
    assertInTime: () => void,
  ): Promise<{ userId: string; session: ProviderSession }> {
    let userId = intent.social ? await this.sessionUserId(intent.email, intent.social.session) : undefined;
    try {
      await this.gate.check(intent.email, context.ip);
      let session = intent.social?.session;
      if (!session) {
        await this.deleteLeftover(intent.email);
        // Chosen here, so that the user can be deleted also when the answer of the provider is lost
        userId = randomUUID();
        userId = (await this.supabase.createConfirmedUser({ id: userId, email: intent.email, password: randomBytes(32).toString('base64url'), name })).id;
        session = await this.supabase.createSessionFor(userId);
      }
      assertInTime();
      const id = userId as string;
      const created = await this.prisma.$transaction(
        async (tx) => {
          const claimed = await this.gate.claim(tx, intent.email, context.ip, intent.social?.provider ?? 'code');
          await this.redeem.createAccountTx({ email: intent.email, name, userId: id, terms: this.terms.getCurrentVersions(), userAgent: context.userAgent ?? null }, tx);
          return claimed;
        },
        { timeout: 20_000, maxWait: 20_000 },
      );
      await created();
      return { userId: id, session };
    } catch (error) {
      // Looks for the account first: after a lost answer to the commit it may exist
      if (userId) await this.cleanup.deleteIfOrphan({ userId, email: intent.email });
      if (error instanceof HttpException) throw error;
      LoggerService.logError('signup.failed', { service: 'SocialCompleteService', data: { event: 'signup.failed', errorName: error instanceof Error ? error.name : typeof error } });
      throw new InternalServerErrorException('signup.failed');
    }
  }

  /** The provider validates the session, which must still be the one of the proved address. */
  private async sessionUserId(email: string, session: ProviderSession): Promise<string> {
    const who = await this.supabase.validateSupabaseTokenAndGetAal(session.access_token).catch(() => null);
    if (!who?.userId || normalizeWaitlistEmail(who.email)?.email !== email) throw intentExpired();
    return who.userId;
  }

  /** A provider user of this address that has no account was prepared by an unfinished sign-up or by somebody else. */
  private async deleteLeftover(email: string): Promise<void> {
    const id = await this.supabase.findUserIdByEmail(email);
    if (!id) return;
    if (await this.users.findLiveById(id)) throw accessAlreadyRedeemedError();
    await this.supabase.deleteAuthUser(id);
  }

  /** The same record as the OAuth callback or a code sign-in writes, so the exchange turns it into the normal session. */
  private async mintCode(intent: SignupIntent, challenge: string, userId: string, name: string, session: ProviderSession, provedAt: number): Promise<string> {
    const code = randomBytes(32).toString('base64url');
    const { email, social } = intent;
    const flags: SocialFlags | undefined = social && { emailVerified: true, provider: social.provider, createdHere: true };
    await this.store.put({
      kind: 'oauth_code',
      id: AuthBridgeStore.sha256(code),
      userId,
      payload: social ? { challenge, email, session, flags, name } : codeSignInRecord({ challenge, email, session, codeAt: provedAt }),
      ttlMs: CODE_TTL_MS,
    });
    return code;
  }
}
