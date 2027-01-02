import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes, randomInt } from 'node:crypto';
import { LoggerService } from '../../common/logging/logger.service.js';
import { PrismaService } from '../../database/prisma.service.js';
import { unknownAddressCodeLimit } from '../auth-bridge/auth-bridge.config.js';
import { AuthBridgeStore } from '../auth-bridge/auth-bridge.store.js';
import { bridgeError, type StoredEntry } from '../auth-bridge/auth-bridge.types.js';
import { ChallengeService } from '../challenge/challenge.service.js';
import { findCodeAccount, mailboxKey, networkKeys, typedAddress } from './code-address.js';
import { KnownDeviceService } from './known-device.service.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export const CODE_TTL_MS = 10 * MINUTE_MS;
export const CODE_MAX_TRIES = 5;

/** Codes for one mailbox, for all known devices of one account, or for the confirmations of one person. */
const ALLOWANCE = [
  { reason: 'minute', windowMs: MINUTE_MS, limit: 1 },
  { reason: 'hour', windowMs: HOUR_MS, limit: 5 },
  { reason: 'day', windowMs: 24 * HOUR_MS, limit: 20 },
] as const;

const NETWORK_LIMITS = {
  ask: { windowMs: HOUR_MS, limit: 30 },
  check: { windowMs: MINUTE_MS, limit: 10 },
} as const;
/** Where the human check stands in front: it already keeps robots out, and many people may share one address. */
const ASK_LIMIT_WITH_CHECK = 100;
const DEFAULT_UNKNOWN_WITH_CHECK = 2000;
/** An IPv6 /48 may hold many customers, or one who owns all of it. */
const SITE_FACTOR = 10;

/**
 * AUTH_CODE_UNKNOWN_CHECKED_PER_HOUR takes the place of AUTH_CODE_UNKNOWN_PER_HOUR where the human check is on. An integer >= 0
 * (0 sends none); anything else is the default, 2000.
 */
function checkedUnknownLimit(config: Pick<ConfigService, 'get'>): number {
  const text = String(config.get<unknown>('AUTH_CODE_UNKNOWN_CHECKED_PER_HOUR') ?? '').trim();
  return /^\d{1,9}$/.test(text) ? Number(text) : DEFAULT_UNKNOWN_WITH_CHECK;
}

export type CodePurpose = 'sign_in' | 'confirm';
type CodeKind = 'sign_in_code' | 'confirm_code';
const KIND: Record<CodePurpose, CodeKind> = { sign_in: 'sign_in_code', confirm: 'confirm_code' };

/** The whole answer to a request for a code, the same for every address. */
export interface CodeRequest {
  requestId: string;
  expiresAt: string;
}

/** For the mail only. */
export interface MadeCode {
  code: string;
  address: string;
}

/** A right code proves exactly the address it was mailed to. `userId` is its account when the code was made. */
export interface ProvedAddress {
  address: string;
  userId: string | null;
}

interface CodePayload {
  address: string;
  hash: string;
}

const REQUEST_ID = /^[A-Za-z0-9_-]{43}$/;
const CODE = /^[0-9]{8}$/;

/**
 * One-time codes by mail: 8 digits, 10 minutes, one use, 5 tries, valid only with the request that made them. Stored are
 * the sha256 of the request id and a keyed hash of request and code. All counts are in the AuthBridgeStore, so they hold
 * for every instance of the API; when it fails the answer is 503 and nobody gets in.
 */
@Injectable()
export class SignInCodeService {
  constructor(
    private readonly store: AuthBridgeStore,
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly devices: KnownDeviceService,
    private readonly challenge: ChallengeService,
  ) {}

  /**
   * First half of a request, before the answer: limits of the network address (429), the human check (422, 503), then
   * `answer` for the client.
   * `knownUserId` is never part of the answer; it goes to makeSignInCode, which runs after the answer.
   */
  async open(input: {
    email: string;
    challengeToken?: unknown;
    ip: string | undefined;
    deviceMark?: unknown;
  }): Promise<{ answer: CodeRequest; knownUserId: string | null }> {
    const knownUserId = await this.devices.accountOf(input.deviceMark, input.email);
    if (!knownUserId) await this.countNetwork('ask', input.ip);
    await this.challenge.verify(input.challengeToken, input.ip);
    return { answer: this.newRequest(), knownUserId };
  }

