import { HttpException } from '@nestjs/common';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';
import { MfaLockService } from '../../../../access/auth-bridge/mfa-lock.service.js';
import { authBridgeUnavailable, timeLeftText, type BridgeKind, type StoredEntry } from '../../../../access/auth-bridge/auth-bridge.types.js';

const MINUTE = 60_000;

class FakeStore {
  get now() {
    return Date.now();
  }
  set now(value: number) {
    jest.setSystemTime(value);
  }
  down = false;
  rows = new Map<string, StoredEntry & { count: number }>();
  deleted: string[] = [];
  private guard() {
    if (this.down) throw authBridgeUnavailable();
  }
  async peek(kind: BridgeKind, id: string) {
    this.guard();
    const row = this.rows.get(`${kind}:${id}`);
    return row && row.expiresAt.getTime() > this.now ? row : null;
  }
  async put(e: { kind: BridgeKind; id: string; ttlMs: number }) {
    this.guard();
    this.rows.set(`${e.kind}:${e.id}`, { kind: e.kind, id: e.id, userId: null, payload: null, attempts: 0, count: 0, expiresAt: new Date(this.now + e.ttlMs) });
  }
  async hit(kind: 'mail_cap' | 'mfa_lock', key: string, windowMs: number, limit: number) {
    this.guard();
    const id = `${kind}:${key}`;
    const row = this.rows.get(id);
    if (!row || row.expiresAt.getTime() <= this.now) {
      this.rows.set(id, { kind, id: key, userId: null, payload: null, attempts: 1, count: 1, expiresAt: new Date(this.now + windowMs) });
      return { count: 1, allowed: 1 <= limit };
    }
    row.count += 1;
    row.attempts = row.count;
    return { count: row.count, allowed: row.count <= limit };
  }
  async delete(kind: BridgeKind, id: string) {
    this.guard();
    this.deleted.push(`${kind}:${id}`);
    return this.rows.delete(`${kind}:${id}`);
  }
  hmac(label: string, value: string) {
    return `h(${label}):${value.length}:${Buffer.from(value).toString('hex')}`;
  }
}

async function lockedError(promise: Promise<unknown>): Promise<HttpException | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error as HttpException;
  }
}

function setup(opts: { status?: string; ownMail?: string } = {}) {
  const store = new FakeStore();
  const send = jest.fn(async () => ({ ok: true }));
  const people = { user: { findUnique: async () => ({ email: 'owner@example.com', status: opts.status ?? 'active' }) } };
  const config = { get: (key: string) => (key === 'AUTH_OWN_MAIL_ENABLED' ? opts.ownMail : undefined) };
  const service = new MfaLockService(store as unknown as AuthBridgeStore, people as never, { send } as never, config as never);
  const logs: string[] = [];
  jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation((m: string) => {
    logs.push(String(m));
  });
  return { store, service, logs, send };
}

