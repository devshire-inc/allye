// Social signup gate (ALY-247.3; AC-01..04, AC-08, AC-18, AC-21, AC-25, BR-01, BR-02, BR-04, BR-06, BR-07, BR-12, BR-14).
import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { LoggerService } from '../../common/logging/logger.service.js';
import { MailService } from '../../common/mail/mail.service.js';
import { TermsService } from '../../modules/terms/terms.service.js';
import { AuthBridgeStore } from '../auth-bridge/auth-bridge.store.js';
import { LINK_EXPIRED_MESSAGE, bridgeError } from '../auth-bridge/auth-bridge.types.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { normalizeWaitlistEmail } from '../waitlist/email-normalize.js';
import { sendWaitlistMailIfPending } from '../waitlist/waitlist-post-response.processor.js';
import { WaitlistRepository } from '../waitlist/waitlist.repository.js';
import { ACCESS_REVOKED_MESSAGE } from './access-link.service.js';
import { DisposableDomains, normalizeGateDomain } from './disposable-domains.js';
import { GithubAgeService } from './github-age.service.js';
import { OrphanGotrueCleanup } from './orphan-gotrue.cleanup.js';
import { WaveCapacityService } from './wave-capacity.service.js';

/** D-21: the neutral message of every queued outcome. */
export const QUEUED_MESSAGE = "You're on the list — we'll email you when your access is ready.";
export const ACCESS_EMAIL_MISMATCH = 'ACCESS_EMAIL_MISMATCH';
export const ACCESS_EMAIL_MISMATCH_MESSAGE =
  'This Google or GitHub account uses a different email than your invitation. Use the invited email, or open the link from your invitation again.';

export const INTENT_EXPIRED = 'INTENT_EXPIRED';
export const INTENT_EXPIRED_MESSAGE = 'This sign-in step expired. Start again from the sign-in page.';
export const SOCIAL_INTENT_TTL_MS = 15 * 60 * 1000;
/** Tolerance between the GoTrue clock (created_at) and the API clock when deciding "created by this callback". */
export const CALLBACK_CLOCK_SKEW_MS = 5000;
const MAX_NAME_LENGTH = 100;

export const SOCIAL_AFTER_RESPONSE = Symbol('SOCIAL_AFTER_RESPONSE');
export type SocialAfterResponse = (task: () => Promise<void>) => void;
const deferToNextTurn: SocialAfterResponse = (task) => {
  setImmediate(() => {
    void task().catch(() => undefined);
  });
};

export type SocialProvider = 'google' | 'github';

/** The only things the callback derives and stores (BR-04, AC-18); `createdHere` is the BR-14 verdict. */
export interface SocialFlags {
  emailVerified: boolean;
  provider: SocialProvider | null;
  githubOldEnough: boolean | null;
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
    identity_data?: { email?: unknown; email_verified?: unknown; provider_id?: unknown; sub?: unknown; [k: string]: unknown } | null;
  }> | null;
}

/** The sealed record under the intent id (kind social_intent, user_id NULL); read by social/complete (ALY-247.4). */
export interface SocialIntentRecord {
  email: string;
  provider: SocialProvider;
  name: string;
  /** PKCE challenge of the client that started the flow; the code minted by complete is bound to it. */
  challenge: string;
  session: { access_token: string; refresh_token: string };
  /** sha256 of the access link used at start-with-link, when any. */
  linkHash?: string;
}

export type SocialExchangeResult =
  | { outcome: 'queued'; message: string }
  | { outcome: 'terms_required'; intent: string; email: string; name: string; termsVersion: string; privacyVersion: string };

export interface ResolveUnknownInput {
  email: string;
  name: string;
  flags: SocialFlags | undefined;
  challenge: string;
  session: { access_token: string; refresh_token: string };
  linkHash?: string;
  /** The GoTrue user id of this callback's session (oauth_code owner); lets a queued exchange remove its orphan (ALY-247.5). */
  goTrueUserId?: string;
}

function log(event: string, level: 'info' | 'warn' = 'info', data: Record<string, unknown> = {}): void {
  try {
    const context = { service: 'SocialGateService', data: { event, ...data } };
    if (level === 'warn') LoggerService.logWarn(event, context);
    else LoggerService.logInfo(event, context);
  } catch {
    // logging never turns into an exception
  }
}

