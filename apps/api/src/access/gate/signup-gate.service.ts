import { randomBytes } from 'node:crypto';
import { HttpStatus, Inject, Injectable, type HttpException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { LoggerService } from '../../common/logging/logger.service.js';
import { TermsService } from '../../modules/terms/terms.service.js';
import { AuthBridgeStore } from '../auth-bridge/auth-bridge.store.js';
import { bridgeError } from '../auth-bridge/auth-bridge.types.js';
import { mailboxKey, networkKeys } from '../sign-in-code/code-address.js';
import { normalizeWaitlistEmail, type NormalizedWaitlistEmail } from '../waitlist/email-normalize.js';
import { WaitlistRepository } from '../waitlist/waitlist.repository.js';
import { accessAlreadyRedeemedError } from './create-account.tx.js';
import { DisposableDomains, normalizeGateDomain } from './disposable-domains.js';
import { SIGNUP_SETTINGS, type SignupLimits, type SignupSettings } from './gate.config.js';
import { MAJOR_PROVIDERS } from './waitlist-gate.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
export const INTENT_TTL_MS = 15 * 60 * 1000;
/** Longer than a finish may take: it may start its transaction only in the first FINISH_START_MS, and that one has a limit of its own. */
const FINISH_LOCK_MS = 2 * 60 * 1000;
const FINISH_START_MS = 60 * 1000;
const MAX_NAME_LENGTH = 100;

export type SignupWay = 'code' | 'google' | 'github';

/** What a proved address keeps until the terms are accepted; sealed, without a user id. A mailed code keeps only `email` and `challenge`. */
export interface SignupIntent {
  email: string;
  /** PKCE challenge of the app that goes on with POST /auth/oauth/exchange. */
  challenge?: string;
  /** Google and GitHub only. */
  social?: { provider: 'google' | 'github'; name: string; session: { access_token: string; refresh_token: string } };
}

export interface TermsRequired {
  outcome: 'terms_required';
  intent: string;
  email: string;
  name: string;
  termsVersion: string;
  privacyVersion: string;
}

export const intentExpired = (): HttpException =>
  bridgeError(HttpStatus.BAD_REQUEST, 'INTENT_EXPIRED', 'This sign-in step expired. Start again from the sign-in page.');

/** The name offered at the terms step when nobody gave one. */
export function nameFromAddress(email: string): string {
  return email.split('@')[0].slice(0, MAX_NAME_LENGTH) || 'user';
}

interface Counter {
  name: 'address' | 'network' | 'domain' | 'total';
  key: string;
  limit: number;
}

/**
 * The one gate for new accounts, whichever way the address was proved: open or closed, accepted addresses, one account for one
 * mailbox, and the limits of a day. Ask it only after the address is proved, because its answers tell the real reason.
 */
@Injectable()
export class SignupGateService {
  constructor(
    @Inject(SIGNUP_SETTINGS) private readonly settings: SignupSettings,
    private readonly repository: WaitlistRepository,
    private readonly disposable: DisposableDomains,
    private readonly store: AuthBridgeStore,
    private readonly terms: TermsService,
  ) {}

  /** Refuses with the reason, or answers the normalized address. Counts nothing: `claim` decides again. */
  async check(email: string, ip: string | undefined): Promise<NormalizedWaitlistEmail> {
    const address = this.acceptedAddress(email);
    await this.assertFreeMailbox(address);
    for (const counter of this.counters(address.email, ip)) {
      if ((await this.store.count('code_limit', counter.key)) < counter.limit) continue;
      if (counter.name === 'total') await this.alertOnce();
      this.limited(counter);
    }
    return address;
  }

  /** Stores the proved address and answers what the terms step needs. Nothing else exists yet. */
  async openIntent(intent: SignupIntent): Promise<TermsRequired> {
    const id = randomBytes(32).toString('base64url');
    await this.store.put({ kind: 'social_intent', id: AuthBridgeStore.sha256(id), payload: intent, ttlMs: INTENT_TTL_MS });
    const versions = this.terms.getCurrentVersions();
    return {
      outcome: 'terms_required',
      intent: id,
      email: intent.email,
      name: intent.social?.name ?? nameFromAddress(intent.email),
      termsVersion: versions.terms,
      privacyVersion: versions.privacy,
    };
  }

  /** The intent, once. `provedAt` is the time of the proof in seconds. */
  async takeIntent(id: string): Promise<{ intent: SignupIntent; provedAt: number }> {
    const row = await this.store.consume('social_intent', AuthBridgeStore.sha256(id));
    if (!row?.payload || Buffer.isBuffer(row.payload)) throw intentExpired();
    return { intent: row.payload as SignupIntent, provedAt: Math.floor((row.expiresAt.getTime() - INTENT_TTL_MS) / 1000) };
  }

  /**
   * Takes the place of a new account inside the transaction that creates it. Everything is decided again under one lock, so the
   * last place goes to one person; when the transaction fails, the place is free again. Call the answer after the commit.
   */
  async claim(tx: Prisma.TransactionClient, email: string, ip: string | undefined, way: SignupWay): Promise<() => Promise<void>> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(pg_catalog.hashtextextended('allye:signup', 0))`;
    const address = this.acceptedAddress(email);
    await this.assertFreeMailbox(address, tx);
    let full = false;
    for (const counter of this.counters(address.email, ip)) {
      const { count, allowed } = await this.store.hit('code_limit', counter.key, DAY_MS, counter.limit, tx);
      if (!allowed) this.limited(counter);
      if (counter.name === 'total') full = count >= counter.limit;
    }
    return async () => {
      log('signup.created', 'info', { way });
      if (full) await this.alertOnce();
    };
  }

  /**
   * Runs the steps that create or delete the provider user of a mailbox one at a time: two of them together could delete the user
   * of an account that is just being made. Who comes second starts again. `assertInTime` must pass before the account is written.
   */
  async exclusively<T>(email: string, run: (assertInTime: () => void) => Promise<T>): Promise<T> {
    const key = `signup:finish:${this.store.hmac('signup-mailbox', mailboxKey(email))}`;
    const startedAt = Date.now();
    if (!(await this.store.hit('code_limit', key, FINISH_LOCK_MS, 1)).allowed) throw intentExpired();
    try {
      return await run(() => {
        if (Date.now() - startedAt > FINISH_START_MS) throw intentExpired();
      });
    } finally {
      // It ends by itself too
      await this.store.delete('code_limit', key).catch(() => undefined);
    }
  }

  private acceptedAddress(email: string): NormalizedWaitlistEmail {
    if (!this.settings.open) return this.refuse('closed', HttpStatus.FORBIDDEN, 'SIGNUP_CLOSED', 'Sign up is closed.');
    const address = normalizeWaitlistEmail(email);
    if (!address || this.disposable.isDisposable(domainOf(address.email))) {
      return this.refuse('email_not_accepted', HttpStatus.FORBIDDEN, 'SIGNUP_EMAIL_NOT_ACCEPTED', 'This email address is not accepted. Use another one.');
    }
    return address;
  }

  private async assertFreeMailbox(address: NormalizedWaitlistEmail, tx?: Prisma.TransactionClient): Promise<void> {
    const owner = await this.repository.findUserByIdentity(address.email, address.identityKey, tx);
    if (!owner || owner.status === 'deleted') return;
    const same = await this.repository.findUserByEmail(address.email, tx);
    if (same && same.status !== 'deleted') throw accessAlreadyRedeemedError();
    this.refuse('mailbox_in_use', HttpStatus.CONFLICT, 'SIGNUP_MAILBOX_IN_USE', 'This mailbox already has an account with another spelling of the address. Use the address you signed up with.');
  }

  private counters(email: string, ip: string | undefined): Counter[] {
    const limits: SignupLimits | null = this.settings.limits;
    if (!limits) return [];
    const { address, site } = networkKeys(ip);
    const domain = domainOf(email);
    const counter = (name: Counter['name'], limit: number, value: string): Counter => ({ name, limit, key: `signup:${name}:${this.store.hmac(`signup-${name}`, value)}` });
    return [
      counter('address', limits.address, address),
      ...(site ? [counter('network', limits.network, site)] : []),
      ...(MAJOR_PROVIDERS.has(domain) ? [] : [counter('domain', limits.domain, domain)]),
      counter('total', limits.total, 'all'),
    ];
  }

  private limited(counter: Counter): never {
    return this.refuse(`limit_${counter.name}`, HttpStatus.TOO_MANY_REQUESTS, 'SIGNUP_LIMITED', 'Too many new accounts today. Try again tomorrow.');
  }

  /** Never inside the account transaction: it would need a second connection while others wait for the lock. */
  private async alertOnce(): Promise<void> {
    try {
      if ((await this.store.hit('code_limit', 'signup:total-alert', DAY_MS, 1)).allowed) log('signup.daily_limit_reached', 'error');
    } catch {
      log('signup.daily_limit_reached', 'error');
    }
  }

  private refuse(reason: string, status: HttpStatus, code: string, message: string): never {
    log('signup.refused', 'warn', { reason });
    throw bridgeError(status, code, message);
  }
}

const domainOf = (email: string): string => normalizeGateDomain(email.slice(email.lastIndexOf('@') + 1));

/** Never an address, a domain or a network address. */
function log(event: string, level: 'info' | 'warn' | 'error', data: Record<string, unknown> = {}): void {
  const context = { service: 'SignupGateService', data: { event, ...data } };
  if (level === 'error') LoggerService.logError(event, context);
  else if (level === 'warn') LoggerService.logWarn(event, context);
  else LoggerService.logInfo(event, context);
}
