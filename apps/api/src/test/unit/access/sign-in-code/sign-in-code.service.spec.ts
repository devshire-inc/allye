import { createHash } from 'node:crypto';
import { authBridgeUnavailable } from '../../../../access/auth-bridge/auth-bridge.types.js';
import { ChallengeService, type ChallengeSettings } from '../../../../access/challenge/challenge.service.js';
import { KnownDeviceService } from '../../../../access/sign-in-code/known-device.service.js';
import { SignInCodeService } from '../../../../access/sign-in-code/sign-in-code.service.js';
import { MemoryBridgeStore, captureLogs, type LogCapture } from '../auth-bridge/fake-gotrue.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const OWNER = { id: '11111111-1111-4111-8111-111111111111', email: 'Ana.Owner@example.test', status: 'active', sessions_valid_from: null as Date | null };
const OTHER = { id: '22222222-2222-4222-8222-222222222222', email: 'other@example.test', status: 'active', sessions_valid_from: null as Date | null };
const IP = '203.0.113.7';
const INVALID = { status: 401, response: { statusCode: 401, code: 'CODE_INVALID', message: 'This code is not valid. Check it or ask for a new one.' } };

/** The reads of public.users the services make; `reads` keeps what each one asked for. */
function usersTable(rows: Array<typeof OWNER>, reads: unknown[]) {
  const live = () => rows.filter((row) => row.status !== 'deleted');
  return {
    findFirst: async ({ where }: { where: { email?: string; id?: string } }) => {
      reads.push(where);
      return live().find((row) => (where.id === undefined ? row.email === where.email : row.id === where.id)) ?? null;
    },
    findMany: async ({ where, take }: { where: { email: { equals: string } }; take: number }) => {
      reads.push(where);
      return live().filter((row) => row.email.toLowerCase() === where.email.equals.replace(/\\(.)/g, '$1').toLowerCase()).slice(0, take);
    },
  };
}

