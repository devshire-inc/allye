import { HttpStatus, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { AuthBridgeStore } from './auth-bridge.store.js';
import {
  LINK_EXPIRED_MESSAGE,
  LINK_INVALID_TYPE_MESSAGE,
  LINK_KINDS,
  LINK_TYPES,
  LINK_USED_MESSAGE,
  bridgeError,
  type BridgeKind,
  type LinkType,
  type MailCapScope,
} from './auth-bridge.types.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const LINK_TTL_MS: Record<LinkType, number> = {
  invite: 24 * HOUR_MS,
  signup: HOUR_MS,
  recovery: HOUR_MS,
  access: 24 * HOUR_MS,
};
const MAIL_COOLDOWN_MS = MINUTE_MS;
const MAIL_PER_HOUR = 5;
const INVITE_PER_TENANT_PER_HOUR = 20;
const TOMBSTONE_PREFIX = 'used:';

const kindOf = (type: LinkType): BridgeKind => `link_${type}` as BridgeKind;

/**
 * Our own link tokens (ALY-225 BR-02, D-03): 32 random bytes, stored only as sha256 in the AuthBridgeStore with
 * the server-side identity. GoTrue never emails a token.
 *
 * LINK_USED vs LINK_EXPIRED (deterministic rule): consume deletes the row and then writes a tombstone row of the
 * same kind under id `used:<sha256>` that lives as long as the link could have (invite 24h, others 1h). A token
 * with a live row is valid; else with a tombstone it is LINK_USED; else it is LINK_EXPIRED. Unknown, expired and
 * superseded tokens are all LINK_EXPIRED (no existence oracle). The loser of a simultaneous consume that reads
 * before the winner wrote its tombstone also sees LINK_EXPIRED. A live link of another type is LINK_INVALID_TYPE
 * and is never touched. Store failures are 503 and never yield a user.
 */
@Injectable()
export class LinkService {
  constructor(private readonly store: AuthBridgeStore) {}

  async issue(
    type: LinkType,
    userId: string,
    opts?: { payload?: object; tenantId?: string; ttlMs?: number },
  ): Promise<{ linkToken: string; expiresAt: Date }> {
    const kind = kindOf(type);
    const ttlMs = opts?.ttlMs ?? LINK_TTL_MS[type];
    const linkToken = randomBytes(32).toString('base64url');
    const id = AuthBridgeStore.sha256(linkToken);
    const payload = opts?.payload || opts?.tenantId ? { ...opts?.payload, ...(opts?.tenantId ? { tenantId: opts.tenantId } : {}) } : undefined;
    await this.store.put({ kind, id, userId, payload, ttlMs });
    // supersede: only after the new link is stored, so a failure never leaves the user without a link.
    // An invite link ends nothing here: see endOlderInvites (ALY-332 D-03)
    if (type !== 'invite') await this.store.deleteByUser(kind, userId, id);
    return { linkToken, expiresAt: new Date(Date.now() + ttlMs) };
  }

  async peek(type: LinkType, linkToken: string): Promise<{ userId: string; payload?: object }> {
    const id = AuthBridgeStore.sha256(linkToken);
    const entry = await this.store.peek(kindOf(type), id);
    if (!entry || !AuthBridgeStore.safeEqual(entry.id, id) || !entry.userId) {
      return this.reject(type, id);
    }
    const payload = entry.payload && !Buffer.isBuffer(entry.payload) ? entry.payload : undefined;
    return payload ? { userId: entry.userId, payload } : { userId: entry.userId };
  }

  async consume(type: LinkType, linkToken: string): Promise<{ userId: string }> {
    const id = AuthBridgeStore.sha256(linkToken);
    const entry = await this.store.consume(kindOf(type), id);
    if (!entry || !entry.userId) {
      return this.reject(type, id);
    }
    // the tombstone lives as long as this link could have (its effective TTL, which opts.ttlMs may have raised)
    const ttlMs = Math.max(LINK_TTL_MS[type], entry.expiresAt.getTime() - Date.now());
    await this.store.put({ kind: kindOf(type), id: `${TOMBSTONE_PREFIX}${id}`, ttlMs });
    return { userId: entry.userId };
  }

  /** Deletes the user's open links except the one with `exceptTokenHash`. Invite links stay (ALY-332 AC-22, D-03). */
  async revokeOthers(userId: string, exceptTokenHash?: string): Promise<void> {
    await this.store.deleteByUser(LINK_KINDS.filter((kind) => kind !== 'link_invite'), userId, exceptTokenHash);
  }

  /** Ends exactly this invite link: the way out of an invite that failed (ALY-332 AC-12). */
  async endInvite(linkToken: string): Promise<void> {
    await this.store.delete('link_invite', AuthBridgeStore.sha256(linkToken));
  }

  /**
   * Ends the person's invite links of this organization that are older than `linkToken`; call it only after the mail with
   * `linkToken` was accepted for sending (ALY-332 AC-13). A newer link stays, so two crossing invites never end each other.
   */
  async endOlderInvites(userId: string, tenantId: string, linkToken: string): Promise<void> {
    for (const { id, payload } of await this.store.listOlder('link_invite', userId, AuthBridgeStore.sha256(linkToken))) {
      if ((payload as { tenantId?: unknown } | null)?.tenantId === tenantId) await this.store.delete('link_invite', id);
    }
  }

  /**
   * Per-recipient send caps (BR-11, D-10): 1 per 60 s and 5 per hour per type, keyed by an HMAC of the normalized
   * email; the invite scope also allows 20 per hour per tenant. False means over a cap: neutral flows drop the
   * send silently (keeping the existing valid link); invite flows call throwMailRateLimited().
   */
  async checkMailCap(type: LinkType, email: string, tenantId: string | undefined, scope: MailCapScope): Promise<boolean> {
    const recipient = this.store.hmac('mail-recipient', email.trim().toLowerCase());
    const cooldown = await this.store.hit('mail_cap', `cd:${type}:${recipient}`, MAIL_COOLDOWN_MS, 1);
    if (!cooldown.allowed) return false;
    const hourly = await this.store.hit('mail_cap', `h:${type}:${recipient}`, HOUR_MS, MAIL_PER_HOUR);
    if (!hourly.allowed) return false;
    if (scope === 'invite' && tenantId) {
      const tenant = this.store.hmac('mail-tenant', tenantId);
      const perTenant = await this.store.hit('mail_cap', `t:${tenant}`, HOUR_MS, INVITE_PER_TENANT_PER_HOUR);
      if (!perTenant.allowed) return false;
    }
    return true;
  }

  private async reject(type: LinkType, id: string): Promise<never> {
    for (const other of LINK_TYPES) {
      if (other === type) continue;
      if (await this.store.peek(kindOf(other), id)) {
        throw bridgeError(HttpStatus.BAD_REQUEST, 'LINK_INVALID_TYPE', LINK_INVALID_TYPE_MESSAGE);
      }
    }
    if (await this.store.peek(kindOf(type), `${TOMBSTONE_PREFIX}${id}`)) {
      throw bridgeError(HttpStatus.CONFLICT, 'LINK_USED', LINK_USED_MESSAGE);
    }
    throw bridgeError(HttpStatus.GONE, 'LINK_EXPIRED', LINK_EXPIRED_MESSAGE);
  }
}
