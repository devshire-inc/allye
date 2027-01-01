import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LoggerService } from '../../common/logging/logger.service.js';
import { MailService } from '../../common/mail/mail.service.js';
import { renderMfaLockedMail } from '../../common/mail/templates/mfa-locked.template.js';
import { PrismaService } from '../../database/prisma.service.js';
import { isOwnMailEnabled, isPasswordsEnded } from './auth-bridge.config.js';
import { AuthBridgeStore } from './auth-bridge.store.js';
import { bridgeError, mfaLockedMessage, timeLeftText } from './auth-bridge.types.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export const MFA_FAILURE_LIMIT = 10;
export const MFA_FAILURE_WINDOW_MS = 15 * MINUTE_MS;
/** Wrong codes within 24 hours that start a lock on their own; every further MFA_FAILURE_LIMIT starts one too. */
export const MFA_DAY_LIMIT = 20;
/** Length of the first, the second and every later lock within 24 hours of the first one. */
export const MFA_LOCK_LENGTHS_MS = [15 * MINUTE_MS, 60 * MINUTE_MS, 240 * MINUTE_MS] as const;

/**
 * Per-user MFA failure lock (ALY-225 BR-14, ALY-337 BR-01, BR-02), 429 MFA_LOCKED. Rows of kind mfa_lock, keyed by an
 * HMAC of the user id: `fail` attempts reserved before the provider is asked, `day` rejected codes, `lock` the running
 * lock (never renewed), `history` earlier locks, `counted` a lock already in the history, `reset` a lock ended by a
 * password reset. Codes entered to confirm an action in a signed-in session count and lock for that session alone (person
 * and start of the session), never for the sign-in or another session. A correct code removes only `fail` and `lock`. A store failure is a 503 and the caller must not
 * accept the code.
 */
@Injectable()
export class MfaLockService {
  private readonly logger = new Logger(MfaLockService.name);

  constructor(
    private readonly store: AuthBridgeStore,
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly config: ConfigService,
  ) {}

  async assertNotLocked(userId: string, sessionStart?: number): Promise<void> {
    const lock = await this.store.peek('mfa_lock', this.id('lock', userId, sessionStart));
    if (lock) throw bridgeError(HttpStatus.TOO_MANY_REQUESTS, 'MFA_LOCKED', mfaLockedMessage(lock.expiresAt));
  }

  /**
   * Reserves one attempt, before the provider is asked. The attempts past the limit are refused with 429, so codes sent at
   * the same time cannot pass the check of the lock together. A lock that could not be written is made good by the next one.
   */
  async recordFailure(userId: string, sessionStart?: number): Promise<void> {
    const { count } = await this.store.hit('mfa_lock', this.id('fail', userId, sessionStart), MFA_FAILURE_WINDOW_MS, MFA_FAILURE_LIMIT);
    if (count < MFA_FAILURE_LIMIT) return;
    await this.startLock(userId, sessionStart);
    if (count === MFA_FAILURE_LIMIT) return;
    await this.assertNotLocked(userId, sessionStart);
    // A correct code ended the lock in between and removed the count: this attempt needs its place in the new one
    await this.recordFailure(userId, sessionStart);
  }

  /** The provider rejected the code: only now it counts for the day, and a running lock enters the history once. */
  async recordRejection(userId: string, sessionStart?: number): Promise<void> {
    const dayId = this.id('day', userId, sessionStart);
    // The lock is written before the count: if that fails, the next wrong code is again the one that reaches the limit
    const before = (await this.store.peek('mfa_lock', dayId))?.attempts ?? 0;
    if (reachesDayLimit(before + 1)) await this.startLock(userId, sessionStart);
    const { count } = await this.store.hit('mfa_lock', dayId, DAY_MS, MFA_DAY_LIMIT);
    // Several wrong codes at once may all have read the same count above
    if (reachesDayLimit(count)) await this.startLock(userId, sessionStart);

    const lock = await this.store.peek('mfa_lock', this.id('lock', userId, sessionStart));
    if (!lock) return;
    const countedId = `${this.id('counted', userId, sessionStart)}:${lock.expiresAt.getTime()}`;
    if ((await this.store.hit('mfa_lock', countedId, DAY_MS, 1)).count > 1) return;
    try {
      await this.store.hit('mfa_lock', this.id('history', userId, sessionStart), DAY_MS, MFA_LOCK_LENGTHS_MS.length);
    } catch (error) {
      // Best effort: without the mark, the next rejected code enters this lock in the history
      await this.store.delete('mfa_lock', countedId).catch(() => undefined);
      throw error;
    }
    void this.tellOwner(userId, new Date(), timeLeftText(lock.expiresAt));
  }

  /** A correct code. The counts of the day and the history stay. */
  async reset(userId: string, sessionStart?: number): Promise<void> {
    await this.store.delete('mfa_lock', this.id('fail', userId, sessionStart));
    await this.store.delete('mfa_lock', this.id('lock', userId, sessionStart));
  }

  /** A completed password reset through the mailed link ends a running lock, once in 24 hours (AC-20). */
  async endLockAfterReset(userId: string): Promise<void> {
    if (!(await this.store.peek('mfa_lock', this.id('lock', userId)))) return;
    const { allowed } = await this.store.hit('mfa_lock', this.id('reset', userId), DAY_MS, 1);
    if (allowed) await this.reset(userId);
  }

  /** Does nothing while a lock runs. */
  private async startLock(userId: string, sessionStart?: number): Promise<void> {
    const earlier = (await this.store.peek('mfa_lock', this.id('history', userId, sessionStart)))?.attempts ?? 0;
    const length = MFA_LOCK_LENGTHS_MS[Math.min(earlier, MFA_LOCK_LENGTHS_MS.length - 1)];
    const { count } = await this.store.hit('mfa_lock', this.id('lock', userId, sessionStart), length, 1);
    if (count === 1) this.logger.warn('auth_bridge_event type=mfa_locked code=MFA_LOCKED');
  }

  /**
   * Never awaited: a slow or failing mail changes neither the answer nor its time, and is only logged, without the
   * recipient. No mail cap on purpose (D-04): it would let an attacker hide a later lock.
   */
  private async tellOwner(userId: string, at: Date, duration: string): Promise<void> {
    const failed = (code: string) => LoggerService.logError('auth_mail_failed', { data: { event: 'auth_mail_failed', type: 'mfa_locked', code } });
    try {
      if (!isOwnMailEnabled(this.config)) return;
      const user = await this.prisma.user.findUnique({ where: { id: userId } });
      if (!user || user.status === 'deleted') return;
      const result = await this.mail.send({ to: user.email, type: 'mfa_locked', ...renderMfaLockedMail(at, duration, isPasswordsEnded()) });
      if (!result.ok) failed(result.code);
    } catch {
      failed('error');
    }
  }

  private id(row: 'fail' | 'day' | 'lock' | 'history' | 'counted' | 'reset', userId: string, sessionStart?: number): string {
    return `${row}:${this.store.hmac('mfa-lock', sessionStart === undefined ? userId : `${userId}:${sessionStart}`)}`;
  }
}

function reachesDayLimit(count: number): boolean {
  return count >= MFA_DAY_LIMIT && count % MFA_FAILURE_LIMIT === 0;
}