describe('SignInCodeService (ALY-373)', () => {
  let store: MemoryBridgeStore;
  let owner: typeof OWNER;
  let codes: SignInCodeService;
  let makeCodes: (challenge: ChallengeSettings | null) => SignInCodeService;
  let devices: KnownDeviceService;
  let logs: LogCapture;
  let settings: Record<string, string>;
  let reads: unknown[];

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'], now: new Date('2027-01-01T12:00:00Z') });
    logs = captureLogs();
    store = new MemoryBridgeStore();
    owner = { ...OWNER };
    settings = {};
    reads = [];
    const prisma = { user: usersTable([owner, { ...OTHER }], reads) } as never;
    devices = new KnownDeviceService(store as never, prisma);
    makeCodes = (challenge) => new SignInCodeService(store as never, prisma, { get: (name: string) => settings[name] } as never, devices, new ChallengeService(challenge));
    codes = makeCodes(null);
  });
  afterEach(() => {
    logs.restore();
    jest.useRealTimers();
  });

  const later = (ms: number) => jest.setSystemTime(Date.now() + ms);
  /** A whole request: what the route does, without the mail. */
  async function ask(email: string, deviceMark?: string) {
    const { answer, knownUserId } = await codes.open({ email, ip: IP, deviceMark });
    return { ...answer, made: await codes.makeSignInCode({ requestId: answer.requestId, email, knownUserId }) };
  }
  async function askOk(email: string, deviceMark?: string) {
    const { requestId, made } = await ask(email, deviceMark);
    if (!made) throw new Error('no code was made');
    return { requestId, code: made.code, address: made.address };
  }
  const wrongFor = (code: string) => (code === '00000000' ? '00000001' : '00000000');
  /** Different addresses of the internet, so that only the limits of the mailbox are in play. */
  async function spendDay(email: string) {
    let made = 0;
    for (let i = 0; i < 30; i += 1) {
      const answer = codes.newRequest();
      if (await codes.makeSignInCode({ requestId: answer.requestId, email, knownUserId: null })) made += 1;
      later(13 * MINUTE);
    }
    return made;
  }

  describe('making and storing', () => {
    it('makes 8 digits for a request of 32 random bytes that ends after 10 minutes', async () => {
      const { answer } = await codes.open({ email: OWNER.email, ip: IP });
      expect(answer).toEqual({ requestId: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), expiresAt: '2027-01-01T12:10:00.000Z' });
      const made = await codes.makeSignInCode({ requestId: answer.requestId, email: OWNER.email, knownUserId: null });
      expect(made?.code).toMatch(/^\d{8}$/);
    });

    it('keeps only the sha256 of the request id and no readable code', async () => {
      const { requestId, code } = await askOk(OWNER.email);
      const row = [...store.rows.values()].find((r) => r.kind === 'sign_in_code');
      expect(row).toMatchObject({ id: createHash('sha256').update(requestId).digest('hex'), userId: OWNER.id });
      const all = JSON.stringify([...store.rows.entries()]);
      expect(all).not.toContain(requestId);
      // the payload holds the address and a keyed hash, both sealed by the store; never the code itself
      expect(Object.keys(row?.payload as object).sort()).toEqual(['address', 'hash']);
      expect((row?.payload as { hash: string }).hash).not.toBe(createHash('sha256').update(code).digest('hex'));
    });

    it('mails to the stored address of the account, also when it is typed in other capitals, else to the typed one', async () => {
      expect((await askOk('ana.owner@EXAMPLE.test')).address).toBe('Ana.Owner@example.test');
      expect((await askOk(' New.Person@Example.test ')).address).toBe('new.person@example.test');
    });
  });

  describe('checking (AC-03, BR-02, BR-03)', () => {
    it('a right code proves the address it was mailed to, once', async () => {
      const { requestId, code } = await askOk(OWNER.email);
      expect(await codes.useSignInCode({ requestId, code })).toEqual({ address: OWNER.email, userId: OWNER.id });
      await expect(codes.useSignInCode({ requestId, code })).rejects.toMatchObject(INVALID);
    });

    it('two right uses at the same time give one proof', async () => {
      const { requestId, code } = await askOk(OWNER.email);
      const results = await Promise.allSettled([codes.useSignInCode({ requestId, code }), codes.useSignInCode({ requestId, code })]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    });

    it('works at 9:59 and not at 10:00', async () => {
      const first = await askOk(OWNER.email);
      later(10 * MINUTE - 1000);
      await expect(codes.useSignInCode(first)).resolves.toBeDefined();
      const second = await askOk(OWNER.email);
      later(10 * MINUTE);
      await expect(codes.useSignInCode(second)).rejects.toMatchObject(INVALID);
    });

    it('takes the right code at the fifth try; five wrong tries end the request', async () => {
      const first = await askOk(OWNER.email);
      for (let i = 0; i < 4; i += 1) await expect(codes.useSignInCode({ ...first, code: wrongFor(first.code) })).rejects.toMatchObject(INVALID);
      await expect(codes.useSignInCode(first)).resolves.toBeDefined();

      later(MINUTE);
      const second = await askOk(OWNER.email);
      for (let i = 0; i < 5; i += 1) await expect(codes.useSignInCode({ ...second, code: wrongFor(second.code) })).rejects.toMatchObject(INVALID);
      await expect(codes.useSignInCode(second)).rejects.toMatchObject(INVALID);
    });

    it('a code works only with its own request, and a newer request does not end an older one', async () => {
      const first = await askOk(OWNER.email);
      later(MINUTE);
      const second = await askOk(OWNER.email);
      if (first.code !== second.code) await expect(codes.useSignInCode({ requestId: second.requestId, code: first.code })).rejects.toMatchObject(INVALID);
      await expect(codes.useSignInCode(first)).resolves.toBeDefined();
    });

    it('the stored hash belongs to its request: copied to another one, the code does not work there', async () => {
      const first = await askOk(OWNER.email);
      later(MINUTE);
      const second = await askOk(OWNER.email);
      const [one, two] = [...store.rows.values()].filter((r) => r.kind === 'sign_in_code');
      two.payload = one.payload;
      await expect(codes.useSignInCode({ requestId: second.requestId, code: first.code })).rejects.toMatchObject(INVALID);
    });

    it.each([
      ['an unknown request', { requestId: 'A'.repeat(43), code: '12345678' }],
      ['a code that is too short', { code: '1234567' }],
      ['a code that is not a string', { code: 12345678 as never }],
      ['other digits than 0-9', { code: '١٢٣٤٥٦٧٨' }],
      ['a request id that is not a string', { requestId: { length: 43 } as never }],
    ])('answers the same for %s', async (_name, change) => {
      const good = await askOk(OWNER.email);
      await expect(codes.useSignInCode({ ...good, ...change })).rejects.toMatchObject(INVALID);
    });

    it('lets nobody in when the store fails', async () => {
      const good = await askOk(OWNER.email);
      store.incrementAttempts = () => Promise.reject(authBridgeUnavailable());
      await expect(codes.useSignInCode(good)).rejects.toMatchObject({ status: 503 });
    });
  });

  describe('codes that confirm an action', () => {
    const confirmCode = async (userId = OWNER.id) => {
      const { requestId } = codes.newRequest();
      const made = await codes.makeConfirmCode({ requestId, userId, address: OWNER.email });
      return { requestId, code: made?.code as string };
    };

    it('works for its own person only', async () => {
      const mine = await confirmCode();
      await expect(codes.useConfirmCode({ ...mine, userId: OTHER.id })).rejects.toMatchObject(INVALID);
      await expect(codes.useConfirmCode({ ...mine, userId: OWNER.id })).resolves.toBeUndefined();
    });

    it('a sign-in code confirms nothing and a confirmation code signs nobody in', async () => {
      const signIn = await askOk(OWNER.email);
      await expect(codes.useConfirmCode({ ...signIn, userId: OWNER.id })).rejects.toMatchObject(INVALID);
      await expect(codes.useSignInCode(await confirmCode())).rejects.toMatchObject(INVALID);
      await expect(codes.useSignInCode(signIn)).resolves.toBeDefined();
    });

    it('has its own allowance, which requests from outside cannot use up', async () => {
      await spendDay(OWNER.email);
      expect((await confirmCode()).code).toMatch(/^\d{8}$/);
      expect((await confirmCode()).code).toBeUndefined();
    });
  });

  describe('limits of an address (AC-04, AC-05, AC-16)', () => {
    it('one a minute: the second gets the same answer, no code and no stored row', async () => {
      const first = await ask(OWNER.email);
      const second = await ask(OWNER.email);
      expect(first.made).not.toBeNull();
      expect(second.made).toBeNull();
      expect(Object.keys(second)).toEqual(Object.keys(first));
      expect([...store.rows.values()].filter((r) => r.kind === 'sign_in_code')).toHaveLength(1);
      later(MINUTE);
      expect((await ask(OWNER.email)).made).not.toBeNull();
    });

    it('five an hour', async () => {
      const made: boolean[] = [];
      for (let i = 0; i < 7; i += 1) {
        made.push((await ask(OWNER.email)).made !== null);
        later(MINUTE);
      }
      expect(made).toEqual([true, true, true, true, true, false, false]);
      later(HOUR);
      expect((await ask(OWNER.email)).made).not.toBeNull();
    });

    it('twenty a day, free again after a day', async () => {
      expect(await spendDay(OWNER.email)).toBe(20);
      later(DAY);
      expect((await ask(OWNER.email)).made).not.toBeNull();
    });

    it.each([
      ['ana.owner@example.test', 'ANA.OWNER@EXAMPLE.TEST'],
      ['person@example.test', 'person+one@example.test'],
      ['some.one@gmail.com', 'someone@gmail.com'],
      ['some.one+x@gmail.com', 'someone@googlemail.com'],
      ['person@bücher.example', 'person@xn--bcher-kva.example'],
    ])('%s and %s are one mailbox', async (a, b) => {
      expect((await ask(a)).made).not.toBeNull();
      expect((await ask(b)).made).toBeNull();
    });

    it('spellings count as one but never find an account', async () => {
      const made = await askOk('ana.owner+x@example.test');
      expect(made.address).toBe('ana.owner+x@example.test');
      expect(await codes.useSignInCode(made)).toEqual({ address: 'ana.owner+x@example.test', userId: null });
    });

    it('a stranger who used up the shared allowance stops neither an open code nor a known device', async () => {
      const mark = devices.issue(OWNER.id);
      const open = await askOk(OWNER.email);
      for (let i = 0; i < 9; i += 1) {
        await ask(OWNER.email);
        later(30_000);
      }
      await expect(codes.useSignInCode(open)).resolves.toBeDefined();
      later(HOUR);
      await spendDay(OWNER.email);
      expect((await ask(OWNER.email)).made).toBeNull();
      expect((await ask(OWNER.email, mark)).made).not.toBeNull();
      // all known devices of the account share one allowance
      expect((await ask(OWNER.email, devices.issue(OWNER.id))).made).toBeNull();
    });
  });

  describe('the mark of a known device', () => {
    const known = (mark: string | undefined, email = OWNER.email) => codes.open({ email, ip: IP, deviceMark: mark }).then((r) => r.knownUserId);

    it('counts for the account of the typed address only', async () => {
      const mark = devices.issue(OWNER.id);
      expect(await known(mark)).toBe(OWNER.id);
      expect(await known(mark, 'ana.owner@example.test')).toBe(OWNER.id);
      expect(await known(mark, OTHER.email)).toBeNull();
      expect(await known(mark, 'nobody@example.test')).toBeNull();
    });

    it('is read by the account it names: what is asked before the answer does not depend on the typed address', async () => {
      const mark = devices.issue(OWNER.id);
      const asked: unknown[] = [];
      for (const email of [OWNER.email, ' ana.owner@example.test ', OTHER.email, 'nobody@example.test']) {
        reads.length = 0;
        await known(mark, email);
        asked.push([...reads]);
      }
      expect(asked).toEqual(Array(4).fill([{ id: OWNER.id, status: { not: 'deleted' } }]));
      reads.length = 0;
      await known(undefined, OWNER.email);
      expect(reads).toEqual([]);
    });

    it('ends after 90 days and when all sign-ins of the account are ended', async () => {
      const mark = devices.issue(OWNER.id);
      later(90 * DAY - 1000);
      expect(await known(mark)).toBe(OWNER.id);
      later(1000);
      expect(await known(mark)).toBeNull();

      const second = devices.issue(OWNER.id);
      owner.sessions_valid_from = new Date();
      expect(await known(second)).toBeNull();
      later(1);
      expect(await known(devices.issue(OWNER.id))).toBe(OWNER.id);
    });

    it('refuses a forged, changed or malformed mark without a word in the answer', async () => {
      const mark = devices.issue(OWNER.id);
      const [, issued, signature] = mark.split('.');
      for (const bad of [`${OTHER.id}.${issued}.${signature}`, `${OWNER.id}.${Number(issued) + 1}.${signature}`, `${mark}0`, 'x', '', undefined, ['a'] as never]) {
        const { answer, knownUserId } = await codes.open({ email: OTHER.email, ip: IP, deviceMark: bad });
        expect(knownUserId).toBeNull();
        expect(Object.keys(answer)).toEqual(['requestId', 'expiresAt']);
        expect(await known(bad)).toBeNull();
      }
    });
  });

  describe('limits of a network address (AC-04, AC-16)', () => {
    const open = (ip: string | undefined, email = OWNER.email, deviceMark?: string) => codes.open({ email, ip, deviceMark });
    const LIMITED = { status: 429, response: expect.objectContaining({ code: 'CODE_RATE_LIMITED' }) };

    it('30 requests an hour per IPv4 address', async () => {
      for (let i = 0; i < 30; i += 1) await open(IP, `p${i}@example.test`);
      await expect(open(IP)).rejects.toMatchObject(LIMITED);
      await expect(open('::ffff:203.0.113.7')).rejects.toMatchObject(LIMITED);
      await expect(open('203.0.113.8')).resolves.toBeDefined();
      later(HOUR);
      await expect(open(IP)).resolves.toBeDefined();
    });

    it('addresses of one IPv6 /64 count as one', async () => {
      for (let i = 0; i < 30; i += 1) await open(`2001:db8:1:2::${i.toString(16)}`);
      await expect(open('2001:0DB8:0001:0002:ffff::1')).rejects.toMatchObject(LIMITED);
      await expect(open('2001:db8:1:3::1')).resolves.toBeDefined();
    });

    it('a /48 has ten times as many', async () => {
      for (let i = 0; i < 300; i += 1) await open(`2001:db8:1:${(i % 100).toString(16)}::1`);
      await expect(open('2001:db8:1:ffff::1')).rejects.toMatchObject(LIMITED);
      await expect(open('2001:db8:2::1')).resolves.toBeDefined();
    });

    it('a known device is neither counted nor refused, also when it checks a code', async () => {
      const mark = devices.issue(OWNER.id);
      for (let i = 0; i < 30; i += 1) await open(IP);
      await expect(open(IP, OWNER.email, mark)).resolves.toBeDefined();
      await expect(open(IP, OTHER.email, mark)).rejects.toMatchObject(LIMITED);

      const { requestId } = await askOk(OWNER.email, mark);
      for (let i = 0; i < 10; i += 1) await codes.assertCheckAllowed({ ip: IP, requestId });
      await expect(codes.assertCheckAllowed({ ip: IP, requestId })).rejects.toMatchObject(LIMITED);
      await expect(codes.assertCheckAllowed({ ip: IP, requestId, deviceMark: mark })).resolves.toBeUndefined();
      await expect(codes.assertCheckAllowed({ ip: IP, requestId: 'B'.repeat(43), deviceMark: mark })).rejects.toMatchObject(LIMITED);
      later(MINUTE);
      await expect(codes.assertCheckAllowed({ ip: IP, requestId })).resolves.toBeUndefined();
    });
  });

  describe('all addresses without an account together', () => {
    it.each([
      [undefined, 200],
      ['3', 3],
      ['0', 0],
      ['many', 200],
    ])('setting %j: at most %i codes an hour, people with an account are not touched', async (value, limit) => {
      if (value !== undefined) settings.AUTH_CODE_UNKNOWN_PER_HOUR = value;
      let made = 0;
      for (let i = 0; i < limit + 2; i += 1) {
        const { requestId } = codes.newRequest();
        if (await codes.makeSignInCode({ requestId, email: `n${i}@example.test`, knownUserId: null })) made += 1;
      }
      expect(made).toBe(limit);
      expect((await ask(OWNER.email)).made).not.toBeNull();
      // one alert for each hour, however many requests follow
      expect(logs.calls().filter((c) => c.channel === 'LoggerService.logError')).toHaveLength(1);
      later(HOUR);
      const { requestId } = codes.newRequest();
      expect((await codes.makeSignInCode({ requestId, email: 'z@example.test', knownUserId: null })) !== null).toBe(limit > 0);
    });
  });

  describe('with the human check on (ALY-377)', () => {
    let provider: jest.SpiedFunction<typeof fetch>;
    beforeEach(() => {
      provider = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ success: true, action: 'sign-in', hostname: 'check.example.test' })));
      codes = makeCodes({ url: 'https://check.example.test/check/', secret: 's' });
    });
    afterEach(() => provider.mockRestore());

    it('100 requests an hour per network address, and a refused one does not use up its token', async () => {
      for (let i = 0; i < 100; i += 1) await codes.open({ email: `p${i}@example.test`, ip: IP, challengeToken: 't' });
      await expect(codes.open({ email: OWNER.email, ip: IP, challengeToken: 't' })).rejects.toMatchObject({ status: 429 });
      expect(provider).toHaveBeenCalledTimes(100);
    });

    it('a known device needs the check too', async () => {
      await expect(codes.open({ email: OWNER.email, ip: IP, deviceMark: devices.issue(OWNER.id) })).rejects.toMatchObject({ status: 422 });
    });

    it.each([
      [undefined, 2000],
      ['4', 4],
      ['5', 5],
      ['0', 0],
    ])('setting %j: at most %i codes an hour to addresses without an account, one alert at half and one when it is reached', async (value, limit) => {
      settings.AUTH_CODE_UNKNOWN_PER_HOUR = '1'; // the setting of a server without the check
      if (value !== undefined) settings.AUTH_CODE_UNKNOWN_CHECKED_PER_HOUR = value;
      const alerts: Array<[number, string]> = [];
      let made = 0;
      for (let i = 1; i <= limit + 3; i += 1) {
        const before = logs.calls().length;
        if (await codes.makeSignInCode({ requestId: codes.newRequest().requestId, email: `n${i}@example.test`, knownUserId: null })) made += 1;
        for (const call of logs.calls().slice(before)) if (call.channel === 'LoggerService.logError') alerts.push([i, String(call.args[0])]);
      }
      expect(made).toBe(limit);
      const half: Record<number, number> = { 2000: 1000, 4: 2, 5: 3 };
      expect(alerts).toEqual([...(limit ? [[half[limit], 'sign_in_code.near_limit']] : []), [limit + 1, 'sign_in_code.limited']]);
    });
  });

  it('logs result, reason and a keyed hash, never the code, the address or the request id (AC-11)', async () => {
    const good = await askOk(OWNER.email);
    await ask(OWNER.email);
    await expect(codes.useSignInCode({ ...good, code: wrongFor(good.code) })).rejects.toMatchObject(INVALID);
    await codes.useSignInCode(good);
    await expect(codes.useSignInCode(good)).rejects.toMatchObject(INVALID);

    const addressHash = store.hmac('sign-in-code-log', 'ana.owner@example.test');
    const events = logs.calls().filter((c) => c.channel.startsWith('LoggerService.')).map((c) => (c.args[1] as { data: object }).data);
    expect(events).toEqual([
      { event: 'sign_in_code.limited', purpose: 'sign_in', reason: 'minute', addressHash },
      { event: 'sign_in_code.refused', purpose: 'sign_in', reason: 'wrong', addressHash },
      { event: 'sign_in_code.used', purpose: 'sign_in', addressHash },
      { event: 'sign_in_code.refused', purpose: 'sign_in', reason: 'no_open_request' },
    ]);
    const text = logs.text().toLowerCase();
    for (const secret of [good.code, OWNER.email.toLowerCase(), good.requestId.toLowerCase(), IP]) expect(text).not.toContain(secret);
  });
});
