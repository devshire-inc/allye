// Social signup completion (ALY-247.4; AC-06, AC-07, AC-20, AC-21, BR-05, D-20, D-21).
import { HttpStatus, Inject, Injectable, InternalServerErrorException, Optional } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { LoggerService } from '../../common/logging/logger.service.js';
import { MailService } from '../../common/mail/mail.service.js';
import { PrismaService } from '../../database/prisma.service.js';
import { TermsService } from '../../modules/terms/terms.service.js';
import { AuthBridgeStore } from '../auth-bridge/auth-bridge.store.js';
import { LINK_EXPIRED_MESSAGE, bridgeError } from '../auth-bridge/auth-bridge.types.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { normalizeWaitlistEmail } from '../waitlist/email-normalize.js';
import { sendWaitlistMailIfPending } from '../waitlist/waitlist-post-response.processor.js';
import { WaitlistRepository, type WaitlistEntryRef } from '../waitlist/waitlist.repository.js';
import { ACCESS_REVOKED_MESSAGE } from './access-link.service.js';
import { accessAlreadyRedeemedError } from './create-account.tx.js';
import type { SocialCompleteDto } from './dto/social-complete.dto.js';
import { OrphanGotrueCleanup } from './orphan-gotrue.cleanup.js';
import { RedeemService } from './redeem.service.js';
import {
  INTENT_EXPIRED,
  INTENT_EXPIRED_MESSAGE,
  QUEUED_MESSAGE,
  SOCIAL_AFTER_RESPONSE,
  type SocialAfterResponse,
  type SocialFlags,
  type SocialIntentRecord,
} from './social-gate.service.js';
import { WaveCapacityService } from './wave-capacity.service.js';

/** Lifetime of the code minted for the exchange (same as the OAuth callback code). */
const CODE_TTL_MS = 60_000;
const MAX_NAME_LENGTH = 100;

export type SocialCompleteResult = { outcome: 'created'; code: string } | { outcome: 'queued'; message: string };

type TxOutcome =
  | { kind: 'queued'; insertPending: boolean }
  | { kind: 'created'; entryId?: string; pendingIdentityKey?: string };

const deferToNextTurn: SocialAfterResponse = (task) => {
  setImmediate(() => {
    void task().catch(() => undefined);
  });
};

function log(event: string, level: 'info' | 'warn' | 'error' = 'info'): void {
  try {
    const context = { service: 'SocialCompleteService', data: { event } };
    if (level === 'warn') LoggerService.logWarn(event, context);
    else if (level === 'error') LoggerService.logError(event, context);
    else LoggerService.logInfo(event, context);
  } catch {
    // logging never turns into an exception
  }
}

const intentExpired = () => bridgeError(HttpStatus.BAD_REQUEST, INTENT_EXPIRED, INTENT_EXPIRED_MESSAGE);

/**
 * Completes a social signup after the terms step (BR-05). Order is the contract:
 * 1 terms payload checked (422/409, the intent is NOT burned) -> 2 the single-use intent is consumed atomically (and its
 * email pointer deleted); gone or expired is 400 INTENT_EXPIRED -> 3 the intent session is validated server side and must
 * belong to the intent email (the GoTrue user is never adopted from request input) -> 4 ONE database transaction:
 * advisory lock, then the room snapshot, then the entry decision (approved entry: claim, no cap check, AC-21; rejected:
 * queued; full wave: queued, AC-20; otherwise room: create) and the shared createAccountTx (RedeemService, the one place
 * that creates tenant, team, user, subscription and terms rows) -> 5 after commit: entry redeemed, link consumed,
 * one-time oauth_code minted for POST /api/auth/oauth/exchange.
 *
 * AC-07: any failure inside the transaction rolls every local row back and reverts a claim; the intent is already
 * consumed, so the person restarts the sign-in (accepted: single use is the safer side). Never logs an email, token,
 * code or intent.
 */
@Injectable()
export class SocialCompleteService {
  private readonly schedule: SocialAfterResponse;

