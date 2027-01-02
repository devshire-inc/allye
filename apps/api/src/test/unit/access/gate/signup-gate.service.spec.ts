import { captureLogs, type LogCapture } from '../auth-bridge/fake-gotrue.js';
import { IP, LIMITS, OPEN, buildSignup, refusal, type Signup } from './signup.harness.js';

const DAY = 24 * 60 * 60 * 1000;
const LIMITED = [429, 'SIGNUP_LIMITED'];

describe('SignupGateService (ALY-377)', () => {
  let logs: LogCapture;
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'], now: new Date('2027-01-01T12:00:00Z') });
    logs = captureLogs();
  });
  afterEach(() => {
    logs.restore();
    jest.useRealTimers();
  });

  const events = (name: string) => logs.calls().filter((c) => c.channel.startsWith('LoggerService.') && c.args[0] === name).map((c) => [c.channel.slice('LoggerService.'.length), (c.args[1] as { data: object }).data]);
  /** A whole new account as far as the gate sees it. */
  async function join(h: Signup, email: string, ip = IP, way: 'code' | 'google' | 'github' = 'code') {
    await h.gate.check(email, ip);
    const created = (await h.prisma.$transaction((tx) => h.gate.claim(tx as never, email, ip, way))) as () => Promise<void>;
    h.people.push({ id: `id-${h.people.length}`, email, status: 'active' });
    await created();
  }
  const addressOf = (i: number) => `198.51.100.${i}`;

  describe('who is accepted', () => {
    it('closed: 403 for everybody, before anything is read (AC-07, BR-01)', async () => {
      const h = buildSignup({ settings: { open: false, limits: null }, people: [{ id: 'a', email: 'ana@corp.test', status: 'active' }] });
      for (const email of ['new@corp.test', 'ana@corp.test', 'x@mailinator.com']) expect(await refusal(h.gate.check(email, IP))).toEqual([403, 'SIGNUP_CLOSED']);
      expect(h.tables.client.user.findFirst).not.toHaveBeenCalled();
      expect(await refusal(h.prisma.$transaction((tx) => h.gate.claim(tx as never, 'new@corp.test', IP, 'code')))).toEqual([403, 'SIGNUP_CLOSED']);
    });

    it.each(['x@mailinator.com', 'x@eu.mailinator.com', 'not an address', 'x@localhost'])('%s is not accepted (AC-07)', async (email) => {
      expect(await refusal(buildSignup().gate.check(email, IP))).toEqual([403, 'SIGNUP_EMAIL_NOT_ACCEPTED']);
    });

    it('answers the normalized address', async () => {
      expect(await buildSignup().gate.check(' New.Person+x@Corp.test ', IP)).toMatchObject({ email: 'new.person+x@corp.test' });
    });

    it.each([
      ['ana@gmail.com', 'a.n.a+x@gmail.com'],
      ['ana@gmail.com', 'ana@googlemail.com'],
      ['a.na@googlemail.com', 'ana+y@gmail.com'],
      ['ana@corp.test', 'ana+x@corp.test'],
      ['ana+first@corp.test', 'ana@corp.test'],
    ])('with an account for %s, %s gets no second one (AC-17)', async (first, second) => {
      for (const status of ['active', 'invited', 'inactive']) {
        const h = buildSignup({ people: [{ id: 'a', email: first, status }] });
        expect(await refusal(h.gate.check(second, IP))).toEqual([409, 'SIGNUP_MAILBOX_IN_USE']);
        expect(await refusal(h.prisma.$transaction((tx) => h.gate.claim(tx as never, second, IP, 'code')))).toEqual([409, 'SIGNUP_MAILBOX_IN_USE']);
      }
    });

    it('the same address in other capitals has an account; a deleted account holds nothing', async () => {
      expect(await refusal(buildSignup({ people: [{ id: 'a', email: 'Ana@Corp.test', status: 'active' }] }).gate.check('ana@corp.test', IP))).toEqual([409, 'ACCESS_ALREADY_REDEEMED']);
      await expect(buildSignup({ people: [{ id: 'a', email: 'ana@corp.test', status: 'deleted' }] }).gate.check('ana@corp.test', IP)).resolves.toBeDefined();
    });
  });

  describe('limits of 24 hours (AC-06)', () => {
    it('one network address, whatever the way; another one goes on, and after a day this one too', async () => {
      const h = buildSignup();
      await join(h, 'a@one.test', IP, 'code');
      await join(h, 'b@two.test', IP, 'google');
      await join(h, 'c@three.test', IP, 'github');
      expect(await refusal(h.gate.check('d@four.test', IP))).toEqual(LIMITED);
      expect(await refusal(h.gate.check('d@four.test', `::ffff:${IP}`))).toEqual(LIMITED);
      await expect(h.gate.check('d@four.test', '203.0.113.8')).resolves.toBeDefined();
      jest.setSystemTime(Date.now() + DAY);
      await expect(h.gate.check('d@four.test', IP)).resolves.toBeDefined();
    });

    it('an IPv6 /64 counts as one address, and a /48 has its own limit', async () => {
      const h = buildSignup();
      for (let i = 0; i < 3; i += 1) await join(h, `a@a${i}.test`, `2001:db8:1:1::${i + 1}`);
      expect(await refusal(h.gate.check('n@n.test', '2001:db8:1:1:ffff::1'))).toEqual(LIMITED);
      for (let i = 0; i < 2; i += 1) await join(h, `b@b${i}.test`, `2001:db8:1:2::${i + 1}`);
      expect(await refusal(h.gate.check('n@n.test', '2001:db8:1:3::1'))).toEqual(LIMITED);
      await expect(h.gate.check('n@n.test', '2001:db8:2::1')).resolves.toBeDefined();
    });

    it('one company domain, but not a large free provider', async () => {
      const h = buildSignup();
      for (let i = 0; i < LIMITS.domain; i += 1) await join(h, `p${i}@corp.test`, addressOf(i));
      expect(await refusal(h.gate.check('next@corp.test', addressOf(99)))).toEqual(LIMITED);
      for (let i = 0; i < LIMITS.domain + 2; i += 1) await join(h, `free${i}@gmail.com`, addressOf(100 + i));
    });

    it('all together, with one alert however many follow', async () => {
      const h = buildSignup({ settings: { open: true, limits: { ...LIMITS, total: 2 } } });
      await join(h, 'a@one.test', addressOf(1));
      expect(events('signup.daily_limit_reached')).toEqual([]);
      await join(h, 'b@two.test', addressOf(2));
      for (let i = 3; i < 6; i += 1) expect(await refusal(h.gate.check(`c${i}@x${i}.test`, addressOf(i)))).toEqual(LIMITED);
      expect(events('signup.daily_limit_reached')).toEqual([['logError', { event: 'signup.daily_limit_reached' }]]);
    });

    it('zero lets nobody in, and alerts', async () => {
      const h = buildSignup({ settings: { open: true, limits: { ...LIMITS, total: 0 } } });
      expect(await refusal(h.gate.check('a@one.test', IP))).toEqual(LIMITED);
      expect(events('signup.daily_limit_reached')).toHaveLength(1);
    });

    it('the last place goes to one of two people who finish together (AC-08)', async () => {
      const h = buildSignup({ settings: { open: true, limits: { ...LIMITS, total: 1 } } });
      for (const email of ['a@one.test', 'b@two.test']) await h.gate.check(email, IP);
      const results = await Promise.allSettled(['a@one.test', 'b@two.test'].map((email) => h.prisma.$transaction((tx) => h.gate.claim(tx as never, email, IP, 'code'))));
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
    });

    it('a refused or failed account takes no place', async () => {
      const h = buildSignup();
      for (let i = 0; i < 5; i += 1) {
        await expect(h.prisma.$transaction(async (tx) => (await h.gate.claim(tx as never, `a${i}@one.test`, IP, 'code'), Promise.reject(new Error('later step'))))).rejects.toThrow('later step');
      }
      await expect(h.gate.check('a@one.test', IP)).resolves.toBeDefined();
    });

    it('a self-hosted server has none (AC-14)', async () => {
      const h = buildSignup({ settings: { open: true, limits: null } });
      for (let i = 0; i < 10; i += 1) await join(h, `p${i}@corp.test`);
      expect([...h.store.rows.keys()].filter((key) => key.includes('signup:'))).toEqual([]);
    });

    it('a store that does not answer lets nobody in', async () => {
      const h = buildSignup();
      h.store.count = () => Promise.reject(new Error('down'));
      await expect(h.gate.check('a@one.test', IP)).rejects.toThrow('down');
    });
  });

  describe('the intent', () => {
    it('holds only what it got, works once and for 15 minutes', async () => {
      const h = buildSignup();
      const answer = await h.gate.openIntent({ email: 'ana@corp.test' });
      expect(answer).toEqual({ outcome: 'terms_required', intent: expect.stringMatching(/^[\w-]{43}$/), email: 'ana@corp.test', name: 'ana', termsVersion: expect.any(String), privacyVersion: expect.any(String) });
      const [row] = [...h.store.rows.values()];
      expect(row).toMatchObject({ kind: 'social_intent', userId: null, payload: { email: 'ana@corp.test' } });
      expect(Object.keys(row.payload as object)).toEqual(['email']);
      expect(row.id).not.toContain(answer.intent);
      jest.setSystemTime(Date.now() + 5000);
      expect(await h.gate.takeIntent(answer.intent)).toEqual({ intent: { email: 'ana@corp.test' }, provedAt: Date.parse('2027-01-01T12:00:00Z') / 1000 });
      expect(await refusal(h.gate.takeIntent(answer.intent))).toEqual([400, 'INTENT_EXPIRED']);

      const late = await h.gate.openIntent({ email: 'ana@corp.test' });
      jest.setSystemTime(Date.now() + 15 * 60_000);
      expect(await refusal(h.gate.takeIntent(late.intent))).toEqual([400, 'INTENT_EXPIRED']);
    });
  });

  describe('one finish at a time for a mailbox', () => {
    it('refuses the second one of any spelling, not another mailbox, and is free afterwards, also after a failure', async () => {
      const h = buildSignup();
      await h.gate.exclusively('ana@gmail.com', async () => {
        expect(await refusal(h.gate.exclusively('a.na+x@googlemail.com', async () => 1))).toEqual([400, 'INTENT_EXPIRED']);
        expect(await h.gate.exclusively('ben@gmail.com', async () => 2)).toBe(2);
      });
      await expect(h.gate.exclusively('ana@gmail.com', () => Promise.reject(new Error('x')))).rejects.toThrow('x');
      expect(await h.gate.exclusively('ana@gmail.com', async () => 3)).toBe(3);
    });

    it('one that took too long does not write its account any more', async () => {
      const h = buildSignup();
      const slow = h.gate.exclusively('ana@corp.test', async (assertInTime) => {
        assertInTime();
        jest.setSystemTime(Date.now() + 60_001);
        assertInTime();
      });
      expect(await refusal(slow)).toEqual([400, 'INTENT_EXPIRED']);
    });
  });

  it('logs reasons only, and stores no address in a readable form', async () => {
    const h = buildSignup({ people: [{ id: 'a', email: 'ana@gmail.com', status: 'active' }] });
    await join(h, 'new@corp.test', IP, 'github');
    await refusal(h.gate.check('a.na@gmail.com', IP));
    await refusal(h.gate.check('x@mailinator.com', IP));
    await refusal(h.gateWith({ ...OPEN, limits: { ...LIMITS, address: 1 } }).check('z@z.test', IP));
    expect(events('signup.created')).toEqual([['logInfo', { event: 'signup.created', way: 'github' }]]);
    expect(events('signup.refused').map(([, data]) => (data as { reason: string }).reason)).toEqual(['mailbox_in_use', 'email_not_accepted', 'limit_address']);
    expect(logs.text()).not.toMatch(/corp\.test|gmail|mailinator|203\.0\.113/);
    // the fake store keeps the input of its hash in hex
    for (const key of h.store.rows.keys()) expect(key).not.toMatch(/corp|203\.0/);
  });
});
