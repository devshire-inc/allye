import { HttpException } from '@nestjs/common';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';
import { LinkService } from '../../../../access/auth-bridge/link.service.js';
import {
  authBridgeUnavailable,
  throwMailRateLimited,
  type BridgeKind,
  type PutEntry,
  type StoredEntry,
} from '../../../../access/auth-bridge/auth-bridge.types.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const EXPIRED_MESSAGE =
  'This link has expired. Request a new one from the login page (Forgot password) or ask your admin to resend the invite.';

/** In-memory double of the store with an injected clock (no wall clock, no database). */
class FakeStore {
  now = 1_000_000_000;
  down = false;
  rows = new Map<string, StoredEntry & { windowEnd?: number }>();
  /** Ids whose payload cannot be opened: the real store leaves them out of a list. */
  unreadable = new Set<string>();

  private guard(): void {
    if (this.down) throw authBridgeUnavailable();
  }
  private live(kind: BridgeKind, id: string) {
    const row = this.rows.get(id);
    return row && row.kind === kind && row.expiresAt.getTime() > this.now ? row : null;
  }
  async put(e: PutEntry): Promise<void> {
    this.guard();
    this.rows.set(e.id, {
      kind: e.kind,
      id: e.id,
      userId: e.userId ?? null,
      payload: (e.payload as object) ?? null,
      attempts: 0,
      expiresAt: new Date(this.now + e.ttlMs),
    });
  }
  async peek(kind: BridgeKind, id: string) {
    this.guard();
    return this.live(kind, id);
  }
  async consume(kind: BridgeKind, id: string) {
    this.guard();
    const row = this.live(kind, id);
    if (row) this.rows.delete(id);
    return row;
  }
  async delete(kind: BridgeKind, id: string) {
    this.guard();
    return this.rows.get(id)?.kind === kind && this.rows.delete(id);
  }
  /** A Map keeps the order in which the rows were stored. */
  async listOlder(kind: BridgeKind, userId: string, id: string) {
    this.guard();
    const ids = [...this.rows.keys()];
    const older = ids.includes(id) ? ids.slice(0, ids.indexOf(id)) : [];
    return older
      .filter((other) => this.live(kind, other)?.userId === userId && !this.unreadable.has(other))
      .map((other) => this.rows.get(other)!);
  }
  async deleteByUser(kind: BridgeKind | BridgeKind[], userId: string, exceptId?: string) {
    this.guard();
    const kinds = Array.isArray(kind) ? kind : [kind];
    let n = 0;
    for (const [id, row] of [...this.rows]) {
      if (kinds.includes(row.kind) && row.userId === userId && id !== exceptId) {
        this.rows.delete(id);
        n += 1;
      }
    }
    return n;
  }
  async hit(kind: 'mail_cap' | 'mfa_lock', key: string, windowMs: number, limit: number) {
    this.guard();
    const id = `${kind}:${key}`;
    const row = this.rows.get(id);
    if (!row || row.expiresAt.getTime() <= this.now) {
      this.rows.set(id, { kind, id, userId: null, payload: null, attempts: 1, expiresAt: new Date(this.now + windowMs) });
      return { count: 1, allowed: 1 <= limit };
    }
    row.attempts += 1;
    return { count: row.attempts, allowed: row.attempts <= limit };
  }
  hmac(label: string, value: string): string {
    return `h(${label}):${Buffer.from(value).toString('hex')}`;
  }
}

function setup() {
  const store = new FakeStore();
  const service = new LinkService(store as unknown as AuthBridgeStore);
  return { store, service };
}

async function codeOf(promise: Promise<unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) return { status: error.getStatus(), body: error.getResponse() as Record<string, unknown> };
    throw error;
  }
  throw new Error('expected the call to reject');
}

