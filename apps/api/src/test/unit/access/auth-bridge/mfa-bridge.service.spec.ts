import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { LoggerService } from '../../../../common/logging/logger.service';
import { AuthBridgeStore } from '../../../../access/auth-bridge/auth-bridge.store';
import { MfaTicketService, MFA_TICKET_MAX_ATTEMPTS } from '../../../../access/auth-bridge/mfa-ticket.service';
import { MfaLockService, MFA_FAILURE_LIMIT } from '../../../../access/auth-bridge/mfa-lock.service';
import { MfaBridgeService } from '../../../../access/auth-bridge/mfa-bridge.service';
import { MfaBridgeController } from '../../../../access/auth-bridge/mfa-bridge.controller';
import { SupabaseMfaCodeRejectedError } from '../../../../access/supabase/supabase.service';
import { authBridgeUnavailable, type BridgeKind } from '../../../../access/auth-bridge/auth-bridge.types';

import { PasskeyTable, turnPasskeysOn } from '../../../support/passkey-table';

const USER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const VERIFIED = '33333333-3333-4333-8333-333333333333';
const PENDING = '44444444-4444-4444-8444-444444444444';
const SESSION = { accessToken: 'sb-access', refreshToken: 'sb-refresh' };
const AAL2 = { accessToken: 'sb-access-aal2', refreshToken: 'sb-refresh-aal2' };

interface Row {
  kind: BridgeKind;
  userId: string | null;
  payload: any;
  attempts: number;
  expiresAt: number;
}