  constructor(
    private readonly prisma: PrismaService,
    private readonly waitlist: WaitlistRepository,
    private readonly capacity: WaveCapacityService,
    private readonly store: AuthBridgeStore,
    private readonly terms: TermsService,
    private readonly supabase: SupabaseService,
    private readonly mail: MailService,
    private readonly redeem: RedeemService,
    private readonly orphanCleanup: OrphanGotrueCleanup,
    @Optional() @Inject(SOCIAL_AFTER_RESPONSE) schedule?: SocialAfterResponse,
  ) {
    this.schedule = schedule ?? deferToNextTurn;
  }

  async complete(dto: SocialCompleteDto, ctx: { userAgent?: string | null }): Promise<SocialCompleteResult> {
    // 1. terms first: a terms error must not spend the intent
    this.terms.assertCurrentPayload({
      acceptedTerms: dto.acceptedTerms as boolean | undefined,
      termsVersion: dto.termsVersion as string | undefined,
      privacyVersion: dto.privacyVersion as string | undefined,
    });

    // 2. atomic single use
    const entry = await this.store.consume('social_intent', AuthBridgeStore.sha256(dto.intent));
    if (!entry || !entry.payload || Buffer.isBuffer(entry.payload)) throw intentExpired();
    const intent = entry.payload as SocialIntentRecord;
    await this.store.delete('social_intent', this.intentEmailId(intent.email));

    const normalized = normalizeWaitlistEmail(intent.email);
    if (!normalized) throw intentExpired();

    // 3. the GoTrue user of the intent session, validated server side
    const goTrueId = await this.sessionUserId(intent);

    const existing = await this.waitlist.findUserByIdentity(normalized.email, normalized.identityKey);
    if (existing && existing.status !== 'deleted') throw accessAlreadyRedeemedError();

    const linkedEntryId = intent.linkHash ? await this.linkedEntryId(intent.linkHash) : undefined;
    const name = (typeof dto.name === 'string' && dto.name.trim() ? dto.name.trim() : intent.name).slice(0, MAX_NAME_LENGTH) || 'user';

    // 4. ONE transaction
    let claim: { entryId: string; token: string } | null = null;
    let outcome: TxOutcome;
    try {
      outcome = await this.prisma.$transaction(
        async (tx) => {
          await this.waitlist.lockWave(tx);
          const snapshot = await this.capacity.snapshot(tx);
          const found = linkedEntryId ? await this.waitlist.findById(linkedEntryId) : await this.waitlist.findEntryByIdentityKey(normalized.identityKey);
          if (linkedEntryId) this.assertLinkedEntryUsable(found);
          const entryRef = found as WaitlistEntryRef | null;

          if (entryRef?.status === 'rejected') return { kind: 'queued', insertPending: false };

          let entryId: string | undefined;
          let claimToken: string | undefined;
          const holdsSlot = entryRef && entryRef.status === 'approved' && entryRef.access_not_expired;
          if (holdsSlot) {
            // AC-21: an approved, unexpired entry already holds its slot; no cap check
            const won = await this.waitlist.claimForRedeem(entryRef.id);
            if (!won) throw accessAlreadyRedeemedError();
            claim = { entryId: won.id, token: won.claim_token };
            entryId = won.id;
            claimToken = won.claim_token;
          } else if (snapshot.room <= 0) {
            // AC-20: full wave, nothing local is created
            return { kind: 'queued', insertPending: !entryRef };
          }

          await this.redeem.createAccountTx(
            {
              email: intent.email,
              name,
              userId: goTrueId,
              ...(entryId ? { entryId, claimToken } : {}),
              terms: this.terms.getCurrentVersions(),
              userAgent: ctx.userAgent ?? null,
            },
            tx,
          );
          return { kind: 'created', entryId, pendingIdentityKey: !entryId && entryRef?.status === 'pending' ? normalized.identityKey : undefined };
        },
        { timeout: 20_000, maxWait: 20_000 },
      );
    } catch (error) {
      if (claim) await this.revert(claim);
      if (error && typeof (error as { getStatus?: unknown }).getStatus === 'function') throw error;
      log('social_complete.failed', 'error');
      throw new InternalServerErrorException('social_complete.failed');
    }

    if (outcome.kind === 'queued') {
      if (outcome.insertPending) await this.queue(normalized);
      this.scheduleOrphanCleanup(goTrueId, intent.email);
      log('social_complete.queued');
      return { outcome: 'queued', message: QUEUED_MESSAGE };
    }

    // 5. after commit: bookkeeping never fails the response
    await this.finalize(outcome, intent.linkHash);
    const code = await this.mintCode(intent, goTrueId, name);
    log('social_complete.created');
    return { outcome: 'created', code };
  }

