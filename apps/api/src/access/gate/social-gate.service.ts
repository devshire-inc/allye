import { Injectable } from '@nestjs/common';
import { LoggerService } from '../../common/logging/logger.service.js';
import { OrphanGotrueCleanup } from './orphan-gotrue.cleanup.js';
import { SignupGateService, intentExpired, nameFromAddress, type TermsRequired } from './signup-gate.service.js';

/** Tolerance between the GoTrue clock (created_at) and the API clock when deciding "created by this callback". */
export const CALLBACK_CLOCK_SKEW_MS = 5000;
const MAX_NAME_LENGTH = 100;

export type SocialProvider = 'google' | 'github';

/** The only things the callback derives and stores (BR-04, AC-18); `createdHere`: this callback made the provider user. */
export interface SocialFlags {
  emailVerified: boolean;
  provider: SocialProvider | null;
  createdHere: boolean;
}

/** The part of the Supabase session user the gate reads. */
export interface ProviderSessionUser {
  id?: string;
  created_at?: string;
  app_metadata?: { provider?: string; providers?: string[]; [k: string]: unknown };
  user_metadata?: { full_name?: unknown; name?: unknown; [k: string]: unknown };
  identities?: Array<{
    provider?: string;
    id?: string;
    identity_data?: { email?: unknown; email_verified?: unknown; [k: string]: unknown } | null;
  }> | null;
}

export interface ResolveUnknownInput {
  email: string;
  name: string;
  flags: SocialFlags | undefined;
  challenge: string;
  session: { access_token: string; refresh_token: string };
  /** The provider user of this callback's session. */
  providerUserId?: string;
  ip: string | undefined;
}

const emailKey = (email: string): string => email.trim().toLowerCase();

/** What somebody from Google or GitHub without an account gets: the terms step, or the refusal of the sign-up gate. */
@Injectable()
export class SocialGateService {
  constructor(
    private readonly gate: SignupGateService,
    private readonly cleanup: OrphanGotrueCleanup,
  ) {}

  computeFlags(input: { user: ProviderSessionUser | undefined; email: string; callbackStartedAtMs: number }): SocialFlags {
    const { user, email } = input;
    const rawProvider = user?.app_metadata?.provider;
    const provider: SocialProvider | null = rawProvider === 'google' || rawProvider === 'github' ? rawProvider : null;
    if (!user || !provider) return { emailVerified: false, provider: null, createdHere: false };

    const identities = Array.isArray(user.identities) ? user.identities : [];
    const own = identities.find((i) => i?.provider === provider);
    const data = own?.identity_data;
    const emailVerified =
      !!data && data.email_verified === true && typeof data.email === 'string' && emailKey(data.email) === emailKey(email);

    const createdAt = typeof user.created_at === 'string' ? Date.parse(user.created_at) : NaN;
    const createdHere =
      identities.length === 1 &&
      !!own &&
      Array.isArray(user.app_metadata?.providers) &&
      user.app_metadata.providers.length === 1 &&
      user.app_metadata.providers[0] === provider &&
      Number.isFinite(createdAt) &&
      createdAt >= input.callbackStartedAtMs - CALLBACK_CLOCK_SKEW_MS;
    return { emailVerified, provider, createdHere };
  }

  /** Display name offered at the terms step: provider full name or name, else the email local part. */
  deriveName(user: Pick<ProviderSessionUser, 'user_metadata'> | undefined, email: string): string {
    const meta = user?.user_metadata;
    for (const candidate of [meta?.full_name, meta?.name]) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().slice(0, MAX_NAME_LENGTH);
    }
    return nameFromAddress(email);
  }

  /**
   * For an address without an account. An address the provider did not verify proves nothing, so the person only starts again. A
   * provider user that was there before is never adopted, because somebody else may have prepared it. Every refusal deletes the
   * provider user, so that nothing is left of it.
   */
  async resolveUnknown(input: ResolveUnknownInput): Promise<TermsRequired> {
    const { flags } = input;
    const provider = flags?.emailVerified ? flags.provider : null;
    try {
      if (!flags || !provider) throw this.restart('unverified');
      const { email } = await this.gate.check(input.email, input.ip);
      if (!flags.createdHere) throw this.restart('leftover');
      const { access_token, refresh_token } = input.session;
      return await this.gate.openIntent({ email, challenge: input.challenge, social: { provider, name: input.name, session: { access_token, refresh_token } } });
    } catch (error) {
      const userId = input.providerUserId;
      if (userId && (provider || flags?.createdHere)) {
        // Busy: the sign-up of this mailbox is being finished, so its provider user must stay
        await this.gate.exclusively(input.email, () => this.cleanup.deleteIfOrphan({ userId, email: input.email })).catch(() => undefined);
      }
      throw error;
    }
  }

  private restart(reason: 'unverified' | 'leftover') {
    LoggerService.logInfo('social.restart', { service: 'SocialGateService', data: { event: 'social.restart', reason } });
    return intentExpired();
  }
}