  newRequest(): CodeRequest {
    return { requestId: randomBytes(32).toString('base64url'), expiresAt: new Date(Date.now() + CODE_TTL_MS).toISOString() };
  }

  /** Null when a limit is reached: nothing is stored, no mail may be sent, and the client is not told. */
  async makeSignInCode(input: { requestId: string; email: string; knownUserId: string | null }): Promise<MadeCode | null> {
    const account = await findCodeAccount(this.prisma, input.email);
    const address = account?.email ?? typedAddress(input.email);
    const owner =
      account && account.id === input.knownUserId
        ? `device:${this.store.hmac('code-person', account.id)}`
        : `address:${this.store.hmac('code-address', mailboxKey(address))}`;
    if (!(await this.withinAllowance('sign_in', owner, address))) return null;
    if (!account && !(await this.withinUnknownTotal(address))) return null;
    return this.make('sign_in', input.requestId, address, account?.id ?? null);
  }

  /** For a signed-in person who confirms an action; null as above. */
  async makeConfirmCode(input: { requestId: string; userId: string; address: string }): Promise<MadeCode | null> {
    const owner = `confirm:${this.store.hmac('code-person', input.userId)}`;
    if (!(await this.withinAllowance('confirm', owner, input.address))) return null;
    return this.make('confirm', input.requestId, input.address, input.userId);
  }

  /** Limit of checks of the network address (429). A known device of the account of this request is not counted. */
  async assertCheckAllowed(input: { ip: string | undefined; requestId: unknown; deviceMark?: unknown }): Promise<void> {
    if (input.deviceMark && isRequestId(input.requestId)) {
      const row = await this.store.peek('sign_in_code', AuthBridgeStore.sha256(input.requestId));
      if (row && (await this.devices.accountOf(input.deviceMark, payloadOf(row).address))) return;
    }
    await this.countNetwork('check', input.ip);
  }

  /** 401 CODE_INVALID for every code that is not right, whatever the reason. */
  async useSignInCode(input: { requestId: unknown; code: unknown }): Promise<ProvedAddress> {
    return this.use('sign_in', input);
  }

  async useConfirmCode(input: { requestId: unknown; code: unknown; userId: string }): Promise<void> {
    await this.use('confirm', input, input.userId);
  }

  /** The address moved to another account after the code was made. */
  refuseOtherAccount(address: string): never {
    return this.refuse('sign_in', 'other_account', address);
  }

  private async make(purpose: CodePurpose, requestId: string, address: string, userId: string | null): Promise<MadeCode> {
    const code = String(randomInt(100_000_000)).padStart(8, '0');
    const payload: CodePayload = { address, hash: this.hash(purpose, requestId, code) };
    await this.store.put({
      kind: KIND[purpose],
      id: AuthBridgeStore.sha256(requestId),
      userId: userId ?? undefined,
      payload,
      ttlMs: CODE_TTL_MS,
    });
    return { code, address };
  }

  private async use(purpose: CodePurpose, input: { requestId: unknown; code: unknown }, userId?: string): Promise<ProvedAddress> {
    if (!isRequestId(input.requestId) || typeof input.code !== 'string' || !CODE.test(input.code)) return this.refuse(purpose, 'format');
    const kind = KIND[purpose];
    const id = AuthBridgeStore.sha256(input.requestId);
    // Counted before the comparison, in its own statement: codes sent at the same time cannot share a try
    const tries = await this.store.incrementAttempts(kind, id);
    // Read also when there is no row, so that the time does not tell whether a code was made
    const row = await this.store.peek(kind, id);
    if (tries === null || !row) return this.refuse(purpose, 'no_open_request');
    const { address, hash } = payloadOf(row);
    if (tries > CODE_MAX_TRIES) return this.refuse(purpose, 'tries', address);
    const right = AuthBridgeStore.safeEqual(hash, this.hash(purpose, input.requestId, input.code));
    if (!right || (userId !== undefined && row.userId !== userId)) {
      if (tries >= CODE_MAX_TRIES) await this.store.delete(kind, id);
      return this.refuse(purpose, right ? 'other_person' : 'wrong', address);
    }
    if (!(await this.store.consume(kind, id))) return this.refuse(purpose, 'no_open_request', address);
    this.log('used', purpose, address);
    return { address, userId: row.userId };
  }