describe('MfaLockService (ALY-225.2, BR-14)', () => {
  beforeEach(() => void jest.useFakeTimers({ now: Date.parse('2026-12-28T20:53:00Z') }));
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('does not lock below 10 failures in the window', async () => {
    const { service } = setup();
    for (let i = 0; i < 9; i += 1) await service.recordFailure('user-1');
    await expect(service.assertNotLocked('user-1')).resolves.toBeUndefined();
  });

  it('locks on the 10th failure with 429 MFA_LOCKED and the exact message', async () => {
    const { service } = setup();
    for (let i = 0; i < 10; i += 1) await service.recordFailure('user-1');
    const error = await lockedError(service.assertNotLocked('user-1'));
    expect(error?.getStatus()).toBe(429);
    expect(error?.getResponse()).toEqual({ statusCode: 429, code: 'MFA_LOCKED', message: 'Too many wrong codes. Try again in 15 minutes.' });
  });

  it('keeps the lock for 15 minutes and then lifts it', async () => {
    const { store, service } = setup();
    for (let i = 0; i < 10; i += 1) await service.recordFailure('user-1');
    store.now += 15 * MINUTE - 1;
    expect(await lockedError(service.assertNotLocked('user-1'))).not.toBeNull();
    store.now += 2;
    expect(await lockedError(service.assertNotLocked('user-1'))).toBeNull();
  });

  it('counts failures per user and only inside the 15 minute window', async () => {
    const { store, service } = setup();
    for (let i = 0; i < 9; i += 1) await service.recordFailure('user-1');
    store.now += 15 * MINUTE + 1;
    await service.recordFailure('user-1');
    await expect(service.assertNotLocked('user-1')).resolves.toBeUndefined();
    for (let i = 0; i < 10; i += 1) await service.recordFailure('user-2');
    expect(await lockedError(service.assertNotLocked('user-2'))).not.toBeNull();
    await expect(service.assertNotLocked('user-3')).resolves.toBeUndefined();
  });

  it('reset clears the counter and the lock', async () => {
    const { service } = setup();
    for (let i = 0; i < 10; i += 1) await service.recordFailure('user-1');
    await service.reset('user-1');
    await expect(service.assertNotLocked('user-1')).resolves.toBeUndefined();
    for (let i = 0; i < 9; i += 1) await service.recordFailure('user-1');
    await expect(service.assertNotLocked('user-1')).resolves.toBeUndefined();
  });

  it('logs an auth_bridge_event with type and code only, no user id', async () => {
    const { service, logs } = setup();
    for (let i = 0; i < 10; i += 1) await service.recordFailure('user-secret-id');
    const lines = logs.filter((l) => l.includes('auth_bridge_event'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('mfa_locked');
    expect(lines[0]).toContain('MFA_LOCKED');
    expect(logs.join('\n')).not.toContain('user-secret-id');
  });

  it('keys rows by an HMAC of the user id, not the plain id', async () => {
    const { store, service } = setup();
    await service.recordFailure('user-plain-id');
    expect([...store.rows.keys()].join('|')).not.toContain('user-plain-id');
  });

  it('fails closed with 503 when the store is down (assert, record, reject, reset)', async () => {
    const { store, service } = setup();
    store.down = true;
    for (const run of [() => service.assertNotLocked('u'), () => service.recordFailure('u'), () => service.recordRejection('u'), () => service.reset('u')]) {
      const error = await lockedError(run());
      expect(error?.getStatus()).toBe(503);
      expect(error?.getResponse()).toMatchObject({ code: 'AUTH_BRIDGE_UNAVAILABLE' });
    }
  });

  it.each([
    ['an active person', {}, 1],
    ['our own mail switched off', { ownMail: 'false' }, 0],
    ['a deleted person', { status: 'deleted' }, 0],
  ])('mail to the owner, %s: %#', async (_label, opts, mails) => {
    const { service, send } = setup(opts);
    for (let i = 0; i < 10; i += 1) await service.recordFailure('user-1');
    await service.recordRejection('user-1');
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(mails);
  });

  it('a failed write of the history is made good by the next rejected code', async () => {
    const { store, service, send } = setup();
    for (let i = 0; i < 10; i += 1) await service.recordFailure('user-1');
    const real = store.hit.bind(store);
    const hit = jest.spyOn(store, 'hit').mockImplementation(async (kind, key, windowMs, limit) => {
      if (key.startsWith('history:')) throw authBridgeUnavailable();
      return real(kind, key, windowMs, limit);
    });
    expect((await lockedError(service.recordRejection('user-1')))?.getStatus()).toBe(503);
    hit.mockRestore();
    await service.recordRejection('user-1');
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a database clock up to one second ahead does not add a minute', () => {
    const in15 = Date.now() + 15 * MINUTE;
    expect(timeLeftText(new Date(in15 + 1000))).toBe('15 minutes');
    expect(timeLeftText(new Date(in15 + 1001))).toBe('16 minutes');
  });

  describe('a password reset through the mailed link (ALY-337 AC-20)', () => {
    const wrong = async (service: MfaLockService, times: number) => {
      for (let i = 0; i < times; i += 1) {
        await service.recordFailure('user-1');
        await service.recordRejection('user-1');
      }
    };
    const message = async (service: MfaLockService) => ((await lockedError(service.assertNotLocked('user-1')))?.getResponse() as { message: string } | undefined)?.message;

    it('ends the lock and the 15-minute count once in 24 hours, and keeps the counts of the day and the history', async () => {
      const { store, service } = setup();
      await service.endLockAfterReset('user-1'); // not locked: the one time is not used up
      await wrong(service, 10);
      await service.endLockAfterReset('user-1');
      expect(await message(service)).toBeUndefined();
      await wrong(service, 1);
      expect(await message(service)).toBeUndefined();
      await wrong(service, 8);
      expect(await message(service)).toBeUndefined();
      await wrong(service, 1);
      expect(await message(service)).toBe('Too many wrong codes. Try again in 1 hour.');

      await service.endLockAfterReset('user-1');
      expect(await message(service)).toBe('Too many wrong codes. Try again in 1 hour.');
      store.now += 24 * 60 * MINUTE;
      await wrong(service, 10);
      await service.endLockAfterReset('user-1');
      expect(await message(service)).toBeUndefined();
    });
  });
});