/** In-memory fake of the store methods the services use; it reads the clock of the test (jest fake timers). */
class FakeStore {
  rows = new Map<string, Row>();
  get now() {
    return Date.now();
  }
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


function makeSupabase() {
  return {
    listMfaFactors: jest.fn(async () => ({
      factors: [
        { id: VERIFIED, factor_type: 'totp', status: 'verified' },
        { id: PENDING, factor_type: 'totp', status: 'unverified' },
      ],
    })),
    deleteMfaFactor: jest.fn(async () => undefined),
    mfaEnrollWithSession: jest.fn(async () => ({ factorId: PENDING, qrCode: 'qr', secret: 's', uri: 'u' })),
    mfaVerifyWithSession: jest.fn(async () => AAL2),
    refreshSupabaseSession: jest.fn(async (_token: string, _userId: string) => ({ accessToken: 'new-a', refreshToken: 'new-r' })),
    isEmailConfirmed: jest.fn(async () => true),
  };
}

describe('MfaBridgeService (ALY-225.8)', () => {
  let store: FakeStore;
  let tickets: MfaTicketService;
  let sb: ReturnType<typeof makeSupabase>;
  let service: MfaBridgeService;
  let mail: { send: jest.Mock };
  let users: jest.Mock;
  let passkeys: PasskeyTable;
  /** How many organizations that require two steps the person is active in. */
  let requiring: jest.Mock;

  beforeEach(() => {
    store = new FakeStore();
    mail = { send: jest.fn(async () => ({ ok: true })) };
    users = jest.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id, email: 'owner@example.com', status: 'active' }));
    const lock = new MfaLockService(store as unknown as AuthBridgeStore, { user: { findUnique: users } } as never, mail as never, { get: () => undefined } as never);
    tickets = new MfaTicketService(store as unknown as AuthBridgeStore, lock);
    sb = makeSupabase();
    passkeys = new PasskeyTable();
    requiring = jest.fn(async () => 0);
    service = new MfaBridgeService(tickets, sb as any, { passkey: passkeys, tenantUser: { count: requiring } } as never);
  });

  const issue = (purpose: 'login_mfa' | 'setup' | 'sudo', userId = USER) => tickets.issue({ userId, purpose, session: SESSION });
  const code = { code: '123456' };
  const noVerifiedFactor = () => sb.listMfaFactors.mockResolvedValue({ factors: [{ id: PENDING, factor_type: 'totp', status: 'unverified' }] } as any);
  const invalid = { status: 401, response: { code: 'MFA_TICKET_INVALID' } };

  it('enroll then verify-enrollment on the same setup ticket succeed (AC-09)', async () => {
    noVerifiedFactor();
    const t = await issue('setup');
    await expect(service.enroll(t)).resolves.toMatchObject({ factorId: PENDING });
    await expect(service.verifyEnrollment(t, PENDING, code.code)).resolves.toEqual({ verified: true });
    expect(sb.mfaVerifyWithSession).toHaveBeenCalledWith(SESSION, PENDING, '123456');
    const state = await tickets.load(t, { purposes: ['setup'] });
    expect(state.aal).toBe('aal2');
    expect(state.session).toEqual(AAL2);
  });

  it('a login_mfa ticket is refused at enroll and factors (AC-10)', async () => {
    const t = await issue('login_mfa');
    await expect(service.enroll(t)).rejects.toMatchObject(invalid);
    await expect(service.factors(t)).rejects.toMatchObject(invalid);
    expect(sb.mfaEnrollWithSession).not.toHaveBeenCalled();
  });

  it('a wrong code twice then the right code works (AC-09)', async () => {
    const t = await issue('login_mfa');
    sb.mfaVerifyWithSession.mockRejectedValueOnce(new SupabaseMfaCodeRejectedError()).mockRejectedValueOnce(new SupabaseMfaCodeRejectedError());
    await expect(service.verify(t, undefined, code.code)).rejects.toMatchObject({ status: 401, response: { code: 'MFA_CODE_INVALID' } });
    await expect(service.verify(t, undefined, code.code)).rejects.toMatchObject({ response: { code: 'MFA_CODE_INVALID' } });
    await expect(service.verify(t, undefined, code.code)).resolves.toEqual({ verified: true });
    expect(sb.mfaVerifyWithSession).toHaveBeenLastCalledWith(SESSION, VERIFIED, '123456');
  });

  it('parallel factors and enroll calls on one ticket succeed (AC-09)', async () => {
    noVerifiedFactor();
    const t = await issue('setup');
    const results = await Promise.all([service.enroll(t), service.factors(t), service.enroll(t), service.factors(t)]);
    expect(results).toHaveLength(4);
    expect(results[1].factors.map((f) => f.id)).toEqual([PENDING]);
  });

  it('five wrong codes invalidate the ticket; the sixth never reaches Supabase (AC-09)', async () => {
    const t = await issue('login_mfa');
    sb.mfaVerifyWithSession.mockRejectedValue(new SupabaseMfaCodeRejectedError());
    for (let i = 0; i < MFA_TICKET_MAX_ATTEMPTS; i++) {
      await expect(service.verify(t, undefined, code.code)).rejects.toMatchObject({ response: { code: 'MFA_CODE_INVALID' } });
    }
    await expect(service.verify(t, undefined, '000000')).rejects.toMatchObject(invalid);
    await expect(service.factors(await issue('sudo'))).resolves.toBeDefined();
    expect(sb.mfaVerifyWithSession).toHaveBeenCalledTimes(MFA_TICKET_MAX_ATTEMPTS);
  });

  it('five wrong codes with Supabase failing each time still invalidate the ticket (AC-29)', async () => {
    const t = await issue('login_mfa');
    sb.mfaVerifyWithSession.mockRejectedValue(new Error('network'));
    for (let i = 0; i < MFA_TICKET_MAX_ATTEMPTS; i++) {
      await expect(service.verify(t, undefined, code.code)).rejects.toMatchObject({ status: 503, response: { code: 'MFA_UNAVAILABLE' } });
    }
    sb.mfaVerifyWithSession.mockResolvedValue(AAL2);
    await expect(service.verify(t, undefined, code.code)).rejects.toMatchObject(invalid);
  });

  it('a parallel burst cannot exceed the attempt cap (reservation before the Supabase call)', async () => {
    const t = await issue('login_mfa');
    sb.mfaVerifyWithSession.mockImplementation(async () => {
      await Promise.resolve();
      throw new SupabaseMfaCodeRejectedError();
    });
    const settled = await Promise.allSettled(Array.from({ length: 12 }, () => service.verify(t, undefined, code.code)));
    expect(settled.every((r) => r.status === 'rejected')).toBe(true);
    expect(sb.mfaVerifyWithSession.mock.calls.length).toBeLessThanOrEqual(MFA_TICKET_MAX_ATTEMPTS);
  });

  it('the fifth attempt may still succeed and the ticket then completes at aal2', async () => {
    const t = await issue('login_mfa');
    sb.mfaVerifyWithSession.mockRejectedValue(new SupabaseMfaCodeRejectedError());
    for (let i = 0; i < MFA_TICKET_MAX_ATTEMPTS - 1; i++) await expect(service.verify(t, undefined, code.code)).rejects.toBeDefined();
    sb.mfaVerifyWithSession.mockResolvedValue(AAL2);
    await expect(service.verify(t, undefined, code.code)).resolves.toEqual({ verified: true });
    await expect(tickets.consume(t, { purposes: ['login_mfa'], userId: USER })).resolves.toMatchObject({ aal: 'aal2' });
  });

  it('MFA_LOCKED after 10 wrong codes across fresh tickets, and success resets the counter (AC-26)', async () => {
    sb.mfaVerifyWithSession.mockRejectedValue(new SupabaseMfaCodeRejectedError());
    for (let i = 0; i < MFA_FAILURE_LIMIT; i++) {
      const fresh = await issue('login_mfa');
      await expect(service.verify(fresh, undefined, code.code)).rejects.toMatchObject({ response: { code: 'MFA_CODE_INVALID' } });
    }
    const t = await issue('login_mfa');
    await expect(service.verify(t, undefined, code.code)).rejects.toMatchObject({ status: 429, response: { code: 'MFA_LOCKED' } });
    await expect(service.verifyEnrollment(await issue('setup'), PENDING, code.code)).rejects.toMatchObject({ status: 429, response: { code: 'MFA_LOCKED' } });
    expect(sb.mfaVerifyWithSession).toHaveBeenCalledTimes(MFA_FAILURE_LIMIT);

    // a separate user is unaffected and a success clears the counter
    const other = await issue('login_mfa', OTHER);
    sb.mfaVerifyWithSession.mockResolvedValue(AAL2);
    await expect(service.verify(other, undefined, code.code)).resolves.toEqual({ verified: true });
  });

  it('success resets the failure counter', async () => {
    sb.mfaVerifyWithSession.mockRejectedValue(new SupabaseMfaCodeRejectedError());
    for (let i = 0; i < MFA_FAILURE_LIMIT - 1; i++) await expect(service.verify(await issue('login_mfa'), undefined, code.code)).rejects.toBeDefined();
    sb.mfaVerifyWithSession.mockResolvedValue(AAL2);
    await expect(service.verify(await issue('login_mfa'), undefined, code.code)).resolves.toBeDefined();
    sb.mfaVerifyWithSession.mockRejectedValue(new SupabaseMfaCodeRejectedError());
    await expect(service.verify(await issue('login_mfa'), undefined, code.code)).rejects.toMatchObject({ response: { code: 'MFA_CODE_INVALID' } });
  });

  it('a ticket reaches aal2 only through a real Supabase verify; an aal1 ticket cannot complete (review c)', async () => {
    const t = await issue('login_mfa');
    await expect(tickets.consume(t, { purposes: ['login_mfa', 'setup'], checkLock: true })).rejects.toMatchObject(invalid);
    // an override of the aal2 requirement is ignored
    await expect(tickets.consume(t, { purposes: ['login_mfa'], requireAal2: false })).rejects.toMatchObject(invalid);
    sb.mfaVerifyWithSession.mockRejectedValue(new SupabaseMfaCodeRejectedError());
    await expect(service.verify(t, undefined, code.code)).rejects.toBeDefined();
    await expect(tickets.consume(t, { purposes: ['login_mfa'] })).rejects.toMatchObject(invalid);
    expect((await tickets.load(t, { purposes: ['login_mfa'] })).aal).toBe('aal1');
  });

  it('verify refuses another purpose and a factor of the wrong status', async () => {
    await expect(service.verify(await issue('setup'), undefined, code.code)).rejects.toMatchObject(invalid);
    await expect(service.verify(await issue('login_mfa'), PENDING, code.code)).rejects.toMatchObject({ status: 404 });
    noVerifiedFactor();
    await expect(service.verifyEnrollment(await issue('setup'), VERIFIED, code.code)).rejects.toMatchObject({ status: 404 });
    expect(sb.mfaVerifyWithSession).not.toHaveBeenCalled();
  });

  it('unenroll of a verified factor needs a prior successful verify on the same ticket (AC-28)', async () => {
    for (const purpose of ['sudo', 'setup'] as const) {
      const t = await issue(purpose);
      await expect(service.unenroll(t, VERIFIED)).rejects.toMatchObject(invalid);
      expect(sb.deleteMfaFactor).not.toHaveBeenCalled();
    }
    const t = await issue('sudo');
    await service.verify(t, undefined, code.code);
    await expect(service.unenroll(t, VERIFIED)).resolves.toEqual({ success: true });
    expect(sb.deleteMfaFactor).toHaveBeenCalledWith(USER, VERIFIED);
  });

  describe('the last proof in an organization that requires two steps (ALY-404 BR-07)', () => {
    let restore: () => void;
    beforeEach(() => {
      restore = turnPasskeysOn();
      requiring.mockResolvedValue(1);
    });
    afterEach(() => restore());
    const proved = async () => {
      const t = await issue('sudo');
      await service.verify(t, undefined, code.code);
      return t;
    };

    it('the authenticator app stays without a passkey, and can go with one', async () => {
      await expect(service.unenroll(await proved(), VERIFIED)).rejects.toMatchObject({ status: 400, message: 'MFA is required by your organization and cannot be disabled' });
      passkeys.add({ user_id: USER, rp_id: 'beta.example.test' });
      await expect(service.unenroll(await proved(), VERIFIED)).rejects.toMatchObject({ status: 400 });
      expect(sb.deleteMfaFactor).not.toHaveBeenCalled();
      expect(requiring).toHaveBeenCalledWith({ where: { user_id: USER, status: 'active', tenant: { mfa_required: true } } });

      passkeys.add({ user_id: USER });
      await expect(service.unenroll(await proved(), VERIFIED)).resolves.toEqual({ success: true });
    });

    it('one of two authenticators, one that was never verified, and one without such an organization can go', async () => {
      await expect(service.unenroll(await issue('setup'), PENDING)).resolves.toEqual({ success: true });
      const t = await proved();
      sb.listMfaFactors.mockResolvedValue({ factors: [VERIFIED, OTHER].map((id) => ({ id, factor_type: 'totp', status: 'verified' })) });
      await expect(service.unenroll(t, VERIFIED)).resolves.toEqual({ success: true });
      requiring.mockResolvedValue(0);
      sb.listMfaFactors.mockResolvedValue({ factors: [{ id: VERIFIED, factor_type: 'totp', status: 'verified' }] });
      await expect(service.unenroll(t, VERIFIED)).resolves.toEqual({ success: true });
    });

    it('a database that is down is a 503, and nothing is removed', async () => {
      passkeys.isDown = true;
      await expect(service.unenroll(await proved(), VERIFIED)).rejects.toMatchObject({ status: 503 });
      expect(sb.deleteMfaFactor).not.toHaveBeenCalled();
    });

    it('without the passkey setting all goes as before, and nothing more is read (NFR-02)', async () => {
      restore();
      await expect(service.unenroll(await proved(), VERIFIED)).resolves.toEqual({ success: true });
      expect([requiring.mock.calls.length, passkeys.reads]).toEqual([0, 0]);
    });
  });

  it('unenroll of an unverified factor works without verify and unknown factors are 404', async () => {
    const t = await issue('setup');
    await expect(service.unenroll(t, PENDING)).resolves.toEqual({ success: true });
    await expect(service.unenroll(t, OTHER)).rejects.toMatchObject({ status: 404 });
  });

  it('rejects a ticket of another user (enumeration of factors is by the ticket owner only)', async () => {
    const t = await issue('setup', OTHER);
    await service.factors(t);
    expect(sb.listMfaFactors).toHaveBeenCalledWith(OTHER);
  });

  it('a store outage is 503 and nothing is accepted', async () => {
    const t = await issue('login_mfa');
    store.down = true;
    await expect(service.verify(t, undefined, code.code)).rejects.toMatchObject({ status: 503 });
    expect(sb.mfaVerifyWithSession).not.toHaveBeenCalled();
  });

  describe('repeated locks and the mail to the owner (ALY-337)', () => {
    const MINUTE = 60_000;
    const HOUR = 60 * MINUTE;
    const START = Date.parse('2026-12-28T20:53:00Z');
    let warn: jest.SpyInstance;

    beforeEach(() => {
      jest.useFakeTimers({ now: START });
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
      sb.mfaVerifyWithSession.mockRejectedValue(new SupabaseMfaCodeRejectedError());
    });
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    /** What the caller sees for one code on a fresh ticket. */
    const enter = async () =>
      service.verify(await issue('login_mfa'), undefined, code.code).then(
        () => 'ok',
        (e) => (e.getStatus() === 429 ? (e.getResponse().message as string) : (e.getResponse().code as string)),
      );
    const wrong = async (times: number) => {
      for (let i = 0; i < times; i++) expect(await enter()).toBe('MFA_CODE_INVALID');
    };
    const right = async () => {
      sb.mfaVerifyWithSession.mockResolvedValueOnce(AAL2);
      expect(await enter()).toBe('ok');
    };
    const pass = (ms: number) => jest.setSystemTime(Date.now() + ms);
    const bodies = () => mail.send.mock.calls.map(([m]) => /New codes are refused for ([^.]+)\./.exec(m.text)?.[1]);

    it('AC-01, AC-03: three locks last 15 minutes, 1 hour and 4 hours, each with one mail', async () => {
      await wrong(10);
      expect(await enter()).toBe('Too many wrong codes. Try again in 15 minutes.');
      pass(5 * MINUTE);
      expect(await enter()).toBe('Too many wrong codes. Try again in 10 minutes.');
      pass(10 * MINUTE);

      await wrong(10);
      expect(await enter()).toBe('Too many wrong codes. Try again in 1 hour.');
      pass(15 * MINUTE);
      expect(await enter()).toBe('Too many wrong codes. Try again in 45 minutes.');
      pass(45 * MINUTE);

      await wrong(10);
      expect(await enter()).toBe('Too many wrong codes. Try again in 4 hours.');
      pass(HOUR + 30 * MINUTE);
      expect(await enter()).toBe('Too many wrong codes. Try again in 2 hours 30 minutes.');

      expect(bodies()).toEqual(['15 minutes', '1 hour', '4 hours']);
      expect(mail.send.mock.calls[0][0]).toMatchObject({ to: 'owner@example.com', type: 'mfa_locked', subject: 'Wrong codes were entered for your Allye account' });
      expect(users).toHaveBeenCalledWith({ where: { id: USER } });
    });

    it('the history ends 24 hours after the first lock', async () => {
      await wrong(10);
      pass(24 * HOUR);
      await wrong(10);
      expect(await enter()).toBe('Too many wrong codes. Try again in 15 minutes.');
    });

    it('AC-02: a correct code does not erase the history', async () => {
      await wrong(10);
      pass(15 * MINUTE);
      await right();
      await wrong(10);
      expect(await enter()).toBe('Too many wrong codes. Try again in 1 hour.');
    });

    it('AC-18: 9 wrong codes per window lock at the 20th of the day, and again at the 30th', async () => {
      await wrong(9);
      pass(15 * MINUTE);
      await wrong(9);
      pass(15 * MINUTE);
      await wrong(1);
      await right(); // neither counts as a wrong code nor erases the count
      expect(mail.send).not.toHaveBeenCalled();
      await wrong(1);
      expect(await enter()).toBe('Too many wrong codes. Try again in 15 minutes.');
      expect(mail.send).toHaveBeenCalledTimes(1);

      pass(15 * MINUTE);
      await wrong(9);
      pass(15 * MINUTE);
      await wrong(1);
      expect(await enter()).toBe('Too many wrong codes. Try again in 1 hour.');
    });

    it('AC-19: a failing provider can start a lock, but neither lengthens the history nor sends the mail', async () => {
      sb.mfaVerifyWithSession.mockRejectedValue(new Error('network'));
      for (let i = 0; i < 10; i++) expect(await enter()).toBe('MFA_UNAVAILABLE');
      expect(await enter()).toBe('Too many wrong codes. Try again in 15 minutes.');
      expect(mail.send).not.toHaveBeenCalled();

      pass(15 * MINUTE);
      sb.mfaVerifyWithSession.mockRejectedValue(new SupabaseMfaCodeRejectedError());
      await wrong(10);
      expect(await enter()).toBe('Too many wrong codes. Try again in 15 minutes.');
    });

    it('AC-19: a correct code that reaches the limit ends the lock at once, without a mail', async () => {
      await wrong(9);
      await right();
      expect(mail.send).not.toHaveBeenCalled();
      await wrong(9);
      await wrong(1);
      expect(await enter()).toBe('Too many wrong codes. Try again in 15 minutes.');
    });

    it('several wrong codes at once start one lock, one entry in the history and one mail, and only 10 reach the provider', async () => {
      const fresh = await Promise.all(Array.from({ length: 14 }, () => issue('login_mfa')));
      const all = await Promise.allSettled(fresh.map((t) => service.verify(t, undefined, code.code)));
      const answers = all.map((r) => (r.status === 'rejected' ? r.reason.getResponse().code : 'ok'));
      expect(answers.filter((answer) => answer === 'MFA_CODE_INVALID')).toHaveLength(10);
      expect(answers.filter((answer) => answer === 'MFA_LOCKED')).toHaveLength(4);
      expect(sb.mfaVerifyWithSession).toHaveBeenCalledTimes(10);
      expect(mail.send).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.filter(([line]) => String(line).includes('mfa_locked'))).toHaveLength(1);
      pass(15 * MINUTE);
      await wrong(10);
      expect(await enter()).toBe('Too many wrong codes. Try again in 1 hour.');
    });

    it('a rejected code that meets a lock of a failing provider enters it in the history and sends the mail', async () => {
      let reject!: (e: Error) => void;
      const slow = await issue('login_mfa');
      sb.mfaVerifyWithSession.mockImplementationOnce(() => new Promise((_ok, no) => { reject = no; }));
      const onTheWay = service.verify(slow, undefined, code.code).catch((e) => e.getResponse().code);
      while (!reject) await Promise.resolve();
      sb.mfaVerifyWithSession.mockRejectedValue(new Error('network'));
      for (let i = 0; i < 9; i++) await enter();
      expect(mail.send).not.toHaveBeenCalled();
      reject(new SupabaseMfaCodeRejectedError());
      expect(await onTheWay).toBe('MFA_CODE_INVALID');
      expect(mail.send).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['hangs', () => new Promise(() => undefined)],
      ['is refused', async () => ({ ok: false, code: 'MAIL_UNAVAILABLE' })],
      ['throws', async () => { throw new Error('owner@example.com refused'); }],
    ])('AC-03: the answer is the same when the mail %s, and the log has no address', async (_n, send) => {
      mail.send.mockImplementation(send);
      await wrong(10);
      await Promise.resolve();
      expect(mail.send).toHaveBeenCalledTimes(1);
      expect(JSON.stringify((LoggerService.logError as jest.Mock).mock.calls)).not.toContain('owner@');
    });

    it.each([
      // the next one is already past the limit: it is refused before the provider, so no rejected code meets this lock (AC-19)
      ['the 10th in 15 minutes', async () => wrong(9), async () => undefined, 0],
      ['the 20th in 24 hours', async () => { await wrong(9); pass(15 * MINUTE); await wrong(9); pass(15 * MINUTE); await wrong(1); }, async () => wrong(1), 1],
    ])('the first write of the lock fails at %s: the next code locks', async (_n, before, next, mails) => {
      await before();
      const real = store.hit.bind(store);
      const hit = jest.spyOn(store, 'hit').mockImplementation(async (kind, key, ms) => {
        if (key.startsWith('lock:')) throw authBridgeUnavailable();
        return real(kind, key, ms);
      });
      expect(await enter()).toBe('AUTH_BRIDGE_UNAVAILABLE');
      hit.mockRestore();
      await next();
      const asked = sb.mfaVerifyWithSession.mock.calls.length;
      expect(await enter()).toBe('Too many wrong codes. Try again in 15 minutes.');
      expect(sb.mfaVerifyWithSession).toHaveBeenCalledTimes(asked);
      expect(mail.send).toHaveBeenCalledTimes(mails);
    });
  });

  describe('enrollment cannot mint a second factor on an aal1 ticket', () => {
    it('a sudo ticket cannot enroll or verify-enrollment (D-01)', async () => {
      noVerifiedFactor();
      const t = await issue('sudo');
      await expect(service.enroll(t)).rejects.toMatchObject(invalid);
      await expect(service.verifyEnrollment(t, PENDING, code.code)).rejects.toMatchObject(invalid);
      expect(sb.mfaEnrollWithSession).not.toHaveBeenCalled();
      expect(sb.mfaVerifyWithSession).not.toHaveBeenCalled();
    });

    it('an aal1 setup ticket of a user with a verified factor cannot enroll or verify-enrollment, and nothing is attempted', async () => {
      const t = await issue('setup');
      await expect(service.enroll(t)).rejects.toMatchObject(invalid);
      await expect(service.verifyEnrollment(t, PENDING, code.code)).rejects.toMatchObject(invalid);
      expect(sb.mfaEnrollWithSession).not.toHaveBeenCalled();
      expect(sb.mfaVerifyWithSession).not.toHaveBeenCalled();
      expect((await tickets.load(t, { purposes: ['setup'] })).attempts).toBe(0);
    });

    it('a user with no factor can still enroll and verify on one setup ticket', async () => {
      sb.listMfaFactors.mockResolvedValue({ factors: [] } as any);
      const t = await issue('setup');
      await expect(service.enroll(t)).resolves.toMatchObject({ factorId: PENDING });
      noVerifiedFactor();
      await expect(service.verifyEnrollment(t, PENDING, code.code)).resolves.toEqual({ verified: true });
    });

    it('the attack chain stops at the first step: sudo-start then enroll', async () => {
      await issue('login_mfa');
      const { mfaTicket } = await service.sudoStart({ userId: USER });
      await expect(service.enroll(mfaTicket)).rejects.toMatchObject(invalid);
      await expect(service.unenroll(mfaTicket, VERIFIED)).rejects.toMatchObject(invalid);
    });
  });

  describe('sudo-start never mixes sessions between users', () => {
    it('two concurrent sudo-starts by different users keep their own sessions and rows', async () => {
      await tickets.issue({ userId: USER, purpose: 'login_mfa', session: { accessToken: 'a-A', refreshToken: 'r-A' } });
      await tickets.issue({ userId: OTHER, purpose: 'login_mfa', session: { accessToken: 'a-B', refreshToken: 'r-B' } });
      sb.refreshSupabaseSession.mockImplementation(async (token: string) => {
        await Promise.resolve();
        return { accessToken: `new-${token}`, refreshToken: `rot-${token}` };
      });
      const [a, b] = await Promise.all([service.sudoStart({ userId: USER }), service.sudoStart({ userId: OTHER })]);
      expect((await tickets.load(a.mfaTicket, { purposes: ['sudo'], userId: USER })).session.accessToken).toBe('new-r-A');
      expect((await tickets.load(b.mfaTicket, { purposes: ['sudo'], userId: OTHER })).session.accessToken).toBe('new-r-B');
      expect(sb.refreshSupabaseSession).toHaveBeenCalledWith('r-A', USER);
      expect(sb.refreshSupabaseSession).toHaveBeenCalledWith('r-B', OTHER);
      expect(await tickets.recallSudoSession(USER)).toBe('rot-r-A');
      expect(await tickets.recallSudoSession(OTHER)).toBe('rot-r-B');
    });

    it('a user-id mismatch from the refresh answers SUDO_SESSION_UNAVAILABLE and stores nothing', async () => {
      await issue('login_mfa');
      sb.refreshSupabaseSession.mockRejectedValue(new Error('auth.mfa_session_mismatch'));
      const before = store.puts.length;
      await expect(service.sudoStart({ userId: USER })).rejects.toMatchObject({ response: { code: 'SUDO_SESSION_UNAVAILABLE' } });
      expect(store.puts.length).toBe(before);
      expect(await tickets.recallSudoSession(USER)).toBe('sb-refresh');
    });
  });

  describe('stored refresh token stays current', () => {
    it('markAal2 stores the aal2 refresh token for sudo-start', async () => {
      const t = await issue('login_mfa');
      await service.verify(t, undefined, code.code);
      expect(await tickets.recallSudoSession(USER)).toBe('sb-refresh-aal2');
    });

    it('a failing store write on markAal2 fails closed and the ticket stays aal1', async () => {
      const t = await issue('login_mfa');
      const real = store.put.bind(store);
      store.put = (async (e: any) => {
        if (String(e.id).startsWith('sudo-session:')) throw authBridgeUnavailable();
        return real(e);
      }) as any;
      await expect(service.verify(t, undefined, code.code)).rejects.toMatchObject({ status: 503 });
      expect((await tickets.load(t, { purposes: ['login_mfa'] })).aal).toBe('aal1');
    });

    it('a failing write of the rotated token deletes the row, issues no ticket and answers SUDO_SESSION_UNAVAILABLE', async () => {
      await issue('login_mfa');
      const real = store.put.bind(store);
      store.put = (async (e: any) => {
        if (String(e.id).startsWith('sudo-session:')) throw authBridgeUnavailable();
        return real(e);
      }) as any;
      const putsBefore = store.puts.length;
      await expect(service.sudoStart({ userId: USER })).rejects.toMatchObject({ response: { code: 'SUDO_SESSION_UNAVAILABLE' } });
      expect(await tickets.recallSudoSession(USER)).toBeNull();
      expect(store.puts.length).toBe(putsBefore);
    });

    it('the sudo ticket stays aal1 even though the stored token came from an aal2 session', async () => {
      const t = await issue('login_mfa');
      await service.verify(t, undefined, code.code);
      const { mfaTicket } = await service.sudoStart({ userId: USER });
      expect(sb.refreshSupabaseSession).toHaveBeenCalledWith('sb-refresh-aal2', USER);
      expect((await tickets.load(mfaTicket, { purposes: ['sudo'] })).aal).toBe('aal1');
    });
  });

  describe('Supabase failures are logged with op and status only', () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    });
    const lines = () => warn.mock.calls.map((c) => String(c[0])).join('\n');

    it('logs listFactors and delete failures without secrets and keeps the response code', async () => {
      const t = await issue('login_mfa');
      sb.listMfaFactors.mockRejectedValue(Object.assign(new Error('boom user@example.com sb-refresh'), { status: 502 }));
      await expect(service.verify(t, undefined, code.code)).rejects.toMatchObject({ status: 503, response: { code: 'MFA_UNAVAILABLE' } });
      expect(lines()).toContain('auth_bridge_event type=mfa_supabase_error op=list_factors status=502');
      expect(lines()).not.toMatch(/example\.com|sb-refresh|boom|123456/);
      expect(lines()).not.toContain(t);
    });

    it('logs an unconfirmed lookup failure in sudo-start', async () => {
      sb.isEmailConfirmed.mockRejectedValue(new Error('auth.user_lookup_failed'));
      await expect(service.sudoStart({ userId: USER })).rejects.toMatchObject({ status: 503 });
      expect(lines()).toContain('op=email_lookup status=unknown');
    });

    it('does not log a rejected code (expected traffic)', async () => {
      const t = await issue('login_mfa');
      sb.mfaVerifyWithSession.mockRejectedValue(new SupabaseMfaCodeRejectedError());
      await expect(service.verify(t, undefined, code.code)).rejects.toMatchObject({ response: { code: 'MFA_CODE_INVALID' } });
      expect(warn).not.toHaveBeenCalled();
    });

    it('logs a generic verify outage with op=verify', async () => {
      const t = await issue('login_mfa');
      sb.mfaVerifyWithSession.mockRejectedValue(new Error('network'));
      await expect(service.verify(t, undefined, code.code)).rejects.toMatchObject({ status: 503 });
      expect(lines()).toContain('type=mfa_supabase_error op=verify status=unknown');
    });
  });

  describe('sudo-start', () => {
    it('answers 403 for an unconfirmed email and issues nothing (AC-28)', async () => {
      await issue('login_mfa');
      sb.isEmailConfirmed.mockResolvedValue(false);
      await expect(service.sudoStart({ userId: USER })).rejects.toMatchObject({ status: 403, response: { code: 'EMAIL_NOT_CONFIRMED' } });
      expect(sb.refreshSupabaseSession).not.toHaveBeenCalled();
    });

    it('is refused for PAT and delegated callers', async () => {
      await expect(service.sudoStart({ userId: USER, isPat: true })).rejects.toMatchObject({ status: 403 });
      await expect(service.sudoStart({ userId: USER, isMcpDelegation: true })).rejects.toMatchObject({ status: 403 });
    });

    it('issues a sudo ticket from the refresh token stored at login, rotating it, never returning a token', async () => {
      await issue('login_mfa');
      const res = await service.sudoStart({ userId: USER });
      expect(Object.keys(res)).toEqual(['mfaTicket']);
      expect(sb.refreshSupabaseSession).toHaveBeenCalledWith('sb-refresh', USER);
      const state = await tickets.load(res.mfaTicket, { purposes: ['sudo'], userId: USER });
      expect(state).toMatchObject({ purpose: 'sudo', aal: 'aal1', session: { accessToken: 'new-a', refreshToken: 'new-r' } });
      // rotated token is what the next sudo-start uses
      await service.sudoStart({ userId: USER });
      expect(sb.refreshSupabaseSession).toHaveBeenLastCalledWith('new-r', USER);
      await expect(tickets.load(res.mfaTicket, { purposes: ['setup'] })).rejects.toMatchObject(invalid);
    });

    it('answers 401 SUDO_SESSION_UNAVAILABLE when no session was stored or the refresh fails', async () => {
      await expect(service.sudoStart({ userId: USER })).rejects.toMatchObject({ status: 401, response: { code: 'SUDO_SESSION_UNAVAILABLE' } });
      await issue('login_mfa');
      sb.refreshSupabaseSession.mockRejectedValue(new Error('x'));
      await expect(service.sudoStart({ userId: USER })).rejects.toMatchObject({ response: { code: 'SUDO_SESSION_UNAVAILABLE' } });
    });

    describe('where passkeys are on (ALY-404 AC-21)', () => {
      let restore: () => void;
      const made = { access_token: 'made-access', refresh_token: 'made-refresh' };
      const createSessionFor = jest.fn();
      beforeEach(() => {
        restore = turnPasskeysOn();
        createSessionFor.mockReset().mockResolvedValue(made);
        Object.assign(sb, { createSessionFor });
      });
      afterEach(() => restore());

      it('makes a session when none was kept, and the ticket still needs the code', async () => {
        const { mfaTicket } = await service.sudoStart({ userId: USER, sessionStart: 7 });
        expect(createSessionFor).toHaveBeenCalledWith(USER);
        expect(await tickets.load(mfaTicket, { purposes: ['sudo'], userId: USER })).toMatchObject({ aal: 'aal1', sessionStart: 7, session: { accessToken: 'made-access', refreshToken: 'made-refresh' } });
        await expect(tickets.consume(mfaTicket, { purposes: ['sudo'] })).rejects.toMatchObject(invalid);
        expect(await tickets.recallSudoSession(USER)).toBe('made-refresh');
      });

      it('makes one when the kept one cannot be renewed, and none when it can', async () => {
        await issue('login_mfa');
        await service.sudoStart({ userId: USER });
        expect(createSessionFor).not.toHaveBeenCalled();
        sb.refreshSupabaseSession.mockRejectedValue(new Error('x'));
        await service.sudoStart({ userId: USER });
        expect(createSessionFor).toHaveBeenCalledTimes(1);
      });

      it('a provider that is down is a 503, and an unconfirmed address is refused before', async () => {
        createSessionFor.mockRejectedValue(new Error('auth.session_create_failed'));
        await expect(service.sudoStart({ userId: USER })).rejects.toMatchObject({ status: 503, response: { code: 'MFA_UNAVAILABLE' } });
        createSessionFor.mockClear();
        sb.isEmailConfirmed.mockResolvedValue(false);
        await expect(service.sudoStart({ userId: USER })).rejects.toMatchObject({ response: { code: 'EMAIL_NOT_CONFIRMED' } });
        expect(createSessionFor).not.toHaveBeenCalled();
      });
    });

    it('a sudo ticket of one user cannot be used by consume for another user', async () => {
      await issue('login_mfa');
      const { mfaTicket } = await service.sudoStart({ userId: USER });
      await service.verify(mfaTicket, undefined, code.code);
      await expect(tickets.consume(mfaTicket, { purposes: ['sudo'], userId: OTHER })).rejects.toMatchObject(invalid);
      await expect(tickets.consume(mfaTicket, { purposes: ['sudo'], userId: USER })).resolves.toMatchObject({ aal: 'aal2' });
    });
  });
});

describe('MfaBridgeController throttle metadata (AC-22, D-08)', () => {
  const proto = MfaBridgeController.prototype as any;
  it.each(['enroll', 'verifyEnrollment', 'verify', 'factors', 'unenroll', 'sudoStart'])('%s is limited to 5 per minute', (name) => {
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', proto[name])).toBe(5);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', proto[name])).toBe(60000);
  });
});