  private async withinAllowance(purpose: CodePurpose, owner: string, address: string): Promise<boolean> {
    for (const { reason, windowMs, limit } of ALLOWANCE) {
      if ((await this.store.hit('code_limit', `${reason}:${owner}`, windowMs, limit)).allowed) continue;
      this.log('limited', purpose, address, reason);
      return false;
    }
    return true;
  }

  /** Mails to strangers. */
  private async withinUnknownTotal(address: string): Promise<boolean> {
    const checked = this.challenge.enabled;
    const limit = checked ? checkedUnknownLimit(this.config) : unknownAddressCodeLimit(this.config);
    const { count, allowed } = await this.store.hit('code_limit', 'hour:unknown-addresses', HOUR_MS, limit);
    // The first one over the limit is the alert; the rest of the hour are warnings
    if (!allowed) this.log('limited', 'sign_in', address, 'unknown_addresses', count === limit + 1 ? 'error' : 'warn');
    else if (checked && count === Math.ceil(limit / 2)) this.log('near_limit', 'sign_in', address, 'unknown_addresses', 'error');
    return allowed;
  }

  private async countNetwork(what: keyof typeof NETWORK_LIMITS, ip: string | undefined): Promise<void> {
    const { windowMs } = NETWORK_LIMITS[what];
    const limit = what === 'ask' && this.challenge.enabled ? ASK_LIMIT_WITH_CHECK : NETWORK_LIMITS[what].limit;
    const { address, site } = networkKeys(ip);
    const hit = (key: string, max: number) => this.store.hit('code_limit', `${what}:${this.store.hmac('code-network', key)}`, windowMs, max);
    // The /48 counts only what its /64 let through, so one of them cannot use up the limit of its neighbours
    if ((await hit(address, limit)).allowed && (!site || (await hit(site, limit * SITE_FACTOR)).allowed)) return;
    throw bridgeError(HttpStatus.TOO_MANY_REQUESTS, 'CODE_RATE_LIMITED', 'Too many requests from your network. Try again later.');
  }

  private hash(purpose: CodePurpose, requestId: string, code: string): string {
    return this.store.hmac('sign-in-code', `${purpose}:${requestId}:${code}`);
  }

  private refuse(purpose: CodePurpose, reason: string, address?: string): never {
    this.log('refused', purpose, address, reason);
    throw bridgeError(HttpStatus.UNAUTHORIZED, 'CODE_INVALID', 'This code is not valid. Check it or ask for a new one.');
  }

  /** Never the code, the address or the request id. */
  log(result: 'sent' | 'mail_failed' | 'near_limit' | 'limited' | 'used' | 'refused', purpose: CodePurpose, address?: string, reason?: string, level?: 'warn' | 'error'): void {
    const event = `sign_in_code.${result}`;
    const addressHash = address === undefined ? undefined : this.store.hmac('sign-in-code-log', mailboxKey(address));
    const context = { data: { event, purpose, ...(reason ? { reason } : {}), ...(addressHash ? { addressHash } : {}) } };
    if (level === 'error' || result === 'mail_failed') LoggerService.logError(event, context);
    else if (result === 'used' || result === 'sent') LoggerService.logInfo(event, context);
    else LoggerService.logWarn(event, context);
  }
}

function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID.test(value);
}

function payloadOf(row: StoredEntry): CodePayload {
  return row.payload as CodePayload;
}
