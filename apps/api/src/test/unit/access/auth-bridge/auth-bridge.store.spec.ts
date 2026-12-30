import { createHash, randomBytes } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { EncryptionService } from '../../../../common/security/encryption.service.js';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store.js';

function config(values: Record<string, string>): ConfigService {
  return { get: (key: string) => values[key] } as unknown as ConfigService;
}

interface Fakes {
  store: AuthBridgeStore;
  query: jest.Mock;
  exec: jest.Mock;
  encryption: EncryptionService;
}

function setup(overrides: Record<string, string> = {}): Fakes {
  const values = { ENCRYPTION_KEY: randomBytes(32).toString('hex'), ...overrides };
  const cfg = config(values);
  const encryption = new EncryptionService(cfg, { log: () => undefined, warn: () => undefined });
  encryption.onModuleInit();
  const query = jest.fn().mockResolvedValue([]);
  const exec = jest.fn().mockResolvedValue(0);
  const prisma = { $queryRaw: query, $executeRaw: exec };
  const store = new AuthBridgeStore(prisma as never, encryption, cfg);
  return { store, query, exec, encryption };
}

/** The bound values of a tagged-template call. */
const valuesOf = (call: unknown[]): unknown[] => call.slice(1);
const sqlOf = (call: unknown[]): string => (call[0] as TemplateStringsArray).join('?');

