import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { LoggerService } from '../../common/logging/logger.service.js';
import { AuthBridgeStore } from '../auth-bridge/auth-bridge.store.js';
import { WaitlistRepository } from '../waitlist/waitlist.repository.js';
import { ACCESS_MAIL_PORT, AccessMailPort } from './access-mail.port.js';
import { DisposableDomains, normalizeGateDomain } from './disposable-domains.js';
import { WaveCapacityService } from './wave-capacity.service.js';

/** BR-13 / D-102: conservative constants; changing one is a reviewed commit. */
export const AUTO_MAX_PER_IP_24H = 3;
export const AUTO_MAX_PER_DOMAIN_24H = 5;
/** Auto approvals may hold fewer than floor(cap / 2) reserved slots; the rest is left to the operator. */
export const autoReservedLimit = (cap: number): number => Math.floor(cap / 2);
/** Free providers shared by many people: exempt from the per-domain limit (still subject to the IP limit). */
export const MAJOR_PROVIDERS: ReadonlySet<string> = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'ymail.com', 'icloud.com', 'me.com',
  'mac.com', 'proton.me', 'protonmail.com', 'pm.me', 'aol.com', 'gmx.com', 'gmx.net', 'zoho.com', 'yandex.com', 'mail.com',
  'fastmail.com', 'tutanota.com',
]);

export type GatePendingReason = 'disposable' | 'full' | 'limit';
export type GateOutcome =
  | { outcome: 'approved'; entryId: string }
  | { outcome: 'pending'; reason: GatePendingReason }
  | { outcome: 'none' }
  | { outcome: 'error' };

function log(event: string, level: 'info' | 'warn' | 'error' = 'info', data: Record<string, unknown> = {}): void {
  try {
    const context = { service: 'WaitlistGateService', data: { event, ...data } };
    if (level === 'error') LoggerService.logError(event, context);
    else if (level === 'warn') LoggerService.logWarn(event, context);
    else LoggerService.logInfo(event, context);
  } catch {
    // logging never turns into an exception
  }
}

/**
 * The gate state machine (ALY-243 BR-02, BR-13, BR-14, BR-15), run after the neutral waitlist response.
 *
 * One transaction: `pg_advisory_xact_lock(hashtextextended('allye:waitlist-wave', 0))` FIRST (the key of the SQL
 * function waitlist_decide, so API and operator approvals serialize), then the entry is re-read FOR UPDATE and decided:
 *   rejected, redeemed, redeeming            -> nothing (a rejected email is never auto-approved, AC-11);
 *   approved with a link still valid         -> nothing: no new link, no mail (BR-15);
 *   pending, or approved with an expired link -> approved only when the domain is not disposable AND the wave has room
 *       AND the auto limits allow; otherwise pending (an expired approval that cannot be re-approved is marked
 *       pending, AC-04).
 * After the transaction COMMITS the mail port is called (never inside it); a port failure is logged and never undoes
 * the approval. Logs carry the event and the reason only, never an address, IP or hash.
 */
@Injectable()
export class WaitlistGateService {
  constructor(
    private readonly repository: WaitlistRepository,
    private readonly capacity: WaveCapacityService,
    private readonly disposable: DisposableDomains,
    private readonly store: AuthBridgeStore,
    @Inject(ACCESS_MAIL_PORT) private readonly mailPort: AccessMailPort,
  ) {}

  /** Never throws. `clientIp` is the validated public client address or undefined. */
  async evaluate(input: { identityKey: string; clientIp?: string }): Promise<GateOutcome> {
    let outcome: GateOutcome;
    try {
      outcome = await this.repository.transaction((tx) => this.decide(tx, input));
    } catch {
      log('gate.evaluate_failed', 'error');
      return { outcome: 'error' };
    }
    if (outcome.outcome === 'approved') {
      log('gate.approved', 'info', { mode: 'auto' });
      try {
        await this.mailPort.sendAccessMail(outcome.entryId);
      } catch {
        log('gate.mail_port_failed', 'error');
      }
    } else if (outcome.outcome === 'pending') {
      log('gate.pending', 'info', { reason: outcome.reason });
    }
    return outcome;
  }

  private async decide(tx: Prisma.TransactionClient, input: { identityKey: string; clientIp?: string }): Promise<GateOutcome> {
    await this.repository.lockWave(tx);
    const entry = await this.repository.lockEntryForGate(tx, input.identityKey);
    if (!entry) return { outcome: 'none' };
    if (entry.status === 'rejected' || entry.status === 'redeemed' || entry.status === 'redeeming') return { outcome: 'none' };
    if (entry.status === 'approved' && entry.access_valid) return { outcome: 'none' };
    if (entry.status !== 'pending' && entry.status !== 'approved') return { outcome: 'none' };

    const reason = await this.refusal(tx, entry.id, entry.email, input.clientIp);
    if (reason.reason) {
      if (entry.status === 'approved') await this.repository.markPending(tx, entry.id);
      return { outcome: 'pending', reason: reason.reason };
    }
    const approved = await this.repository.approveAuto(tx, entry.id, { ipHash: reason.ipHash, domainHash: reason.domainHash });
    return approved ? { outcome: 'approved', entryId: entry.id } : { outcome: 'none' };
  }

  private async refusal(
    tx: Prisma.TransactionClient,
    entryId: string,
    email: string,
    clientIp: string | undefined,
  ): Promise<{ reason: GatePendingReason | null; ipHash: string | null; domainHash: string }> {
    const domain = normalizeGateDomain(email.slice(email.lastIndexOf('@') + 1));
    const domainHash = this.store.hmac('gate-domain', domain);
    const ipHash = clientIp ? this.store.hmac('gate-ip', clientIp) : null;
    const refuse = (reason: GatePendingReason) => ({ reason, ipHash, domainHash });

    if (this.disposable.isDisposable(domain)) return refuse('disposable');
    const wave = await this.capacity.snapshot(tx);
    if (wave.room <= 0) return refuse('full');
    if (wave.autoReserved >= autoReservedLimit(wave.cap)) return refuse('limit');
    if (ipHash && (await this.repository.countAutoApprovalsByIp(tx, ipHash, entryId)) >= AUTO_MAX_PER_IP_24H) return refuse('limit');
    if (!MAJOR_PROVIDERS.has(domain) && (await this.repository.countAutoApprovalsByDomain(tx, domainHash, entryId)) >= AUTO_MAX_PER_DOMAIN_24H) return refuse('limit');
    return { reason: null, ipHash, domainHash };
  }
}