const queued = (): SocialExchangeResult => ({ outcome: 'queued', message: QUEUED_MESSAGE });
const emailKey = (email: string): string => email.trim().toLowerCase();

/**
 * Decides what an unknown social email gets (BR-01, D-60) and holds the social intent (BR-05 first half). Nothing
 * local is created here: an admitted attempt stores a sealed single-use intent (no user id, 15 minutes) and answers
 * terms_required; everything else answers the same neutral queued body (BR-07).
 */
@Injectable()
export class SocialGateService {
  private readonly schedule: SocialAfterResponse;
  private readonly orphanCleanup: OrphanGotrueCleanup;

  constructor(
    private readonly repository: WaitlistRepository,
    private readonly capacity: WaveCapacityService,
    private readonly disposable: DisposableDomains,
    private readonly store: AuthBridgeStore,
    private readonly githubAge: GithubAgeService,
    private readonly terms: TermsService,
    private readonly supabase: SupabaseService,
    private readonly mail: MailService,
    @Optional() @Inject(SOCIAL_AFTER_RESPONSE) schedule?: SocialAfterResponse,
    @Optional() orphanCleanup?: OrphanGotrueCleanup,
  ) {
    this.schedule = schedule ?? deferToNextTurn;
    this.orphanCleanup = orphanCleanup ?? new OrphanGotrueCleanup(repository, supabase);
  }

  /**
   * The three flags (BR-04) plus the BR-14 verdict. The provider token is used for the age lookup only (BR-12, BR-13:
   * only for an email with no account) and goes no further; nothing here returns or logs it.
   */
  async computeFlags(input: {
    user: ProviderSessionUser | undefined;
    email: string;
    providerToken?: string;
    callbackStartedAtMs: number;
  }): Promise<SocialFlags> {
    const { user, email } = input;
    const rawProvider = user?.app_metadata?.provider;
    const provider: SocialProvider | null = rawProvider === 'google' || rawProvider === 'github' ? rawProvider : null;
    if (!user || !provider) return { emailVerified: false, provider: null, githubOldEnough: null, createdHere: false };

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
      !identities.some((i) => i?.provider === 'email') &&
      Number.isFinite(createdAt) &&
      createdAt >= input.callbackStartedAtMs - CALLBACK_CLOCK_SKEW_MS;

    let githubOldEnough: boolean | null = null;
    if (provider === 'github' && emailVerified && input.providerToken && (await this.hasNoAccount(email))) {
      const rawId = data?.provider_id ?? data?.sub ?? own?.id;
      const identityProviderId = typeof rawId === 'string' || typeof rawId === 'number' ? String(rawId) : '';
      try {
        githubOldEnough = await this.githubAge.isOldEnough({ providerToken: input.providerToken, identityProviderId });
      } catch {
        githubOldEnough = null;
      }
    }
    return { emailVerified, provider, githubOldEnough, createdHere };
  }

  /** Display name offered at the terms step: provider full name or name, else the email local part. */
  deriveName(user: Pick<ProviderSessionUser, 'user_metadata'> | undefined, email: string): string {
    const meta = user?.user_metadata;
    for (const candidate of [meta?.full_name, meta?.name]) {
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim().slice(0, MAX_NAME_LENGTH);
    }
    return email.split('@')[0].slice(0, MAX_NAME_LENGTH) || 'user';
  }

  /** Contract C-INTENT (used by ALY-247.4/.5): whether a social intent for this email is still live. */
  async hasLiveIntentForEmail(email: string): Promise<boolean> {
    return (await this.store.peek('social_intent', this.intentEmailId(email))) !== null;
  }

