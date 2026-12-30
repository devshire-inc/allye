import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store';
import { MfaTicketService, MFA_TICKET_MAX_ATTEMPTS, MFA_TICKET_TTL_MS } from '../../../../access/auth-bridge/mfa-ticket.service';
import { MfaLockService, MFA_FAILURE_LIMIT } from '../../../../access/auth-bridge/mfa-lock.service';
import { authBridgeUnavailable, type BridgeKind } from '../../../../access/auth-bridge/auth-bridge.types';

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SESSION = { accessToken: 'sb-access', refreshToken: 'sb-refresh' };

interface Row {
  kind: BridgeKind;
  userId: string | null;
  payload: any;
  attempts: number;
  expiresAt: number;
}

/** In-memory fake of the store methods the services use; time is a controllable counter, never the wall clock. */
class FakeStore {
  rows = new Map<string, Row>();
  now = 1_000_000;
  down = false;
  puts: any[] = [];

  private guard() {
    if (this.down) throw authBridgeUnavailable();
  }
  private live(kind: BridgeKind, id: string) {
    const row = this.rows.get(id);
    return row && row.kind === kind && row.expiresAt > this.now ? row : undefined;
  }
  private toEntry(id: string, row: Row) {
    return { id, kind: row.kind, userId: row.userId, payload: row.payload, attempts: row.attempts, expiresAt: new Date(row.expiresAt) };
  }
  hmac(label: string, value: string) {
    return `${label}:${value}`;
  }
  async put(entry: any) {
    this.guard();
    this.puts.push(entry);
    this.rows.set(entry.id, { kind: entry.kind, userId: entry.userId ?? null, payload: entry.payload ?? null, attempts: 0, expiresAt: this.now + entry.ttlMs });
  }
  async peek(kind: BridgeKind, id: string) {
    this.guard();
    const row = this.live(kind, id);
    return row ? this.toEntry(id, row) : null;
  }
  async consume(kind: BridgeKind, id: string) {
    this.guard();
    const row = this.live(kind, id);
    if (!row) return null;
    this.rows.delete(id);
    return this.toEntry(id, row);
  }
  async incrementAttempts(kind: BridgeKind, id: string) {
    this.guard();
    const row = this.live(kind, id);
    if (!row) return null;
    row.attempts += 1;
    return row.attempts;
  }
  async update(kind: BridgeKind, id: string, patch: { payload: object }) {
    this.guard();
    const row = this.live(kind, id);
    if (!row) return false;
    row.payload = patch.payload;
    return true;
  }
  async delete(kind: BridgeKind, id: string) {
    this.guard();
    const row = this.rows.get(id);
    if (!row || row.kind !== kind) return false;
    this.rows.delete(id);
    return true;
  }
  async hit(_kind: string, key: string, windowMs: number) {
    this.guard();
    const row = this.live('mfa_lock', key);
    if (!row) {
      this.rows.set(key, { kind: 'mfa_lock', userId: null, payload: null, attempts: 1, expiresAt: this.now + windowMs });
      return { count: 1, allowed: true };
    }
    row.attempts += 1;
    return { count: row.attempts, allowed: true };
  }
}

