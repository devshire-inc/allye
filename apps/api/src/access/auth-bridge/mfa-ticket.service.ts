import { HttpStatus, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { AuthBridgeStore } from './auth-bridge.store.js';
import { bridgeError } from './auth-bridge.types.js';
import { MfaLockService } from './mfa-lock.service.js';

/** A ticket lives 5 minutes from issue, absolute: use never extends it (ALY-225 D-04). */
export const MFA_TICKET_TTL_MS = 5 * 60_000;
/** Server-side Supabase refresh token kept at login for sudo-start (spec FALLBACK, coordinator decision B). */
export const SUDO_SESSION_TTL_MS = 7 * 24 * 60 * 60_000;

/** Wrong codes one ticket tolerates before it is destroyed. */
export const MFA_TICKET_MAX_ATTEMPTS = 5;

export const MFA_TICKET_INVALID = 'MFA_TICKET_INVALID';
export const MFA_TICKET_INVALID_MESSAGE = 'This verification expired or is no longer valid. Sign in again.';

export type MfaTicketPurpose = 'login_mfa' | 'setup' | 'sudo';
export type MfaTicketAal = 'aal1' | 'aal2';

/** Supabase session kept server-side only; it never reaches the browser while the legacy flag is off (BR-04). */
export interface MfaTicketSession {
  accessToken: string;
  refreshToken: string;
}

export interface MfaTicketState {
  userId: string;
  purpose: MfaTicketPurpose;
  session: MfaTicketSession;
  aal: MfaTicketAal;
  attempts: number;
  /** When a mailed code was the first factor of this sign-in (seconds). Only our server writes it; a provider session proves no code. */
  codeAt?: number;
  /** Start of the signed-in session that asked for the ticket (seconds); wrong codes then count for that session only. */
  sessionStart?: number;
}

export interface MfaTicketAccess {
  /** The ticket must have one of these purposes. */
  purposes: readonly MfaTicketPurpose[];
  /** The ticket must belong to this user. */
  userId?: string;
  /** Refuse with 429 MFA_LOCKED while the user is locked (verify, verify-enrollment, complete). */
  checkLock?: boolean;
  /** Refuse unless the stored session is aal2. Default false for load/withSession, true for consume. */
  requireAal2?: boolean;
}

interface TicketPayload {
  purpose: MfaTicketPurpose;
  session: MfaTicketSession;
  aal: MfaTicketAal;
  codeAt?: number;
  sessionStart?: number;
}

/** What a ticket keeps about how the sign-in or session of its person began. */
function beginning({ codeAt, sessionStart }: Pick<TicketPayload, 'codeAt' | 'sessionStart'>) {
  return { ...(codeAt !== undefined && { codeAt }), ...(sessionStart !== undefined && { sessionStart }) };
}

const ID_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

/**
 * MFA tickets (ALY-225 D-04): an opaque random id whose server-side state (user, purpose, Supabase session, aal)
 * is sealed in the AuthBridgeStore (kind `mfa_ticket`, stored under the sha256 of the id). Binding is user +
 * purpose + absolute TTL + attempts + single use; no user-agent binding. load/withSession are reusable until the
 * TTL; consume is the atomic single use. Every invalid use answers 401 MFA_TICKET_INVALID and consumes nothing;
 * store failures are 503 and never accept the secret (AC-21).
 */
@Injectable()
export class MfaTicketService {
  constructor(
    private readonly store: AuthBridgeStore,
    private readonly mfaLock: MfaLockService,
  ) {}

  /** Creates a ticket for `userId` and returns its id (the only time the id is known to the server). */
  async issue(input: { userId: string; purpose: MfaTicketPurpose; session: MfaTicketSession; aal?: MfaTicketAal; codeAt?: number; sessionStart?: number }): Promise<string> {
    const ticket = randomBytes(32).toString('base64url');
    const payload: TicketPayload = { purpose: input.purpose, session: input.session, aal: input.aal ?? 'aal1', ...beginning(input) };
    await this.store.put({
      kind: 'mfa_ticket',
      id: AuthBridgeStore.sha256(ticket),
      userId: input.userId,
      payload,
      ttlMs: MFA_TICKET_TTL_MS,
    });
    // Login and setup tickets carry the user's primary session: keep its refresh token for sudo-start (best effort).
    if (input.purpose !== 'sudo') {
      await this.rememberSudoSession(input.userId, input.session.refreshToken).catch(() => undefined);
    }
    return ticket;
  }

  /**
   * sudo-start FALLBACK (spec ALY-225 technical notes; the magiclink + verifyOtp primary is unconfirmed, spike
   * ALY-225.7 is manual): the Supabase refresh token of the user's last primary sign-in, sealed in the store under
   * an HMAC of the user id. It never leaves the server. Purged with the user's other bridge rows (deleteByUser).
   */
  async rememberSudoSession(userId: string, refreshToken: string): Promise<void> {
    await this.store.put({
      kind: 'mfa_ticket',
      id: this.sudoSessionId(userId),
      userId,
      payload: { refreshToken },
      ttlMs: SUDO_SESSION_TTL_MS,
    });
  }

  /** The stored refresh token for `userId`, or null when none (the user must sign in again). */
  async recallSudoSession(userId: string): Promise<string | null> {
    const entry = await this.store.peek('mfa_ticket', this.sudoSessionId(userId));
    const payload = entry?.payload;
    if (!entry || entry.userId !== userId || !payload || Buffer.isBuffer(payload)) return null;
    const token = (payload as { refreshToken?: unknown }).refreshToken;
    return typeof token === 'string' && token !== '' ? token : null;
  }

  /** Drops the stored sudo-session token (never leave a revoked or unknown-state token behind). */
  async forgetSudoSession(userId: string): Promise<void> {
    await this.store.delete('mfa_ticket', this.sudoSessionId(userId));
  }

  private sudoSessionId(userId: string): string {
    return `sudo-session:${this.store.hmac('sudo-session', userId)}`;
  }

  /** Validates and reads a ticket without consuming it. */
  async load(ticket: string, access: MfaTicketAccess): Promise<MfaTicketState> {
    const id = this.idOf(ticket);
    const entry = await this.store.peek('mfa_ticket', id);
    return this.validate(entry, access);
  }

  /** Runs `fn` with the stored Supabase session of a valid ticket (reusable step: enroll, verify, factors). */
  async withSession<T>(
    ticket: string,
    access: MfaTicketAccess,
    fn: (session: MfaTicketSession, state: MfaTicketState) => Promise<T>,
  ): Promise<T> {
    const state = await this.load(ticket, access);
    return fn(state.session, state);
  }

  /**
   * A wrong code: counts it on the ticket (destroyed at MFA_TICKET_MAX_ATTEMPTS) and on the user (MfaLockService).
   * Returns the ticket's attempt count.
   */
  async recordWrongCode(ticket: string, userId: string, sessionStart?: number): Promise<number> {
    const id = this.idOf(ticket);
    const attempts = await this.store.incrementAttempts('mfa_ticket', id);
    await this.mfaLock.recordFailure(userId, sessionStart);
    await this.mfaLock.recordRejection(userId, sessionStart);
    if (attempts === null) throw this.invalid();
    if (attempts >= MFA_TICKET_MAX_ATTEMPTS) await this.store.delete('mfa_ticket', id);
    return attempts;
  }

  /**
   * Reserves one verification attempt BEFORE the Supabase call (ALY-225 slice .6 review): the ticket counter and the
   * user's failure counter are incremented first, each in its own committed statement, so a parallel burst cannot
   * exceed the cap and a failing Supabase call still spends the attempt (AC-29). The attempt past the cap is refused
   * (MFA_TICKET_INVALID) without a Supabase call. Success needs no refund: markAal2 resets the user counter and an
   * aal2 ticket no longer has an attempt cap. Returns the reserved attempt number (1-based).
   */
  async reserveAttempt(ticket: string, userId: string, sessionStart?: number): Promise<number> {
    const id = this.idOf(ticket);
    const attempts = await this.store.incrementAttempts('mfa_ticket', id);
    if (attempts === null || attempts > MFA_TICKET_MAX_ATTEMPTS) throw this.invalid();
    await this.mfaLock.recordFailure(userId, sessionStart);
    return attempts;
  }

  /**
   * The reserved attempt did not verify: the ticket dies with its last allowed attempt. Only a code the provider
   * `rejected` counts as a wrong code of the user; a failing provider does not (ALY-337 AC-19).
   */
  async settleFailedAttempt(ticket: string, userId: string, attempts: number, rejected: boolean, sessionStart?: number): Promise<void> {
    if (rejected) await this.mfaLock.recordRejection(userId, sessionStart);
    if (attempts >= MFA_TICKET_MAX_ATTEMPTS) await this.store.delete('mfa_ticket', this.idOf(ticket));
  }

  /** The code was right: stores the aal2 session in the ticket (TTL unchanged) and resets the user's failure counter. */
  async markAal2(ticket: string, userId: string, session: MfaTicketSession): Promise<void> {
    // Attempts are ignored here: this attempt's own reservation may be the ticket's last one.
    const state = await this.validate(await this.store.peek('mfa_ticket', this.idOf(ticket)), {
      purposes: ['login_mfa', 'setup', 'sudo'],
      userId,
    }, true);
    const payload: TicketPayload = { purpose: state.purpose, session, aal: 'aal2', ...beginning(state) };
    // Keep the stored refresh token current; awaited, so a store failure is 503 and the ticket stays aal1.
    await this.rememberSudoSession(userId, session.refreshToken);
    const changed = await this.store.update('mfa_ticket', this.idOf(ticket), { payload });
    if (!changed) throw this.invalid();
    await this.mfaLock.reset(userId, state.sessionStart);
  }

  /**
   * Atomic single use (complete, sudo-verify): validated first so an invalid use consumes nothing, then deleted in
   * one statement so exactly one caller wins. Needs a stored aal2 session unless `requireAal2` is false.
   */
  async consume(ticket: string, access: MfaTicketAccess): Promise<MfaTicketState> {
    const id = this.idOf(ticket);
    const full: MfaTicketAccess = { ...access, requireAal2: true };
    await this.validate(await this.store.peek('mfa_ticket', id), full);
    const entry = await this.store.consume('mfa_ticket', id);
    return this.validate(entry, { ...full, checkLock: false });
  }

  private async validate(
    entry: Awaited<ReturnType<AuthBridgeStore['peek']>>,
    access: MfaTicketAccess,
    ignoreAttempts = false,
  ): Promise<MfaTicketState> {
    if (!entry || !entry.userId || !entry.payload || Buffer.isBuffer(entry.payload)) throw this.invalid();
    const payload = entry.payload as Partial<TicketPayload>;
    if (!payload.purpose || !access.purposes.includes(payload.purpose) || !payload.session || !payload.aal) throw this.invalid();
    if (access.userId !== undefined && access.userId !== entry.userId) throw this.invalid();
    if (!ignoreAttempts && payload.aal !== 'aal2' && entry.attempts >= MFA_TICKET_MAX_ATTEMPTS) throw this.invalid();
    if (access.checkLock) await this.mfaLock.assertNotLocked(entry.userId, payload.sessionStart);
    if (access.requireAal2 && payload.aal !== 'aal2') throw this.invalid();
    return {
      userId: entry.userId,
      purpose: payload.purpose,
      session: payload.session,
      aal: payload.aal,
      attempts: entry.attempts,
      ...beginning(payload),
    };
  }

  private invalid() {
    return bridgeError(HttpStatus.UNAUTHORIZED, MFA_TICKET_INVALID, MFA_TICKET_INVALID_MESSAGE);
  }

  private idOf(ticket: unknown): string {
    if (typeof ticket !== 'string' || !ID_PATTERN.test(ticket)) throw this.invalid();
    return AuthBridgeStore.sha256(ticket);
  }
}