  /** The exchange verdict for an email with no local user (BR-01, BR-02, BR-06, BR-14, AC-21). Never throws except the 403/410/403 link errors. */
  async resolveUnknown(input: ResolveUnknownInput): Promise<SocialExchangeResult> {
    const result = await this.decideUnknown(input);
    // AC-11, D-62: a queued first attempt leaves the GoTrue user this callback created; remove it after the response
    // (same scheduler as the waitlist mail, so the body and timing are identical for every queued variant).
    if (result.outcome === 'queued' && input.flags?.createdHere && input.goTrueUserId && !input.linkHash) {
      const userId = input.goTrueUserId;
      this.schedule(async () => {
        await this.orphanCleanup.deleteIfOrphan({
          userId,
          email: input.email,
          hasNoAccount: () => this.hasNoAccount(input.email),
          hasLiveIntent: () => this.hasLiveIntentForEmail(input.email),
        });
      });
    }
    return result;
  }

  private async decideUnknown(input: ResolveUnknownInput): Promise<SocialExchangeResult> {
    const { flags } = input;
    // BR-14: a GoTrue user this callback did not create is never adopted.
    if (flags && !flags.createdHere) return this.resolveForeign(input, flags);
    if (!flags || !flags.provider) return this.refuse('ineligible');
    if (!flags.emailVerified) return this.refuse('unverified');
    const provider = flags.provider;

    const normalized = normalizeWaitlistEmail(input.email);
    if (!normalized) return this.refuse('ineligible');
    // An alias of an existing account (jane+x@, dots in gmail) must not become a second account.
    if (!(await this.hasNoAccount(input.email))) return this.refuse('ineligible');

    if (input.linkHash) {
      await this.verifyLink(input.linkHash, normalized.email);
      return this.admit(input, normalized.email, provider);
    }

    const entry = await this.repository.findEntryByIdentityKey(normalized.identityKey);
    if (entry?.status === 'rejected') return this.refuse('ineligible');
    if (entry?.status === 'approved' && entry.access_not_expired) return this.admit(input, normalized.email, provider);

    const domain = normalizeGateDomain(normalized.email.slice(normalized.email.lastIndexOf('@') + 1));
    const domainOk = !this.disposable.isDisposable(domain);
    const eligible = provider === 'github' ? flags.githubOldEnough === true || domainOk : domainOk;
    if (!eligible) return this.queueEntry(normalized, 'ineligible');
    if ((await this.capacity.room()) <= 0) return this.queueEntry(normalized, 'full');
    return this.admit(input, normalized.email, provider);
  }

  // ---- internals ----

  /**
   * Foreign or leftover GoTrue user (BR-14, AC-25). Order: an existing local account (case-insensitive and alias)
   * means nothing is deleted; otherwise the GoTrue user is deleted by its server-looked-up id; a live intent for the
   * email is then dropped and answered INTENT_EXPIRED (its session belonged to the deleted user); otherwise the
   * neutral queued body, after the bookkeeping the person is owed: a first attempt with a verified google/github
   * email and no entry yet gets the pending social entry and the one waitlist mail. Any existing entry (approved,
   * link-bound, pending, rejected) is left untouched. The inline cleanup of the user a callback created before a
   * queued first attempt is OrphanGotrueCleanup (ALY-247.5), scheduled by resolveUnknown.
   */
  private async resolveForeign(input: ResolveUnknownInput, flags: SocialFlags): Promise<SocialExchangeResult> {
    if (!(await this.hasNoAccount(input.email))) return this.refuse('ineligible');
    // The destructive steps need a verified google/github email on the session.
    if (!flags.provider || !flags.emailVerified) return this.refuse('ineligible');
    const intentLive = await this.hasLiveIntentForEmail(input.email);
    await this.deleteForeignGoTrueUser(input.email);
    if (intentLive) {
      await this.dropIntentForEmail(input.email);
      log('social.queued', 'info', { reason: 'intent_expired' });
      throw bridgeError(HttpStatus.BAD_REQUEST, INTENT_EXPIRED, INTENT_EXPIRED_MESSAGE);
    }
    const normalized = normalizeWaitlistEmail(input.email);
    if (normalized && flags.provider && flags.emailVerified) {
      const entry = await this.repository.findEntryByIdentityKey(normalized.identityKey);
      if (!entry) return this.queueEntry(normalized, 'ineligible');
    }
    return this.refuse('ineligible');
  }

