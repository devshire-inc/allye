import { BadRequestException, ForbiddenException, HttpStatus, Inject, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { PUSH_SUBSCRIPTION_CLEANER, dropPushSubscriptions, type PushSubscriptionCleaner } from '../../modules/live/push/push-subscription-cleaner.port.js';
import { PrismaService } from '../../database/prisma.service.js';
import { readPasskeySettings } from '../passkeys/passkey.config.js';
import { mustKeepAuthenticator } from '../permissions/second-step.js';
import { SupabaseMfaCodeRejectedError, SupabaseService } from '../supabase/supabase.service.js';
import { bridgeError } from './auth-bridge.types.js';
import {
  MFA_TICKET_INVALID,
  MFA_TICKET_INVALID_MESSAGE,
  MfaTicketService,
  type MfaTicketPurpose,
  type MfaTicketSession,
} from './mfa-ticket.service.js';

export const MFA_CODE_INVALID = 'MFA_CODE_INVALID';
export const MFA_UNAVAILABLE = 'MFA_UNAVAILABLE';
export const MFA_FACTOR_NOT_FOUND = 'MFA_FACTOR_NOT_FOUND';
export const EMAIL_NOT_CONFIRMED = 'EMAIL_NOT_CONFIRMED';
export const SUDO_SESSION_UNAVAILABLE = 'SUDO_SESSION_UNAVAILABLE';

/** Purposes per step (ALY-225 D-01): login_mfa -> verify; setup -> enroll, verify-enrollment, factors, unenroll; sudo -> verify, factors, unenroll (never enroll). */
const ENROLL_PURPOSES: readonly MfaTicketPurpose[] = ['setup'];
const VERIFY_PURPOSES: readonly MfaTicketPurpose[] = ['login_mfa', 'sudo'];
const FACTOR_PURPOSES: readonly MfaTicketPurpose[] = ['setup', 'sudo'];

interface FactorRow {
  id: string;
  factor_type?: string;
  status?: string;
  friendly_name?: string;
}

export interface SudoStartCaller {
  userId: string;
  isPat?: boolean;
  isMcpDelegation?: boolean;
  isSkillDistributionExecution?: boolean;
  /** When the caller's sign-in began. */
  sessionStart?: number;
}

/**
 * Server-side MFA steps behind an opaque `mfaTicket` (ALY-225 D-01, D-04): the browser never holds a Supabase
 * session (BR-04). Wrong codes are reserved before the Supabase call (AC-29), counted per ticket (5) and per user
 * (10 in 15 minutes or 20 in 24 hours, MFA_LOCKED, MfaLockService). Nothing here logs tickets, codes, tokens, factor secrets or emails.
 */
@Injectable()
export class MfaBridgeService {
  private readonly logger = new Logger(MfaBridgeService.name);

  constructor(
    private readonly tickets: MfaTicketService,
    private readonly supabase: SupabaseService,
    private readonly prisma: PrismaService,
    /** ALY-274 AC-14, D-13: best-effort deletion of the user's push subscriptions after a factor is removed. */
    @Optional() @Inject(PUSH_SUBSCRIPTION_CLEANER) private readonly pushCleaner?: PushSubscriptionCleaner,
  ) {}

  /** Enrolls a TOTP factor; reusable ticket (a login_mfa ticket is refused: MFA_TICKET_INVALID, AC-10). */
  async enroll(mfaTicket: string) {
    const state = await this.tickets.load(mfaTicket, { purposes: ENROLL_PURPOSES });
    this.assertMayEnroll(state.aal, await this.listFactors(state.userId, 'list_factors'));
    try {
      return await this.supabase.mfaEnrollWithSession(state.session);
    } catch {
      throw this.unavailable();
    }
  }

  /** Verifies the code of an unverified factor; success stores the aal2 session in the ticket, server side. */
  async verifyEnrollment(mfaTicket: string, factorId: string, code: string) {
    return this.verifyCode(mfaTicket, ENROLL_PURPOSES, factorId, 'unverified', code);
  }

  /** Verifies a code for the user's verified factor (login_mfa or sudo ticket). */
  async verify(mfaTicket: string, factorId: string | undefined, code: string) {
    return this.verifyCode(mfaTicket, VERIFY_PURPOSES, factorId, 'verified', code);
  }

  async factors(mfaTicket: string) {
    const state = await this.tickets.load(mfaTicket, { purposes: FACTOR_PURPOSES });
    const factors = await this.listFactors(state.userId, 'list_factors');
    return {
      factors: factors.map((f) => ({ id: f.id, type: f.factor_type, status: f.status, friendlyName: f.friendly_name })),
    };
  }

  /**
   * Removes a factor. A verified one needs a prior successful verify on the same ticket (aal2), else MFA_TICKET_INVALID (AC-28). On a
   * server with passkeys the last one stays while an organization requires two steps and the person has no passkey (ALY-404 BR-07).
   */
  async unenroll(mfaTicket: string, factorId: string) {
    const state = await this.tickets.load(mfaTicket, { purposes: FACTOR_PURPOSES });
    const factors = await this.listFactors(state.userId, 'list_factors');
    const factor = factors.find((f) => f.id === factorId);
    if (!factor) throw this.factorNotFound();
    if (factor.status === 'verified' && state.aal !== 'aal2') throw this.invalid();
    const isLast = factor.status === 'verified' && !factors.some((f) => f.id !== factorId && f.factor_type === 'totp' && f.status === 'verified');
    if (isLast && (await this.mustKeepAuthenticator(state.userId))) {
      throw new BadRequestException('MFA is required by your organization and cannot be disabled');
    }
    try {
      await this.supabase.deleteMfaFactor(state.userId, factorId);
    } catch (error) {
      this.logSupabaseError('unenroll', error);
      throw this.unavailable();
    }
    // after the factor is gone, outside the try (a cleanup problem is never MFA_UNAVAILABLE); best effort
    await dropPushSubscriptions(this.pushCleaner, state.userId);
    return { success: true };
  }

  /**
   * Issues a `sudo` ticket for the signed-in user (AC-28). Needs a confirmed email (403 otherwise).
   * FALLBACK mechanism (coordinator decision B): the Supabase session is derived server-side from the refresh token
   * stored at the user's last primary sign-in and rotated here; it never reaches the browser. The primary mechanism
   * (admin.generateLink magiclink + verifyOtp) is unconfirmed: spike ALY-225.7 stays manual in HML.
   * On a server with passkeys a session is made when none was kept or the kept one cannot be renewed: a sign-in with a passkey keeps
   * none (ALY-404 AC-21). It proves nothing by itself, the code is still checked.
   */
  async sudoStart(caller: SudoStartCaller) {
    if (caller?.isPat === true || caller?.isMcpDelegation === true || caller?.isSkillDistributionExecution === true) {
      throw new ForbiddenException({ code: 'INTERACTIVE_SESSION_REQUIRED', message: 'Step-up needs a signed-in web session.' });
    }
    let confirmed: boolean;
    try {
      confirmed = await this.supabase.isEmailConfirmed(caller.userId);
    } catch (error) {
      this.logSupabaseError('email_lookup', error);
      throw this.unavailable();
    }
    if (!confirmed) {
      throw new ForbiddenException({ code: EMAIL_NOT_CONFIRMED, message: 'Confirm your email address before verifying with your authenticator.' });
    }
    const session = (await this.renewKeptSession(caller.userId)) ?? (await this.makeSession(caller.userId));
    // The old token is rotated away: if the new one cannot be stored, drop the row rather than keep a revoked token.
    // Limitation: two concurrent sudo-starts of the SAME user both refresh the same token and the last write wins; the
    // loser's stored token may then be revoked, which surfaces as SUDO_SESSION_UNAVAILABLE and a fresh sign-in.
    try {
      await this.tickets.rememberSudoSession(caller.userId, session.refreshToken);
    } catch (error) {
      this.logSupabaseError('sudo_store', error);
      await this.tickets.forgetSudoSession(caller.userId).catch(() => undefined);
      throw this.sudoSessionUnavailable();
    }
    const mfaTicket = await this.tickets.issue({ userId: caller.userId, purpose: 'sudo', session, sessionStart: caller.sessionStart });
    return { mfaTicket };
  }

  /** Null when no session was kept since the last sign-in, or it cannot be renewed. */
  private async renewKeptSession(userId: string): Promise<MfaTicketSession | null> {
    const stored = await this.tickets.recallSudoSession(userId);
    return stored ? this.supabase.refreshSupabaseSession(stored, userId).catch(() => null) : null;
  }

  private async makeSession(userId: string): Promise<MfaTicketSession> {
    if (!readPasskeySettings()) throw this.sudoSessionUnavailable();
    try {
      const made = await this.supabase.createSessionFor(userId);
      return { accessToken: made.access_token, refreshToken: made.refresh_token };
    } catch {
      throw this.unavailable();
    }
  }

  private async verifyCode(
    mfaTicket: string,
    purposes: readonly MfaTicketPurpose[],
    requestedFactor: string | undefined,
    wantStatus: 'verified' | 'unverified',
    code: string,
  ) {
    const state = await this.tickets.load(mfaTicket, { purposes, checkLock: true });
    const all = await this.listFactors(state.userId, 'list_factors');
    if (wantStatus === 'unverified') this.assertMayEnroll(state.aal, all);
    const factors = all.filter((f) => f.factor_type === 'totp' && f.status === wantStatus);
    const factor = requestedFactor === undefined ? factors[0] : factors.find((f) => f.id === requestedFactor);
    if (!factor) throw this.factorNotFound();

    // Reserve the attempt first; it is spent whether Supabase rejects the code or fails (AC-29).
    const attempts = await this.tickets.reserveAttempt(mfaTicket, state.userId, state.sessionStart);
    let aal2;
    try {
      aal2 = await this.supabase.mfaVerifyWithSession(state.session, factor.id, code);
    } catch (error) {
      const rejected = error instanceof SupabaseMfaCodeRejectedError;
      await this.tickets.settleFailedAttempt(mfaTicket, state.userId, attempts, rejected, state.sessionStart);
      if (rejected) {
        throw bridgeError(HttpStatus.UNAUTHORIZED, MFA_CODE_INVALID, 'That code is not correct. Check your authenticator app and try again.');
      }
      this.logger.warn('auth_bridge_event type=mfa_supabase_error op=verify status=unknown');
      throw this.unavailable();
    }
    await this.tickets.markAal2(mfaTicket, state.userId, aal2);
    return { verified: true };
  }

  private async mustKeepAuthenticator(userId: string): Promise<boolean> {
    try {
      return await mustKeepAuthenticator(this.prisma, userId);
    } catch {
      this.logger.warn('auth_bridge_event type=store_error op=passkeys');
      throw this.unavailable();
    }
  }

  private async listFactors(userId: string, op: string): Promise<FactorRow[]> {
    try {
      const data = await this.supabase.listMfaFactors(userId);
      return ((data?.factors ?? []) as FactorRow[]).filter((f) => !!f?.id);
    } catch (error) {
      this.logSupabaseError(op, error);
      throw this.unavailable();
    }
  }

  /** Enrolling a factor on an aal1 ticket is allowed only while the user has no verified factor. */
  private assertMayEnroll(aal: string, factors: FactorRow[]): void {
    if (aal !== 'aal2' && factors.some((f) => f.status === 'verified')) throw this.invalid();
  }

  /** Stable log line with an op name and an HTTP status only: never a ticket, code, token, secret or email (BR-08). */
  private logSupabaseError(op: string, error: unknown): void {
    const status = (error as { status?: unknown } | null)?.status;
    this.logger.warn(`auth_bridge_event type=mfa_supabase_error op=${op} status=${typeof status === 'number' ? status : 'unknown'}`);
  }

  private invalid() {
    return bridgeError(HttpStatus.UNAUTHORIZED, MFA_TICKET_INVALID, MFA_TICKET_INVALID_MESSAGE);
  }

  private unavailable() {
    return bridgeError(HttpStatus.SERVICE_UNAVAILABLE, MFA_UNAVAILABLE, 'Verification is temporarily unavailable. Try again shortly.');
  }

  private factorNotFound() {
    return new NotFoundException({ statusCode: 404, code: MFA_FACTOR_NOT_FOUND, message: 'That authenticator was not found. Refresh and try again.' });
  }

  private sudoSessionUnavailable() {
    return bridgeError(HttpStatus.UNAUTHORIZED, SUDO_SESSION_UNAVAILABLE, 'Sign in again to verify with your authenticator.');
  }
}