describe('MfaTicketService (ALY-225 D-04)', () => {
  let store: FakeStore;
  let lock: MfaLockService;
  let service: MfaTicketService;

  beforeEach(() => {
    store = new FakeStore();
    lock = new MfaLockService(store as unknown as AuthBridgeStore, { user: { findUnique: async () => null } } as never, {} as never, {} as never);
    service = new MfaTicketService(store as unknown as AuthBridgeStore, lock);
  });

  const issue = (purpose: 'login_mfa' | 'setup' | 'sudo' = 'login_mfa', userId = USER) =>
    service.issue({ userId, purpose, session: SESSION });

  it('issues an opaque random id and stores only its hash with a 5 minute TTL', async () => {
    const a = await issue();
    const b = await issue();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(40);
    expect(store.rows.has(a)).toBe(false);
    expect(store.puts[0]).toMatchObject({ kind: 'mfa_ticket', userId: USER, ttlMs: MFA_TICKET_TTL_MS });
    expect(MFA_TICKET_TTL_MS).toBe(5 * 60_000);
    expect(store.puts[0].id).toBe(AuthBridgeStore.sha256(a));
    expect(JSON.stringify(store.puts[0].payload)).toContain('sb-access');
  });

  it('load returns the state and leaves the ticket reusable (enroll, verify, factors)', async () => {
    const t = await issue('setup');
    const first = await service.load(t, { purposes: ['setup'], userId: USER });
    const second = await service.load(t, { purposes: ['setup'], userId: USER });
    expect(first).toMatchObject({ userId: USER, purpose: 'setup', aal: 'aal1', session: SESSION });
    expect(second.userId).toBe(USER);
  });

  it('rejects a login_mfa ticket used where only setup is allowed (enroll)', async () => {
    const t = await issue('login_mfa');
    await expect(service.load(t, { purposes: ['setup'], userId: USER })).rejects.toMatchObject({ status: 401, response: { code: 'MFA_TICKET_INVALID' } });
  });

  it('rejects another user, an unknown id and a malformed id', async () => {
    const t = await issue();
    await expect(service.load(t, { purposes: ['login_mfa'], userId: OTHER })).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
    await expect(service.load('x'.repeat(43), { purposes: ['login_mfa'] })).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
    await expect(service.load('' as string, { purposes: ['login_mfa'] })).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
    await expect(service.load(undefined as unknown as string, { purposes: ['login_mfa'] })).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
  });

  it('expires at the absolute TTL even after use', async () => {
    const t = await issue();
    store.now += MFA_TICKET_TTL_MS - 1;
    await service.load(t, { purposes: ['login_mfa'] });
    await service.markAal2(t, USER, SESSION);
    store.now += 1;
    await expect(service.load(t, { purposes: ['login_mfa'] })).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
  });

  it('consume with an aal1 ticket fails and consumes nothing', async () => {
    const t = await issue();
    await expect(service.consume(t, { purposes: ['login_mfa'], userId: USER })).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
    expect(await store.peek('mfa_ticket', AuthBridgeStore.sha256(t))).not.toBeNull();
  });

  it('wrong purpose and cross-user consume fail and consume nothing', async () => {
    const t = await issue('login_mfa');
    await service.markAal2(t, USER, SESSION);
    await expect(service.consume(t, { purposes: ['sudo'], userId: USER })).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
    await expect(service.consume(t, { purposes: ['login_mfa'], userId: OTHER })).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
    expect(await store.peek('mfa_ticket', AuthBridgeStore.sha256(t))).not.toBeNull();
  });

  it('markAal2 stores the new tokens and consume then succeeds exactly once (replay fails)', async () => {
    const t = await issue('sudo');
    await service.markAal2(t, USER, { accessToken: 'aal2-access', refreshToken: 'aal2-refresh' });
    const state = await service.consume(t, { purposes: ['sudo'], userId: USER });
    expect(state).toMatchObject({ aal: 'aal2', session: { accessToken: 'aal2-access', refreshToken: 'aal2-refresh' } });
    await expect(service.consume(t, { purposes: ['sudo'], userId: USER })).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
  });

  it('markAal2 for another user is refused', async () => {
    const t = await issue();
    await expect(service.markAal2(t, OTHER, SESSION)).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
  });

  it('withSession hands the stored session to the callback and returns its result', async () => {
    const t = await issue();
    const result = await service.withSession(t, { purposes: ['login_mfa'], userId: USER }, async (session) => session.accessToken);
    expect(result).toBe('sb-access');
  });

  it('counts wrong codes on the ticket and kills it at the maximum', async () => {
    const t = await issue();
    for (let i = 1; i < MFA_TICKET_MAX_ATTEMPTS; i += 1) {
      expect(await service.recordWrongCode(t, USER)).toBe(i);
    }
    await service.load(t, { purposes: ['login_mfa'] });
    expect(await service.recordWrongCode(t, USER)).toBe(MFA_TICKET_MAX_ATTEMPTS);
    await expect(service.load(t, { purposes: ['login_mfa'] })).rejects.toMatchObject({ response: { code: 'MFA_TICKET_INVALID' } });
  });

  it('locks the user at 10 wrong codes across tickets and a fresh ticket is still refused (MFA_LOCKED)', async () => {
    for (let i = 0; i < MFA_FAILURE_LIMIT; i += 1) {
      const t = await issue();
      await service.recordWrongCode(t, USER);
    }
    const fresh = await issue();
    await expect(service.load(fresh, { purposes: ['login_mfa'], userId: USER, checkLock: true })).rejects.toMatchObject({ status: 429, response: { code: 'MFA_LOCKED' } });
    await expect(service.consume(fresh, { purposes: ['login_mfa'], userId: USER, checkLock: true })).rejects.toMatchObject({ status: 429 });
    // without the lock check (enroll/factors) the ticket still loads
    await expect(service.load(fresh, { purposes: ['login_mfa'], userId: USER })).resolves.toBeDefined();
  });

  it('resets the failure counter on success (markAal2)', async () => {
    const t = await issue();
    for (let i = 0; i < MFA_FAILURE_LIMIT - 1; i += 1) await service.recordWrongCode(await issue(), USER);
    await service.markAal2(t, USER, SESSION);
    await service.recordWrongCode(await issue(), USER);
    const fresh = await issue();
    await expect(service.load(fresh, { purposes: ['login_mfa'], userId: USER, checkLock: true })).resolves.toBeDefined();
  });

  it('fails with 503 when the store is down and never returns a state (AC-21)', async () => {
    const t = await issue();
    store.down = true;
    await expect(service.load(t, { purposes: ['login_mfa'] })).rejects.toMatchObject({ status: 503 });
    await expect(service.consume(t, { purposes: ['login_mfa'] })).rejects.toMatchObject({ status: 503 });
    await expect(service.markAal2(t, USER, SESSION)).rejects.toMatchObject({ status: 503 });
    await expect(service.recordWrongCode(t, USER)).rejects.toMatchObject({ status: 503 });
    await expect(issue()).rejects.toMatchObject({ status: 503 });
  });
});