  private async dropIntentForEmail(email: string): Promise<void> {
    const pointerId = this.intentEmailId(email);
    const pointer = await this.store.peek('social_intent', pointerId);
    const target = pointer?.payload && !Buffer.isBuffer(pointer.payload) ? (pointer.payload as { intent?: unknown }).intent : undefined;
    if (typeof target === 'string') await this.store.delete('social_intent', target);
    await this.store.delete('social_intent', pointerId);
  }

  private async hasNoAccount(email: string): Promise<boolean> {
    const normalized = normalizeWaitlistEmail(email);
    if (!normalized) return true;
    const user = await this.repository.findUserByIdentity(normalized.email, normalized.identityKey);
    return !user || user.status === 'deleted';
  }

  private refuse(reason: 'unverified' | 'ineligible'): SocialExchangeResult {
    log('social.queued', 'info', { reason });
    return queued();
  }

  /** Pending social entry (idempotent) plus the one "you're on the list" mail, sent after the response. */
  private async queueEntry(normalized: { email: string; identityKey: string }, reason: 'ineligible' | 'full'): Promise<SocialExchangeResult> {
    log('social.queued', 'info', { reason });
    await this.repository.insertPending({ email: normalized.email, identityKey: normalized.identityKey, source: 'social', priority: false });
    this.schedule(async () => {
      try {
        await sendWaitlistMailIfPending(
          { repository: this.repository, store: this.store, mail: this.mail },
          normalized.email,
          normalized.identityKey,
        );
      } catch {
        log('social.mail_failed', 'warn');
      }
    });
    return queued();
  }

  private async admit(input: ResolveUnknownInput, email: string, provider: SocialProvider): Promise<SocialExchangeResult> {
    const intent = randomBytes(16).toString('base64url');
    const id = AuthBridgeStore.sha256(intent);
    const record: SocialIntentRecord = {
      email,
      provider,
      name: input.name,
      challenge: input.challenge,
      session: { access_token: input.session.access_token, refresh_token: input.session.refresh_token },
      ...(input.linkHash ? { linkHash: input.linkHash } : {}),
    };
    await this.store.put({ kind: 'social_intent', id, payload: record, ttlMs: SOCIAL_INTENT_TTL_MS });
    await this.store.put({ kind: 'social_intent', id: this.intentEmailId(email), payload: { intent: id }, ttlMs: SOCIAL_INTENT_TTL_MS });
    log('social.admitted');
    const versions = this.terms.getCurrentVersions();
    return { outcome: 'terms_required', intent, email, name: input.name, termsVersion: versions.terms, privacyVersion: versions.privacy };
  }

  private intentEmailId(email: string): string {
    return `ie:${this.store.hmac('social-intent-email', emailKey(email))}`;
  }

  /** BR-06: the link behind the hash is still live and its entry email is the provider email. */
  private async verifyLink(linkHash: string, providerEmail: string): Promise<void> {
    const row = await this.store.peek('link_access', linkHash);
    if (!row || !row.userId) throw bridgeError(HttpStatus.GONE, 'LINK_EXPIRED', LINK_EXPIRED_MESSAGE);
    const entry = await this.repository.findById(row.userId);
    if (!entry || (entry.status !== 'approved' && entry.status !== 'redeeming')) {
      throw bridgeError(HttpStatus.FORBIDDEN, 'ACCESS_REVOKED', ACCESS_REVOKED_MESSAGE);
    }
    if (!entry.access_not_expired) throw bridgeError(HttpStatus.GONE, 'LINK_EXPIRED', LINK_EXPIRED_MESSAGE);
    const linked = normalizeWaitlistEmail(entry.email);
    if (!linked || linked.email !== providerEmail) {
      throw bridgeError(HttpStatus.FORBIDDEN, ACCESS_EMAIL_MISMATCH, ACCESS_EMAIL_MISMATCH_MESSAGE);
    }
  }

  /** The id comes from a server-side lookup by email, never from request input; failures never change the answer. */
  private async deleteForeignGoTrueUser(email: string): Promise<void> {
    try {
      const id = await this.supabase.findUserIdByEmail(email);
      if (!id) return;
      await this.supabase.deleteUser(id);
      log('orphan.gotrue_deleted', 'warn', { reason: 'foreign_user' });
    } catch {
      log('orphan.gotrue_delete_failed', 'warn');
    }
  }
}
