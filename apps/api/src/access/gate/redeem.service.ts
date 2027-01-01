import { randomBytes } from 'node:crypto';
import { HttpException, HttpStatus, Inject, Injectable, InternalServerErrorException, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { DEPLOYMENT_MODE, type DeploymentMode } from '../../config/deployment.js';
import { LoggerService } from '../../common/logging/logger.service.js';
import { PrismaService } from '../../database/prisma.service.js';
import { TermsService } from '../../modules/terms/terms.service.js';
import { UsersRepository } from '../../modules/users/infrastructure/users.repository.js';
import { LINK_USED_MESSAGE, LINK_EXPIRED_MESSAGE, bridgeError } from '../auth-bridge/auth-bridge.types.js';
import { isPasswordsEnded } from '../auth-bridge/auth-bridge.config.js';
import { LinkService } from '../auth-bridge/link.service.js';
import { SupabaseService } from '../supabase/supabase.service.js';
import { WaitlistRepository, type WaitlistEntryRef } from '../waitlist/waitlist.repository.js';
import { AccessLinkService, ACCESS_REVOKED_MESSAGE } from './access-link.service.js';
import { AccessMailDispatcher } from './access-mail.dispatcher.js';
import {
  accessAlreadyRedeemedError,
  createAccountInTx,
  type CreateAccountInput,
  type CreateAccountResult,
  findNewOrganizationPlan,
  REDEEM_ALREADY_MESSAGE,
} from './create-account.tx.js';
import type { RedeemDto } from './dto/redeem.dto.js';
import { meetsPendingSignupConditions } from '../identity/pending-signup.js';

export { REDEEM_ALREADY_MESSAGE } from './create-account.tx.js';
export type { CreateAccountInput, CreateAccountResult } from './create-account.tx.js';

function log(level: 'info' | 'warn' | 'error', event: string, data: Record<string, unknown> = {}): void {
  try {
    const context = { service: 'RedeemService', data: { event, ...data } };
    if (level === 'info') LoggerService.logInfo(event, context);
    else if (level === 'warn') LoggerService.logWarn(event, context);
    else LoggerService.logError(event, context);
  } catch {
    // logging never turns into an exception
  }
}

/**
 * Redeem of an access link (ALY-243 BR-06, BR-16, D-53, D-104). The order is the contract:
 * 0 terms + link + entry checks -> (a) claim -> (b) GoTrue lookup/cleanup -> (c) fresh confirmed GoTrue user ->
 * (d) ONE database transaction (createAccountTx) -> (e) on any failure after (c): delete only the id returned by
 * this request's own createUser and revert the claim -> (f) after commit: mark the entry redeemed, consume the link,
 * send the welcome mail; none of these can fail the 201. No session is returned (BR-08). Never logs an email, a
 * password or a token.
 */
@Injectable()
export class RedeemService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly waitlist: WaitlistRepository,
    private readonly accessLinks: AccessLinkService,
    private readonly links: LinkService,
    private readonly terms: TermsService,
    private readonly supabase: SupabaseService,
    private readonly users: UsersRepository,
    private readonly mail: AccessMailDispatcher,
    @Optional() @Inject(DEPLOYMENT_MODE) private readonly deployment: DeploymentMode = 'cloud',
  ) {}

  /**
   * The ONLY code that creates tenant, team, user and subscription for the gated flows (D-104); ALY-247 reuses it.
   * Runs on the given transaction client (see createAccountInTx for the contract).
   */
  createAccountTx(input: CreateAccountInput, tx: Prisma.TransactionClient): Promise<CreateAccountResult> {
    return createAccountInTx({ users: this.users, waitlist: this.waitlist, terms: this.terms, deployment: this.deployment }, tx, input);
  }

  async redeem(dto: RedeemDto, ctx: { userAgent?: string | null }): Promise<{ created: true; email: string }> {
    // 0. terms first (422/409 with the current versions), then the link and the entry; nothing is claimed yet
    this.terms.assertCurrentPayload({
      acceptedTerms: dto.acceptedTerms as boolean | undefined,
      termsVersion: dto.termsVersion as string | undefined,
      privacyVersion: dto.privacyVersion as string | undefined,
    });
    const entryId = await this.accessLinks.peekEntryId(dto.linkToken);
    await this.accessLinks.registerAttempt(dto.linkToken);
    await this.assertRedeemable(await this.waitlist.findById(entryId), dto.linkToken);
    // a missing plan stops here, before any side effect (claim, GoTrue)
    await findNewOrganizationPlan(this.prisma, this.deployment);

    // (a) claim: the loser answers before touching GoTrue
    const claim = await this.waitlist.claimForRedeem(entryId);
    if (!claim) throw await this.claimLossError(entryId, dto.linkToken);

    let ownGoTrueId: string | null = null;
    let committed = false;
    try {
      // (b) GoTrue lookup by email: never adopt a pre-existing GoTrue user
      const existingId = await this.supabase.findUserIdByEmail(claim.email);
      const local = await this.users.findLiveByEmail(claim.email);
      let adoptId: string | undefined;
      if (local) {
        // D-103: adopt only a pending signup whose GoTrue user EXISTS and is unconfirmed (legacy signup). The
        // local conditions come first and all of it before any effect on the account (ALY-301 AC-09, D-06)
        const adoptable =
          (await meetsPendingSignupConditions(this.prisma, local.id)) && !!existingId && !(await this.supabase.isEmailConfirmed(existingId));
        if (!adoptable) throw accessAlreadyRedeemedError();
        adoptId = local.id;
        // Open signup/recovery links of the legacy id must not survive the adoption (a sealed signup password
        // would otherwise be applied to the new account); a failure aborts and compensates. Invite links stay (ALY-332 D-03).
        await this.links.revokeOthers(local.id);
      }
      if (existingId && existingId !== adoptId && (await this.users.findLiveById(existingId))) {
        // The GoTrue user belongs to a local account (other email on file): never delete it
        throw accessAlreadyRedeemedError();
      }
      if (existingId) await this.supabase.deleteUser(existingId);

      // (c) fresh confirmed GoTrue user
      const password = isPasswordsEnded() ? randomBytes(32).toString('base64url') : dto.password!; // checked by the DTO
      const created = await this.supabase.createConfirmedUser({ email: claim.email, password, name: dto.name, id: adoptId });
      ownGoTrueId = created.id;

      // (d) ONE database transaction
      await this.prisma.$transaction(
        (tx) =>
          this.createAccountTx(
            {
              email: claim.email,
              name: dto.name,
              userId: created.id,
              entryId,
              claimToken: claim.claim_token,
              terms: this.terms.getCurrentVersions(),
              userAgent: ctx.userAgent ?? null,
            },
            tx,
          ),
        { timeout: 20_000, maxWait: 20_000 },
      );
      committed = true;
    } catch (error) {
      await this.compensate(entryId, claim.claim_token, ownGoTrueId);
      if (error instanceof HttpException) throw error;
      log('error', 'redeem.failed', { errorName: error instanceof Error ? error.name : typeof error });
      throw new InternalServerErrorException('redeem.failed');
    }

    // (f) after commit: nothing below can fail the 201
    if (committed) await this.finalize(entryId, dto.linkToken, claim.email);
    log('info', 'redeem.created');
    return { created: true, email: claim.email };
  }

  /** (e) Deletes ONLY this request's own GoTrue user and reverts the claim; each step is isolated and never throws. */
  private async compensate(entryId: string, claimToken: string, ownGoTrueId: string | null): Promise<void> {
    if (ownGoTrueId) {
      try {
        await this.supabase.deleteUser(ownGoTrueId);
      } catch {
        log('error', 'redeem.compensation_failed', { step: 'gotrue_delete' });
      }
    }
    try {
      await this.waitlist.revertClaim(entryId, claimToken);
    } catch {
      log('error', 'redeem.compensation_failed', { step: 'claim_revert' });
    }
    log('warn', 'redeem.compensated', { gotrueDeleted: ownGoTrueId !== null });
  }

  private async finalize(entryId: string, linkToken: string, email: string): Promise<void> {
    try {
      await this.waitlist.markRedeemed(entryId);
    } catch {
      log('error', 'redeem.finalize_failed', { step: 'mark_redeemed' });
    }
    try {
      await this.links.consume('access', linkToken);
    } catch {
      log('error', 'redeem.finalize_failed', { step: 'consume' });
    }
    try {
      await this.mail.sendWelcome(email);
    } catch {
      log('error', 'redeem.finalize_failed', { step: 'welcome' });
    }
  }

  /**
   * Entry state before the claim. An entry that already holds a committed account (user_id set) means an earlier
   * redeem committed but could not finalize (AC-23): finalize it best-effort and answer ACCESS_ALREADY_REDEEMED.
   */
  private async assertRedeemable(entry: WaitlistEntryRef | null, linkToken: string): Promise<void> {
    if (!entry) throw bridgeError(HttpStatus.FORBIDDEN, 'ACCESS_REVOKED', ACCESS_REVOKED_MESSAGE);
    if ((entry.status === 'redeeming' || entry.status === 'redeemed') && entry.user_id) {
      if (entry.status === 'redeeming') await this.finalizeSilently(entry.id, linkToken);
      throw accessAlreadyRedeemedError();
    }
    if (entry.status === 'redeemed') throw accessAlreadyRedeemedError();
    if (entry.status === 'approved') {
      if (!entry.access_not_expired) throw bridgeError(HttpStatus.GONE, 'LINK_EXPIRED', LINK_EXPIRED_MESSAGE);
      return;
    }
    if (entry.status === 'redeeming') return; // the claim decides (a stale claim may be taken over)
    throw bridgeError(HttpStatus.FORBIDDEN, 'ACCESS_REVOKED', ACCESS_REVOKED_MESSAGE);
  }

  private async finalizeSilently(entryId: string, linkToken: string): Promise<void> {
    try {
      await this.waitlist.markRedeemed(entryId);
    } catch {
      log('error', 'redeem.finalize_failed', { step: 'mark_redeemed' });
    }
    try {
      await this.links.consume('access', linkToken);
    } catch {
      // already consumed or store down: the answer does not change
    }
  }

  /** Why the claim was lost: a committed account, a revocation/expiry in between, or a concurrent redeem (LINK_USED). */
  private async claimLossError(entryId: string, linkToken: string): Promise<HttpException> {
    try {
      await this.assertRedeemable(await this.waitlist.findById(entryId), linkToken);
    } catch (error) {
      if (error instanceof HttpException) return error;
      throw error;
    }
    return bridgeError(HttpStatus.CONFLICT, 'LINK_USED', LINK_USED_MESSAGE);
  }
}
