// Invite codes: listing and redeem (ALY-247.6; AC-12..AC-16, AC-22, AC-23, BR-08..BR-11, BR-15, NFR-02, D-63, D-106).
import { ForbiddenException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { LoggerService } from '../../common/logging/logger.service.js';
import { MailService } from '../../common/mail/mail.service.js';
import { AuthBridgeStore } from '../auth-bridge/auth-bridge.store.js';
import { bridgeError } from '../auth-bridge/auth-bridge.types.js';
import { normalizeWaitlistEmail } from '../waitlist/email-normalize.js';
import { sendWaitlistMailIfPending } from '../waitlist/waitlist-post-response.processor.js';
import { WAITLIST_NEUTRAL_MESSAGE } from '../waitlist/waitlist.service.js';
import { WaitlistRepository } from '../waitlist/waitlist.repository.js';
import { ACCESS_MAIL_PORT, AccessMailPort } from './access-mail.port.js';
import { DisposableDomains, normalizeGateDomain } from './disposable-domains.js';
import { InviteCodesRepository } from './invite-codes.repository.js';
import { WaveCapacityService } from './wave-capacity.service.js';

export const INVITE_CODE_INVALID = 'INVITE_CODE_INVALID';
export const INVITE_CODE_INVALID_MESSAGE = 'This invite code is not valid.';
export const INVITE_IP_THROTTLED_MESSAGE = 'Too many attempts from this network. Wait a few minutes and try again.';
export const INVITE_MAX_CODES = 3;
/** 10 redeem attempts per hour per IP (AC-15); the route also carries @Throttle 10/min. */
export const INVITE_IP_PER_HOUR = 10;
export const INVITE_UNKNOWN_IP_PER_HOUR = 60;
const HOUR_MS = 3_600_000;

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 12;
const CODE_RE = /^[0-9A-HJKMNP-TV-Z]{12}$/;

/** 12 Crockford base32 characters = 60 bits, one random byte each (256 is a multiple of 32: no modulo bias). */
export function generateInviteCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  let out = '';
  for (const b of bytes) out += CROCKFORD[b & 31];
  return out;
}