describe('AuthBridgeStore (ALY-225.2)', () => {
  afterEach(() => jest.restoreAllMocks());

  describe('hashing', () => {
    it('sha256 is the hex digest of the secret', () => {
      expect(AuthBridgeStore.sha256('abc')).toBe(createHash('sha256').update('abc').digest('hex'));
    });

    it('hmac is deterministic, separated by label and by key, and never contains the value', () => {
      const a = setup();
      const b = setup();
      const value = 'someone@example.com';
      expect(a.store.hmac('mail', value)).toBe(a.store.hmac('mail', value));
      expect(a.store.hmac('mail', value)).not.toBe(a.store.hmac('mfa', value));
      expect(a.store.hmac('mail', value)).not.toBe(b.store.hmac('mail', value));
      expect(a.store.hmac('mail', value)).toMatch(/^[0-9a-f]{64}$/);
      expect(a.store.hmac('mail', value)).not.toContain('someone');
    });

    it('refuses to start without ENCRYPTION_KEY', () => {
      const cfg = config({});
      expect(() => new AuthBridgeStore({} as never, {} as never, cfg)).toThrow('ENCRYPTION_KEY');
    });

    it('safeEqual compares in constant time shape and handles different lengths', () => {
      expect(AuthBridgeStore.safeEqual('abc', 'abc')).toBe(true);
      expect(AuthBridgeStore.safeEqual('abc', 'abd')).toBe(false);
      expect(AuthBridgeStore.safeEqual('abc', 'abcd')).toBe(false);
    });
  });

  describe('seal and open', () => {
    it('round trips an object and a Buffer, and the stored bytes hold no plaintext', () => {
      const { store } = setup();
      const sealedObject = store.seal({ accessToken: 'plain-token-value' });
      expect(sealedObject.toString('utf8')).not.toContain('plain-token-value');
      expect(store.open(sealedObject)).toEqual({ accessToken: 'plain-token-value' });
      const sealedBuffer = store.seal(Buffer.from('raw-bytes-secret'));
      expect(sealedBuffer.toString('utf8')).not.toContain('raw-bytes-secret');
      const opened = store.open(sealedBuffer);
      expect(Buffer.isBuffer(opened)).toBe(true);
      expect((opened as Buffer).toString()).toBe('raw-bytes-secret');
    });

    it('an unreadable payload fails closed with 503', () => {
      const { store } = setup();
      expect(() => store.open(Buffer.from('not-a-sealed-value-at-all-not-a-sealed-value-at-all'))).toThrow(
        expect.objectContaining({ status: 503 }),
      );
    });
  });

  describe('put', () => {
    it('sweeps a bounded batch of expired rows, then inserts the sealed payload with the ttl', async () => {
      const { store, exec } = setup();
      exec.mockResolvedValue(1);
      await store.put({ kind: 'mfa_ticket', id: 'id-1', userId: '11111111-1111-4111-8111-111111111111', payload: { t: 'secret-token' }, ttlMs: 300_000 });
      const calls = exec.mock.calls;
      expect(calls.length).toBe(2);
      expect(sqlOf(calls[0]).toLowerCase()).toContain('limit');
      expect(sqlOf(calls[0]).toLowerCase()).toContain('delete from');
      const insertValues = valuesOf(calls[1]);
      expect(insertValues).toContain('id-1');
      expect(insertValues).toContain('mfa_ticket');
      expect(insertValues).toContain(300_000);
      const sealed = insertValues.find((v) => Buffer.isBuffer(v)) as Buffer;
      expect(sealed.toString('utf8')).not.toContain('secret-token');
    });
  });

  describe('peek, consume, incrementAttempts, update', () => {
    const row = (store: AuthBridgeStore, over: object = {}) => ({
      id: 'i',
      kind: 'oauth_code',
      user_id: 'u',
      payload: store.seal({ a: 1 }),
      attempts: 2,
      expires_at: new Date('2030-01-01T00:00:00Z'),
      ...over,
    });

    it('peek returns null when no live row exists and the opened entry otherwise', async () => {
      const { store, query } = setup();
      expect(await store.peek('oauth_code', 'i')).toBeNull();
      query.mockResolvedValueOnce([row(store)]);
      expect(await store.peek('oauth_code', 'i')).toEqual({
        id: 'i',
        kind: 'oauth_code',
        userId: 'u',
        payload: { a: 1 },
        attempts: 2,
        expiresAt: new Date('2030-01-01T00:00:00Z'),
      });
      expect(sqlOf(query.mock.calls[0]).toLowerCase()).toContain('expires_at >');
      expect(sqlOf(query.mock.calls[0]).toLowerCase()).not.toContain('delete');
    });

    it('consume is a single DELETE ... RETURNING guarded by id, kind and expiry', async () => {
      const { store, query } = setup();
      query.mockResolvedValueOnce([row(store)]);
      const entry = await store.consume('oauth_code', 'i');
      expect(entry?.payload).toEqual({ a: 1 });
      expect(query).toHaveBeenCalledTimes(1);
      const sql = sqlOf(query.mock.calls[0]).toLowerCase();
      expect(sql).toContain('delete from');
      expect(sql).toContain('returning');
      expect(sql).toContain('expires_at >');
      expect(sql).toContain('kind =');
      expect(await store.consume('oauth_code', 'i')).toBeNull();
    });

    it('incrementAttempts returns the new count, or null when the row is gone', async () => {
      const { store, query } = setup();
      query.mockResolvedValueOnce([{ attempts: 3 }]);
      expect(await store.incrementAttempts('mfa_ticket', 'i')).toBe(3);
      expect(sqlOf(query.mock.calls[0]).toLowerCase()).toContain('attempts + 1');
      expect(await store.incrementAttempts('mfa_ticket', 'i')).toBeNull();
    });

    it('update seals the new payload and reports whether a live row changed', async () => {
      const { store, exec } = setup();
      exec.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
      expect(await store.update('mfa_ticket', 'i', { payload: { t: 'new-secret' } })).toBe(true);
      const sealed = valuesOf(exec.mock.calls[0]).find((v) => Buffer.isBuffer(v)) as Buffer;
      expect(sealed.toString('utf8')).not.toContain('new-secret');
      expect(await store.update('mfa_ticket', 'i', { payload: {} })).toBe(false);
    });

    it('an unreadable stored payload fails closed with 503 on peek and consume', async () => {
      const { store, query } = setup();
      query.mockResolvedValue([row(store, { payload: Buffer.from('x'.repeat(80)) })]);
      await expect(store.peek('oauth_code', 'i')).rejects.toMatchObject({ status: 503 });
      await expect(store.consume('oauth_code', 'i')).rejects.toMatchObject({ status: 503 });
    });
  });

  describe('deleteByUser', () => {
    it('returns the deleted count and accepts one kind or a list, with an optional exception', async () => {
      const { store, exec } = setup();
      exec.mockResolvedValue(2);
      expect(await store.deleteByUser('mfa_ticket', 'u', 'keep')).toBe(2);
      expect(await store.deleteByUser(['link_invite', 'link_signup'], 'u')).toBe(2);
      expect(valuesOf(exec.mock.calls[1])).toContainEqual(['link_invite', 'link_signup']);
    });
  });

  describe('listOlder (ALY-332 D-03)', () => {
    it('opens the live rows of the person and leaves out one that cannot be opened', async () => {
      const { store, query } = setup();
      const row = (id: string, payload: Buffer | null) => ({ id, kind: 'link_invite', user_id: 'u', payload, attempts: 0, expires_at: new Date('2030-01-01T00:00:00Z') });
      query.mockResolvedValueOnce([row('a', store.seal({ tenantId: 't-1' })), row('b', Buffer.from('x'.repeat(80))), row('c', store.seal({ tenantId: 't-2' })), row('d', null)]);

      const rows = await store.listOlder('link_invite', 'u', 'sent');

      expect(rows.map((r) => [r.id, r.payload])).toEqual([['a', { tenantId: 't-1' }], ['c', { tenantId: 't-2' }], ['d', null]]);
      const sql = sqlOf(query.mock.calls[0]).toLowerCase();
      expect(sql).toContain('expires_at >');
      expect(sql).not.toContain('delete');
    });
  });

  describe('hit', () => {
    it('is one atomic upsert returning the count and allowed against the limit', async () => {
      const { store, query, exec } = setup();
      exec.mockResolvedValue(0);
      query.mockResolvedValueOnce([{ attempts: 1 }]).mockResolvedValueOnce([{ attempts: 6 }]);
      expect(await store.hit('mail_cap', 'k', 3_600_000, 5)).toEqual({ count: 1, allowed: true });
      expect(await store.hit('mail_cap', 'k', 3_600_000, 5)).toEqual({ count: 6, allowed: false });
      const sql = sqlOf(query.mock.calls[0]).toLowerCase();
      expect(sql).toContain('on conflict');
      expect(sql).toContain('returning attempts');
    });
  });

  describe('fail closed (AC-21)', () => {
    it('any database error becomes 503 AUTH_BRIDGE_UNAVAILABLE on every method, with no driver detail', async () => {
      const { store, query, exec } = setup();
      const boom = new Error('connection refused: postgres://secret-host/db');
      query.mockRejectedValue(boom);
      exec.mockRejectedValue(boom);
      const calls: Array<() => Promise<unknown>> = [
        () => store.put({ kind: 'mfa_ticket', id: 'i', ttlMs: 1 }),
        () => store.peek('mfa_ticket', 'i'),
        () => store.consume('mfa_ticket', 'i'),
        () => store.incrementAttempts('mfa_ticket', 'i'),
        () => store.update('mfa_ticket', 'i', { payload: {} }),
        () => store.deleteByUser('mfa_ticket', 'u'),
        () => store.delete('mfa_ticket', 'i'),
        () => store.listOlder('link_invite', 'u', 'i'),
        () => store.hit('mail_cap', 'k', 1, 1),
      ];
      for (const run of calls) {
        const error = await run().then(
          () => null,
          (e: unknown) => e as { status: number; getResponse: () => Record<string, unknown> },
        );
        expect(error?.status).toBe(503);
        expect(error?.getResponse()).toMatchObject({ code: 'AUTH_BRIDGE_UNAVAILABLE' });
        expect(JSON.stringify(error?.getResponse())).not.toContain('secret-host');
      }
    });
  });
});
