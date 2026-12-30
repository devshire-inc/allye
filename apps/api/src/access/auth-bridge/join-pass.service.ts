import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { AuthBridgeStore } from './auth-bridge.store.js';
import { bridgeError, type StoredEntry } from './auth-bridge.types.js';
import { LinkService } from './link.service.js';

/** A pass lives five minutes from issue, absolute (ALY-332 D-08). */
export const JOIN_PASS_TTL_MS = 5 * 60_000;
export const JOIN_PASS_INVALID = 'JOIN_PASS_INVALID';
const JOIN_PASS_INVALID_MESSAGE = 'Your sign-in for this invitation has expired. Sign in again to join.';

const PURPOSE = 'join_pass';
const PASS_PATTERN = /^[A-Za-z0-9_-]{43}$/;

interface PassPayload {
  purpose: typeof PURPOSE;
  linkHash: string;
}

/**
 * The one-time pass to join an organization (ALY-332 D-08, AC-18), for a person who proved the normal sign-in but has no
 * open organization, so no session can be issued. It is bound to the person and to the invite link, works once and opens
 * nothing else. Its row has the kind `mfa_ticket`, because the kinds are a CHECK of the database: the own purpose, and no
 * provider session in it, keep a pass from ever being a two-step ticket, and the check of the purpose here the reverse.
 */
@Injectable()
export class JoinPassService {
  constructor(
    private readonly store: AuthBridgeStore,
    private readonly links: LinkService,
  ) {}

  /** Whether this is a live invite link of this person; any other link is "no" and a failing store throws. */
  async isLinkOf(userId: string, inviteLinkToken: string): Promise<boolean> {
    try {
      return (await this.links.peek('invite', inviteLinkToken)).userId === userId;
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() < 500) return false;
      throw error;
    }
  }

  /** Only after the whole sign-in of `userId`, two-step verification included. */
  async issue(userId: string, inviteLinkToken: string): Promise<string> {
    const pass = randomBytes(32).toString('base64url');
    const payload: PassPayload = { purpose: PURPOSE, linkHash: AuthBridgeStore.sha256(inviteLinkToken) };
    await this.store.put({ kind: 'mfa_ticket', id: AuthBridgeStore.sha256(pass), userId, payload, ttlMs: JOIN_PASS_TTL_MS });
    return pass;
  }

  /** The person of the pass. Read first, so an invalid use consumes nothing; then deleted, so exactly one caller wins. */
  async redeem(pass: string, inviteLinkToken: string): Promise<string> {
    if (typeof pass !== 'string' || !PASS_PATTERN.test(pass)) throw this.invalid();
    const id = AuthBridgeStore.sha256(pass);
    this.personOf(await this.store.peek('mfa_ticket', id), inviteLinkToken);
    return this.personOf(await this.store.consume('mfa_ticket', id), inviteLinkToken);
  }

  private personOf(entry: StoredEntry | null, inviteLinkToken: string): string {
    const payload = entry?.payload as Partial<PassPayload> | null | undefined;
    if (!entry?.userId || payload?.purpose !== PURPOSE || payload.linkHash !== AuthBridgeStore.sha256(inviteLinkToken)) throw this.invalid();
    return entry.userId;
  }

  private invalid() {
    return bridgeError(HttpStatus.UNAUTHORIZED, JOIN_PASS_INVALID, JOIN_PASS_INVALID_MESSAGE);
  }
}