describe('LinkService (ALY-225.2)', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2030-01-01T00:00:00Z') });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  describe('issue', () => {
    it('returns a 32-byte base64url token and stores only its sha256, never the plaintext', async () => {
      const { store, service } = setup();
      const { linkToken, expiresAt } = await service.issue('recovery', 'user-1');
      expect(linkToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const id = AuthBridgeStore.sha256(linkToken);
      expect(store.rows.get(id)?.kind).toBe('link_recovery');
      expect([...store.rows.keys()].some((k) => k.includes(linkToken))).toBe(false);
      expect(JSON.stringify([...store.rows.values()])).not.toContain(linkToken);
      expect(expiresAt.getTime()).toBe(Date.now() + HOUR);
    });

    it('uses 24h for invite and 1h for signup and recovery', async () => {
      const { store, service } = setup();
      const invite = await service.issue('invite', 'u');
      const signup = await service.issue('signup', 'u2');
      expect(invite.expiresAt.getTime()).toBe(Date.now() + 24 * HOUR);
      expect(signup.expiresAt.getTime()).toBe(Date.now() + HOUR);
      expect(store.rows.size).toBe(2);
    });

    it('honours opts.ttlMs for the link and for its used-tombstone', async () => {
      const { store, service } = setup();
      store.now = Date.now();
      const { linkToken, expiresAt } = await service.issue('access', 'entry-1', { ttlMs: 72 * HOUR });
      expect(expiresAt.getTime()).toBe(Date.now() + 72 * HOUR);
      expect(store.rows.get(AuthBridgeStore.sha256(linkToken))?.expiresAt.getTime()).toBe(store.now + 72 * HOUR);
      await service.consume('access', linkToken);
      const tomb = store.rows.get(`used:${AuthBridgeStore.sha256(linkToken)}`);
      expect(tomb?.expiresAt.getTime()).toBe(store.now + 72 * HOUR);
    });

    it('supersedes the previous link of the same type for that user only', async () => {
      const { service } = setup();
      const first = await service.issue('recovery', 'user-1');
      const other = await service.issue('recovery', 'user-2');
      const invite = await service.issue('invite', 'user-1');
      const second = await service.issue('recovery', 'user-1');
      expect(await codeOf(service.peek('recovery', first.linkToken))).toMatchObject({ status: 410, body: { code: 'LINK_EXPIRED' } });
      await expect(service.peek('recovery', second.linkToken)).resolves.toMatchObject({ userId: 'user-1' });
      await expect(service.peek('recovery', other.linkToken)).resolves.toMatchObject({ userId: 'user-2' });
      await expect(service.peek('invite', invite.linkToken)).resolves.toMatchObject({ userId: 'user-1' });
    });

    it('keeps identity and payload server side and returns the tenant it was issued for', async () => {
      const { service } = setup();
      const { linkToken } = await service.issue('invite', 'user-1', { payload: { role: 'member' }, tenantId: 't-1' });
      const peeked = await service.peek('invite', linkToken);
      expect(peeked.userId).toBe('user-1');
      expect(peeked.payload).toEqual({ role: 'member', tenantId: 't-1' });
    });
  });

  describe('peek and consume', () => {
    it('peek does not consume: the link stays valid', async () => {
      const { service } = setup();
      const { linkToken } = await service.issue('signup', 'user-1');
      await service.peek('signup', linkToken);
      await service.peek('signup', linkToken);
      await expect(service.consume('signup', linkToken)).resolves.toEqual({ userId: 'user-1' });
    });

    it('a replay answers 409 LINK_USED', async () => {
      const { service } = setup();
      const { linkToken } = await service.issue('signup', 'user-1');
      await service.consume('signup', linkToken);
      expect(await codeOf(service.consume('signup', linkToken))).toEqual({
        status: 409,
        body: expect.objectContaining({ statusCode: 409, code: 'LINK_USED' }),
      });
      expect(await codeOf(service.peek('signup', linkToken))).toMatchObject({ status: 409, body: { code: 'LINK_USED' } });
    });

    it('an expired link answers 410 LINK_EXPIRED with the exact message', async () => {
      const { store, service } = setup();
      const { linkToken } = await service.issue('recovery', 'user-1');
      store.now += HOUR + 1;
      const error = await codeOf(service.peek('recovery', linkToken));
      expect(error).toEqual({ status: 410, body: { statusCode: 410, code: 'LINK_EXPIRED', message: EXPIRED_MESSAGE } });
      expect(await codeOf(service.consume('recovery', linkToken))).toMatchObject({ status: 410, body: { code: 'LINK_EXPIRED' } });
    });

    it('an unknown token answers LINK_EXPIRED (no existence oracle)', async () => {
      const { service } = setup();
      expect(await codeOf(service.peek('invite', 'x'.repeat(43)))).toMatchObject({ status: 410, body: { code: 'LINK_EXPIRED' } });
    });

    it('a type mismatch answers 400 LINK_INVALID_TYPE and leaves the link valid', async () => {
      const { service } = setup();
      const { linkToken } = await service.issue('invite', 'user-1');
      expect(await codeOf(service.consume('recovery', linkToken))).toMatchObject({ status: 400, body: { code: 'LINK_INVALID_TYPE' } });
      expect(await codeOf(service.peek('signup', linkToken))).toMatchObject({ status: 400, body: { code: 'LINK_INVALID_TYPE' } });
      await expect(service.consume('invite', linkToken)).resolves.toEqual({ userId: 'user-1' });
    });

    it('a tombstone is short lived: after its TTL the used link reads as expired', async () => {
      const { store, service } = setup();
      const { linkToken } = await service.issue('recovery', 'user-1');
      await service.consume('recovery', linkToken);
      store.now += HOUR + 1;
      expect(await codeOf(service.peek('recovery', linkToken))).toMatchObject({ status: 410, body: { code: 'LINK_EXPIRED' } });
    });
  });

  describe('fail closed (AC-21)', () => {
    it('peek and consume reject with 503 AUTH_BRIDGE_UNAVAILABLE and never yield a user', async () => {
      const { store, service } = setup();
      const { linkToken } = await service.issue('recovery', 'user-1');
      store.down = true;
      for (const run of [() => service.peek('recovery', linkToken), () => service.consume('recovery', linkToken)]) {
        expect(await codeOf(run())).toMatchObject({ status: 503, body: { code: 'AUTH_BRIDGE_UNAVAILABLE' } });
      }
      store.down = false;
      await expect(service.consume('recovery', linkToken)).resolves.toEqual({ userId: 'user-1' });
    });

    it('issue and checkMailCap reject with 503 when the store is down', async () => {
      const { store, service } = setup();
      store.down = true;
      expect(await codeOf(service.issue('invite', 'u'))).toMatchObject({ status: 503 });
      expect(await codeOf(service.checkMailCap('recovery', 'a@b.co', undefined, 'neutral'))).toMatchObject({ status: 503 });
    });
  });

  describe('revokeOthers', () => {
    it('deletes the open signup and recovery links except the given one, and keeps every invite (ALY-332 AC-22)', async () => {
      const { service } = setup();
      const here = await service.issue('invite', 'user-1', { tenantId: 't-1' });
      const elsewhere = await service.issue('invite', 'user-1', { tenantId: 't-2' });
      const recovery = await service.issue('recovery', 'user-1');
      const signup = await service.issue('signup', 'user-1');
      await service.revokeOthers('user-1', AuthBridgeStore.sha256(recovery.linkToken));
      expect(await codeOf(service.peek('signup', signup.linkToken))).toMatchObject({ status: 410 });
      await expect(service.peek('recovery', recovery.linkToken)).resolves.toMatchObject({ userId: 'user-1' });
      await service.revokeOthers('user-1');
      expect(await codeOf(service.peek('recovery', recovery.linkToken))).toMatchObject({ status: 410 });
      await expect(service.peek('invite', here.linkToken)).resolves.toMatchObject({ payload: { tenantId: 't-1' } });
      await expect(service.peek('invite', elsewhere.linkToken)).resolves.toMatchObject({ payload: { tenantId: 't-2' } });
    });
  });

  describe('invite links end per organization (ALY-332 D-03)', () => {
    const works = async (service: LinkService, linkToken: string) =>
      service.peek('invite', linkToken).then(() => true, () => false);

    it('AC-05, AC-13: a new invite link ends no other link', async () => {
      const { service } = setup();
      const older = await service.issue('invite', 'user-1', { tenantId: 't-1' });
      const elsewhere = await service.issue('invite', 'user-1', { tenantId: 't-2' });
      const newer = await service.issue('invite', 'user-1', { tenantId: 't-1' });
      for (const { linkToken } of [older, elsewhere, newer]) expect(await works(service, linkToken)).toBe(true);
    });

    it('AC-13: endOlderInvites ends only the older links of this person and this organization', async () => {
      const { service } = setup();
      const first = await service.issue('invite', 'user-1', { tenantId: 't-1' });
      const second = await service.issue('invite', 'user-1', { tenantId: 't-1' });
      const elsewhere = await service.issue('invite', 'user-1', { tenantId: 't-2' });
      const somebody = await service.issue('invite', 'user-2', { tenantId: 't-1' });
      const recovery = await service.issue('recovery', 'user-1');
      const sent = await service.issue('invite', 'user-1', { tenantId: 't-1' });
      const crossing = await service.issue('invite', 'user-1', { tenantId: 't-1' });

      await service.endOlderInvites('user-1', 't-1', sent.linkToken);

      expect(await works(service, first.linkToken)).toBe(false);
      expect(await works(service, second.linkToken)).toBe(false);
      for (const { linkToken } of [elsewhere, somebody, sent, crossing]) expect(await works(service, linkToken)).toBe(true);
      await expect(service.peek('recovery', recovery.linkToken)).resolves.toMatchObject({ userId: 'user-1' });
    });

    it('a row that cannot be opened stops nothing', async () => {
      const { store, service } = setup();
      const broken = await service.issue('invite', 'user-1', { tenantId: 't-1' });
      const older = await service.issue('invite', 'user-1', { tenantId: 't-1' });
      const sent = await service.issue('invite', 'user-1', { tenantId: 't-1' });
      store.unreadable.add(AuthBridgeStore.sha256(broken.linkToken));
      await service.endOlderInvites('user-1', 't-1', sent.linkToken);
      expect(await works(service, older.linkToken)).toBe(false);
      expect(await works(service, sent.linkToken)).toBe(true);
    });

    it('AC-12: endInvite ends exactly the link of the failed request, and is quiet when it is gone', async () => {
      const { service } = setup();
      const older = await service.issue('invite', 'user-1', { tenantId: 't-1' });
      const failed = await service.issue('invite', 'user-1', { tenantId: 't-1' });
      await service.endInvite(failed.linkToken);
      await service.endInvite(failed.linkToken);
      expect(await codeOf(service.peek('invite', failed.linkToken))).toMatchObject({ status: 410, body: { code: 'LINK_EXPIRED' } });
      expect(await works(service, older.linkToken)).toBe(true);
    });
  });

  describe('checkMailCap (BR-11, AC-17)', () => {
    const email = 'Person@Example.com';

    it('allows the first send, refuses a second within 60 s and allows it after the minute', async () => {
      const { store, service } = setup();
      expect(await service.checkMailCap('recovery', email, undefined, 'neutral')).toBe(true);
      expect(await service.checkMailCap('recovery', email, undefined, 'neutral')).toBe(false);
      store.now += MINUTE + 1;
      expect(await service.checkMailCap('recovery', email, undefined, 'neutral')).toBe(true);
    });

    it('normalizes the email (case and spaces) into one counter and never keys on the plain address', async () => {
      const { store, service } = setup();
      await service.checkMailCap('signup', email, undefined, 'neutral');
      expect(await service.checkMailCap('signup', '  person@example.COM ', undefined, 'neutral')).toBe(false);
      const keys = [...store.rows.keys()].join('|');
      expect(keys).not.toContain('person@example.com');
      expect(keys).not.toContain('Person@Example.com');
      expect(keys).toContain(Buffer.from('person@example.com').toString('hex'));
    });

    it('allows 5 per hour per type and counts types separately', async () => {
      const { store, service } = setup();
      const results: boolean[] = [];
      for (let i = 0; i < 6; i += 1) {
        results.push(await service.checkMailCap('recovery', email, undefined, 'neutral'));
        store.now += MINUTE + 1;
      }
      expect(results).toEqual([true, true, true, true, true, false]);
      expect(await service.checkMailCap('signup', email, undefined, 'neutral')).toBe(true);
    });

    it('limits invite sends to 20 per hour per tenant across recipients', async () => {
      const { service } = setup();
      const results: boolean[] = [];
      for (let i = 0; i < 21; i += 1) {
        results.push(await service.checkMailCap('invite', `user${i}@example.com`, 'tenant-1', 'invite'));
      }
      expect(results.filter(Boolean)).toHaveLength(20);
      expect(results[20]).toBe(false);
      expect(await service.checkMailCap('invite', 'x@example.com', 'tenant-2', 'invite')).toBe(true);
    });

    it('does not apply the tenant cap to neutral flows', async () => {
      const { service } = setup();
      for (let i = 0; i < 25; i += 1) {
        expect(await service.checkMailCap('recovery', `user${i}@example.com`, 'tenant-1', 'neutral')).toBe(true);
      }
    });
  });

  describe('throwMailRateLimited', () => {
    it('throws 429 MAIL_RATE_LIMITED', () => {
      let caught: HttpException | undefined;
      try {
        throwMailRateLimited();
      } catch (error) {
        caught = error as HttpException;
      }
      expect(caught?.getStatus()).toBe(429);
      expect(caught?.getResponse()).toMatchObject({ statusCode: 429, code: 'MAIL_RATE_LIMITED' });
    });
  });
});