  // ---- internals ----

  private async sessionUserId(intent: SocialIntentRecord): Promise<string> {
    try {
      const who = await this.supabase.validateSupabaseTokenAndGetAal(intent.session.access_token);
      if (who.userId && who.email && who.email.trim().toLowerCase() === intent.email.trim().toLowerCase()) return who.userId;
    } catch {
      // falls through: the session is not usable
    }
    throw intentExpired();
  }

  private async linkedEntryId(linkHash: string): Promise<string> {
    const row = await this.store.peek('link_access', linkHash);
    if (!row || !row.userId) throw bridgeError(HttpStatus.GONE, 'LINK_EXPIRED', LINK_EXPIRED_MESSAGE);
    return row.userId;
  }

  private assertLinkedEntryUsable(entry: WaitlistEntryRef | null): void {
    if (!entry || (entry.status !== 'approved' && entry.status !== 'redeeming')) {
      throw bridgeError(HttpStatus.FORBIDDEN, 'ACCESS_REVOKED', ACCESS_REVOKED_MESSAGE);
    }
    if (!entry.access_not_expired && entry.status === 'approved') throw bridgeError(HttpStatus.GONE, 'LINK_EXPIRED', LINK_EXPIRED_MESSAGE);
  }

  private async revert(claim: { entryId: string; token: string }): Promise<void> {
    try {
      await this.waitlist.revertClaim(claim.entryId, claim.token);
    } catch {
      log('social_complete.compensation_failed', 'error');
    }
  }

  private async queue(normalized: { email: string; identityKey: string }): Promise<void> {
    await this.waitlist.insertPending({ email: normalized.email, identityKey: normalized.identityKey, source: 'social', priority: false });
    this.schedule(async () => {
      try {
        await sendWaitlistMailIfPending({ repository: this.waitlist, store: this.store, mail: this.mail }, normalized.email, normalized.identityKey);
      } catch {
        log('social_complete.mail_failed', 'warn');
      }
    });
  }

  private scheduleOrphanCleanup(goTrueId: string, email: string): void {
    this.schedule(async () => {
      await this.orphanCleanup.deleteIfOrphan({
        userId: goTrueId,
        email,
        hasNoAccount: async () => {
          const n = normalizeWaitlistEmail(email);
          if (!n) return true;
          const user = await this.waitlist.findUserByIdentity(n.email, n.identityKey);
          return !user || user.status === 'deleted';
        },
        hasLiveIntent: async () => (await this.store.peek('social_intent', this.intentEmailId(email))) !== null,
      });
    });
  }

  private async finalize(outcome: Extract<TxOutcome, { kind: 'created' }>, linkHash: string | undefined): Promise<void> {
    if (outcome.entryId) {
      try {
        await this.waitlist.markRedeemed(outcome.entryId);
      } catch {
        log('social_complete.finalize_failed', 'error');
      }
    }
    if (outcome.pendingIdentityKey) {
      try {
        await this.waitlist.deletePending(outcome.pendingIdentityKey);
      } catch {
        log('social_complete.finalize_failed', 'error');
      }
    }
    if (linkHash) {
      try {
        await this.store.delete('link_access', linkHash);
      } catch {
        log('social_complete.finalize_failed', 'error');
      }
    }
  }

  /** Same record the OAuth callback writes, so POST /api/auth/oauth/exchange turns it into the normal session. */
  private async mintCode(intent: SocialIntentRecord, goTrueId: string, name: string): Promise<string> {
    const oneTime = randomBytes(32).toString('base64url');
    const flags: SocialFlags = { emailVerified: true, provider: intent.provider, githubOldEnough: null, createdHere: true };
    await this.store.put({
      kind: 'oauth_code',
      id: AuthBridgeStore.sha256(oneTime),
      userId: goTrueId,
      payload: { challenge: intent.challenge, email: intent.email, session: intent.session, flags, name },
      ttlMs: CODE_TTL_MS,
    });
    return oneTime;
  }

  private intentEmailId(email: string): string {
    return `ie:${this.store.hmac('social-intent-email', email.trim().toLowerCase())}`;
  }
}