export const displayInviteCode = (code: string): string => `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;

/** Case-insensitive and dash/space-insensitive. */
export const normalizeInviteCode = (raw: string): string => raw.replace(/[\s-]/g, '').toUpperCase();

/**
 * D-106: invite-derived admissions (active plus reserved users from invite entries) stay below floor(cap * 0.4);
 * a result of 0 (cap below 3) means invites never auto-approve and always wait for the operator.
 */
export const inviteDerivedLimit = (cap: number): number => Math.floor(cap * 0.4);

function log(event: 'invite.redeemed' | 'invite.invalid', level: 'info' | 'warn', data: Record<string, unknown> = {}): void {
  try {
    const context = { service: 'InviteCodesService', data: { event, ...data } };
    if (level === 'warn') LoggerService.logWarn(event, context);
    else LoggerService.logInfo(event, context);
  } catch {
    // logging never turns into an exception
  }
}

const invalid = () => bridgeError(HttpStatus.UNPROCESSABLE_ENTITY, INVITE_CODE_INVALID, INVITE_CODE_INVALID_MESSAGE);

type TxOutcome =
  | { kind: 'neutral' }
  | { kind: 'consumed'; entryId: string; approved: boolean; email: string; identityKey: string };

/**
 * Redeem order, ONE transaction: advisory wave lock (same key as waitlist_decide), room snapshot, then the code row
 * FOR UPDATE (invalid, used, unknown or owner not active: one 422, nothing consumed), then the email checks that
 * consume nothing and answer the neutral 202 (account of a non-deleted user, alias aware; rejected entry; approved,
 * redeeming or redeemed entry), then the entry is inserted or upgraded, the code consumed by an atomic
 * UPDATE ... WHERE used_at IS NULL, the lifetime counter row recorded, and the entry approved only when ALL of: the
 * wave has room, the invitee domain is not disposable, invite-derived users stay below floor(cap * 0.4) and the owner
 * is active (re-read under the row lock). Otherwise the entry stays pending with priority and the code stays consumed
 * (D-63, never refunded). The access mail goes out after COMMIT. Logs: invite.redeemed / invite.invalid, never an
 * address, code or IP.
 */
@Injectable()
export class InviteCodesService {
  constructor(
    private readonly invites: InviteCodesRepository,
    private readonly waitlist: WaitlistRepository,
    private readonly capacity: WaveCapacityService,
    private readonly disposable: DisposableDomains,
    private readonly store: AuthBridgeStore,
    @Inject(ACCESS_MAIL_PORT) private readonly mailPort: AccessMailPort,
    private readonly mail: MailService,
  ) {}

  async list(userId: string): Promise<{ max: number; codes: Array<{ code: string; status: 'available' | 'used'; usedAt: string | null }> }> {
    if ((await this.invites.userStatus(userId)) !== 'active') throw new ForbiddenException('invite_codes.not_active');
    await this.invites.ensureSlots(userId, generateInviteCode);
    const rows = await this.invites.listCodes(userId);
    return {
      max: INVITE_MAX_CODES,
      codes: rows.map((r) => ({
        code: displayInviteCode(r.code),
        status: r.used_at ? ('used' as const) : ('available' as const),
        usedAt: r.used_at ? new Date(r.used_at).toISOString() : null,
      })),
    };
  }

  async redeem(input: { code: string; email: string }, clientIp: string | undefined): Promise<{ message: string }> {
    await this.limitByIp(clientIp);
    const code = normalizeInviteCode(typeof input.code === 'string' ? input.code : '');
    if (!CODE_RE.test(code)) {
      log('invite.invalid', 'warn');
      throw invalid();
    }
    const normalized = normalizeWaitlistEmail(input.email);
    if (!normalized) throw bridgeError(HttpStatus.UNPROCESSABLE_ENTITY, 'EMAIL_INVALID', 'Enter a valid email address.');

    let outcome: TxOutcome;
    try {
      outcome = await this.waitlist.transaction((tx) => this.decide(tx, code, normalized));
    } catch (error) {
      if (error instanceof Error && 'getStatus' in error && (error as { getStatus(): number }).getStatus() === HttpStatus.UNPROCESSABLE_ENTITY) {
        log('invite.invalid', 'warn');
      }
      throw error;
    }

    if (outcome.kind === 'consumed') {
      log('invite.redeemed', 'info', { outcome: outcome.approved ? 'approved' : 'pending' });
      if (outcome.approved) {
        try {
          await this.mailPort.sendAccessMail(outcome.entryId);
        } catch {
          // the approval stays; the dispatcher poller retries
        }
      } else {
        try {
          await sendWaitlistMailIfPending({ repository: this.waitlist, store: this.store, mail: this.mail }, outcome.email, outcome.identityKey);
        } catch {
          // best effort
        }
      }
    }
    return { message: WAITLIST_NEUTRAL_MESSAGE };
  }

  private async limitByIp(clientIp: string | undefined): Promise<void> {
    const hit =
      clientIp === undefined
        ? await this.store.hit('mail_cap', 'ic:ipunknown', HOUR_MS, INVITE_UNKNOWN_IP_PER_HOUR)
        : await this.store.hit('mail_cap', `ic:ip:${this.store.hmac('ic-ip', clientIp)}`, HOUR_MS, INVITE_IP_PER_HOUR);
    if (!hit.allowed) {
      throw bridgeError(HttpStatus.TOO_MANY_REQUESTS, 'INVITE_IP_THROTTLED', INVITE_IP_THROTTLED_MESSAGE);
    }
  }

  private async decide(
    tx: Parameters<WaitlistRepository['lockWave']>[0],
    code: string,
    normalized: { email: string; identityKey: string },
  ): Promise<TxOutcome> {
    await this.waitlist.lockWave(tx);
    const wave = await this.capacity.snapshot(tx);

    const row = await this.invites.findCodeForUpdate(tx, code);
    if (!row || row.used || row.owner_status !== 'active') throw invalid();

    const user = await this.waitlist.findUserByIdentity(normalized.email, normalized.identityKey);
    if (user && user.status !== 'deleted') return { kind: 'neutral' };

    const entry = await this.waitlist.lockEntryForGate(tx, normalized.identityKey);
    let entryId: string;
    if (entry) {
      if (entry.status === 'rejected') return { kind: 'neutral' };
      if (entry.status === 'approved' && entry.access_valid) return { kind: 'neutral' };
      if (entry.status !== 'pending' && entry.status !== 'approved') return { kind: 'neutral' };
      entryId = entry.id;
    } else {
      entryId = await this.invites.insertEntry(tx, normalized);
    }

    if (!(await this.invites.consumeCode(tx, code, entryId))) throw invalid();
    await this.invites.recordInvitation(tx, row.inviter_user_id, this.store.hmac('invite-invitee', normalized.identityKey));

    const domain = normalizeGateDomain(normalized.email.slice(normalized.email.lastIndexOf('@') + 1));
    const eligible =
      wave.room > 0 && !this.disposable.isDisposable(domain) && (await this.invites.countInviteDerived(tx)) < inviteDerivedLimit(wave.cap);
    if (eligible && (await this.invites.approveInvite(tx, entryId))) {
      return { kind: 'consumed', entryId, approved: true, ...normalized };
    }
    await this.invites.holdPriority(tx, entryId);
    return { kind: 'consumed', entryId, approved: false, ...normalized };
  }
}
