import { HttpStatus, Injectable } from '@nestjs/common';
import { AuthBridgeStore } from '../auth-bridge/auth-bridge.store.js';
import { LINK_EXPIRED_MESSAGE, LINK_USED_MESSAGE, bridgeError } from '../auth-bridge/auth-bridge.types.js';
import { LinkService } from '../auth-bridge/link.service.js';
import { TermsService } from '../../modules/terms/terms.service.js';
import { WaitlistRepository } from '../waitlist/waitlist.repository.js';

const HOUR_MS = 3_600_000;
/** BR-05 / D-57: 24h when auto-approved, 72h when approved by the operator. */
export const ACCESS_LINK_TTL_MS = { auto: 24 * HOUR_MS, manual: 72 * HOUR_MS } as const;
/** Inspect attempts per link; past the cap the answer is LINK_EXPIRED (410) without touching the entry. */
export const INSPECT_MAX_ATTEMPTS = 20;
export const ACCESS_REVOKED_MESSAGE = 'Access for this link is no longer available. Contact the team if you think this is a mistake.';

export interface InspectResult {
  email: string;
  termsVersion: string;
  privacyVersion: string;
}

/**
 * Access links of the gated alpha (ALY-243 D-52): LinkService kind link_access whose user_id column holds the
 * waitlist entry id. Re-checks the entry on every inspect: the operator can reject an approved entry after
 * its link was mailed, so the link alone is never enough. Issuing only after the previous link expired is a gate
 * rule (243.2); `issue` here is plain.
 */
@Injectable()
export class AccessLinkService {
  constructor(
    private readonly links: LinkService,
    private readonly store: AuthBridgeStore,
    private readonly waitlist: WaitlistRepository,
    private readonly terms: TermsService,
  ) {}

  /** `ttlMs` overrides the mode default so the link can expire exactly with the reserved slot (243.3). */
  async issue(entryId: string, opts: { mode: 'auto' | 'manual'; ttlMs?: number }): Promise<{ token: string; expiresAt: Date }> {
    const ttlMs = opts.ttlMs !== undefined && opts.ttlMs > 0 ? opts.ttlMs : ACCESS_LINK_TTL_MS[opts.mode];
    const { linkToken, expiresAt } = await this.links.issue('access', entryId, { ttlMs });
    return { token: linkToken, expiresAt };
  }

  /** Validates the token only (throws the LinkService codes); returns the entry id. Does not count or consume. */
  async peekEntryId(token: string): Promise<string> {
    return (await this.links.peek('access', token)).userId;
  }

  /**
   * Counts one redeem attempt on the live link (shares the inspect counter and cap); LINK_EXPIRED
   * past the cap or when the link row is gone. Does not consume.
   */
  async registerAttempt(token: string): Promise<void> {
    const attempts = await this.store.incrementAttempts('link_access', AuthBridgeStore.sha256(token));
    if (attempts === null || attempts > INSPECT_MAX_ATTEMPTS) {
      throw bridgeError(HttpStatus.GONE, 'LINK_EXPIRED', LINK_EXPIRED_MESSAGE);
    }
  }

  async inspect(token: string): Promise<InspectResult> {
    const { userId: entryId } = await this.links.peek('access', token);
    const attempts = await this.store.incrementAttempts('link_access', AuthBridgeStore.sha256(token));
    if (attempts === null || attempts > INSPECT_MAX_ATTEMPTS) {
      throw bridgeError(HttpStatus.GONE, 'LINK_EXPIRED', LINK_EXPIRED_MESSAGE);
    }
    const entry = await this.waitlist.findById(entryId);
    if (!entry) throw bridgeError(HttpStatus.FORBIDDEN, 'ACCESS_REVOKED', ACCESS_REVOKED_MESSAGE);
    if (entry.status === 'redeemed') throw bridgeError(HttpStatus.CONFLICT, 'LINK_USED', LINK_USED_MESSAGE);
    if (entry.status !== 'approved' && entry.status !== 'redeeming') {
      throw bridgeError(HttpStatus.FORBIDDEN, 'ACCESS_REVOKED', ACCESS_REVOKED_MESSAGE);
    }
    if (!entry.access_not_expired) throw bridgeError(HttpStatus.GONE, 'LINK_EXPIRED', LINK_EXPIRED_MESSAGE);
    const versions = this.terms.getCurrentVersions();
    return { email: entry.email, termsVersion: versions.terms, privacyVersion: versions.privacy };
  }
}
