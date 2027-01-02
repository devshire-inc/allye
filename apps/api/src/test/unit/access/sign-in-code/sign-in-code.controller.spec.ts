jest.mock('../../../../config/environments.js', () => ({ getFrontendUrl: () => 'https://app.test.com', env: {} }));

import { createHash, randomBytes } from 'node:crypto';
import request from 'supertest';
import { FakeGoTrue, captureLogs, type LogCapture } from '../auth-bridge/fake-gotrue.js';
import { turnPasskeysOn } from '../../../support/passkey-table.js';
import { TOTP, buildCodeFlow, codeIn, held, type CodeFlow } from './code-flow.harness.js';

const ANA = { id: '11111111-1111-4111-8111-111111111111', email: 'Ana@example.test' };
const BEN = { id: '22222222-2222-4222-8222-222222222222', email: 'ben@example.test' };
const now = () => Math.floor(Date.now() / 1000);

describe('sign in with a mailed code (ALY-373)', () => {
  const gotrue = new FakeGoTrue();
  let flow: CodeFlow;
  let logs: LogCapture;

  beforeAll(() => gotrue.start());
  afterAll(() => gotrue.close());
  beforeEach(async () => {
    gotrue.reset();
    logs = captureLogs();
    flow = await buildCodeFlow(gotrue);
    flow.users.push({ ...ANA, status: 'active' }, { ...BEN, status: 'active' });
    flow.provider.add({ ...ANA, confirmed: true });
    flow.provider.add({ ...BEN, confirmed: true });
  });
  afterEach(async () => {
    await flow.app.close();
    logs.restore();
  });

  const http = () => request(flow.app.getHttpServer());
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  /** Asks for a code and waits for its mail. */
  async function mailed(email: string, cookie = '') {
    const before = flow.mails.length;
    const answer = await http().post('/auth/code').set('Cookie', cookie).send({ email }).expect(202);
    await until(() => flow.mails.length > before);
    return { requestId: answer.body.requestId as string, code: codeIn(flow.mails[before]), mail: flow.mails[before] };
  }
  const verify = (body: object, cookie = '') => http().post('/auth/code/verify').set('Cookie', cookie).send(body);
  async function signIn(email: string, more: object = {}) {
    const { requestId, code } = await mailed(email);
    return verify({ requestId, code, ...more });
  }
  const cookieOf = (response: { headers: Record<string, unknown> }) => (response.headers['set-cookie'] as string[] | undefined)?.[0];
  const claims = () => flow.jwt.sign.mock.calls.at(-1)?.[0];
  /** The second factor of an open ticket, then POST /auth/mfa/complete. */
  async function complete(mfaTicket: string) {
    await flow.mfaBridge.verify(mfaTicket, undefined, TOTP);
    return http().post('/auth/mfa/complete').send({ mfaTicket });
  }

  describe('asking', () => {
    it('answers the same for known, unknown, invited, disabled and limited addresses, before any lookup (AC-02)', async () => {
      flow.users.push({ id: 'i', email: 'invited@example.test', status: 'invited' }, { id: 'd', email: 'disabled@example.test', status: 'inactive' });
      await mailed(BEN.email);
      const shapes: unknown[] = [];
      for (const email of [ANA.email, 'nobody@example.test', 'invited@example.test', 'disabled@example.test', BEN.email]) {
        flow.prisma.user.findFirst.mockClear();
        const ask = flow.signIn.ask.bind(flow.signIn);
        let readsBeforeAnswer = -1;
        jest.spyOn(flow.signIn, 'ask').mockImplementationOnce(async (input) => {
          const asked = await ask(input);
          return { ...asked, deliver: () => ((readsBeforeAnswer = flow.prisma.user.findFirst.mock.calls.length), asked.deliver()) };
        });
        const answer = await http().post('/auth/code').send({ email });
        await until(() => readsBeforeAnswer >= 0);
        expect(readsBeforeAnswer).toBe(0);
        const { date: _date, etag: _etag, ...headers } = answer.headers;
        shapes.push({ status: answer.status, headers, body: { ...answer.body, requestId: answer.body.requestId.length, expiresAt: typeof answer.body.expiresAt } });
      }
      expect(shapes).toEqual(Array(5).fill(shapes[0]));
      expect(shapes[0]).toMatchObject({ status: 202, body: { requestId: 43, expiresAt: 'string' } });
      expect(Object.keys((shapes[0] as { body: object }).body)).toEqual(['requestId', 'expiresAt']);
      await until(() => flow.mails.length === 5);
      // everybody but the limited address gets a mail
      expect(flow.mails.map((m) => m.to)).toEqual([BEN.email, ANA.email, 'nobody@example.test', 'invited@example.test', 'disabled@example.test']);
    });

    it('answers while the lookup and the mail are still open', async () => {
      const lookup = held<void>();
      const sending = held<void>();
      const find = flow.prisma.user.findFirst.getMockImplementation()!;
      flow.prisma.user.findFirst.mockImplementationOnce(async (query: unknown) => (await lookup.promise, find(query)));
      const send = flow.mail.send.getMockImplementation()!;
      flow.mail.send.mockImplementationOnce(async (message) => (await sending.promise, send(message)));

      await http().post('/auth/code').send({ email: ANA.email }).timeout(2000).expect(202);
      await until(() => flow.prisma.user.findFirst.mock.calls.length > 0);
      expect(flow.mail.send).not.toHaveBeenCalled();
      lookup.release();
      await until(() => flow.mail.send.mock.calls.length > 0);
      expect(flow.mails).toEqual([]);
      sending.release();
      await until(() => flow.mails.length > 0);
      expect(flow.mails.map((m) => m.to)).toEqual([ANA.email]);
    });

    it('hands over the network address and the browser of the request', async () => {
      const open = jest.spyOn(flow.codes, 'open');
      const check = jest.spyOn(flow.codes, 'assertCheckAllowed');
      await http().post('/auth/code').set('User-Agent', 'Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0').send({ email: ANA.email }).expect(202);
      await until(() => flow.mails.length > 0);
      expect(flow.mails[0].text).toContain('from Firefox on Linux');
      await verify({ requestId: 'A'.repeat(43), code: '00000000' }).expect(401);
      for (const asked of [open, check]) expect(asked).toHaveBeenCalledWith(expect.objectContaining({ ip: expect.stringMatching(/127\.0\.0\.1$/) }));
    });

    it('a failing or throwing mail provider changes nothing in the answer and is logged without the address', async () => {
      flow.mail.send.mockResolvedValueOnce({ ok: false, code: 'MAIL_UNAVAILABLE' }).mockRejectedValueOnce(new Error('boom ana@example.test'));
      for (const email of [ANA.email, BEN.email]) await http().post('/auth/code').send({ email }).expect(202);
      const failures = () => logs.calls().filter((c) => c.channel === 'LoggerService.logError').map((c) => (c.args[1] as { data: unknown }).data);
      await until(() => failures().length === 2);
      expect(failures()).toEqual([
        { event: 'sign_in_code.mail_failed', purpose: 'sign_in', reason: 'MAIL_UNAVAILABLE', addressHash: expect.any(String) },
        { event: 'sign_in_code.mail_failed', purpose: 'sign_in', reason: 'error', addressHash: expect.any(String) },
      ]);
      expect(logs.text()).not.toMatch(/ana@example|ben@example/i);
    });

    it('without the human check it ignores challengeToken, and refuses what is not an address', async () => {
      await http().post('/auth/code').send({ email: ANA.email, challengeToken: 'x' }).expect(202);
      await http().post('/auth/code').send({ email: BEN.email }).expect(202);
      await http().post('/auth/code').send({ email: 'no address' }).expect(400);
    });
  });

  describe('with the human check on (ALY-377)', () => {
    /** Like the real provider: a token works once. */
    let good: Set<string>;
    let provider: jest.SpiedFunction<typeof fetch>;
    beforeEach(async () => {
      await flow.app.close();
      gotrue.reset();
      flow = await buildCodeFlow(gotrue, { challenge: { url: 'https://check.example.test/check/', secret: 'the-secret' } });
      flow.users.push({ ...ANA, status: 'active' });
      good = new Set(['t1', 't2']);
      const real = globalThis.fetch;
      provider = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
        if (!String(url).startsWith('https://challenges.cloudflare.com/')) return real(url, init);
        const passed = good.delete(JSON.parse(String(init?.body)).response);
        return new Response(JSON.stringify(passed ? { success: true, 'error-codes': [], action: 'sign-in', hostname: 'check.example.test' } : { success: false, 'error-codes': ['timeout-or-duplicate'] }));
      });
    });
    afterEach(() => provider.mockRestore());
    const ask = (email: string, challengeToken?: unknown) => http().post('/auth/code').send({ email, challengeToken });

    it('mails a code only for a token that was not used, to known and unknown addresses alike (AC-02)', async () => {
      const answers: unknown[] = [];
      for (const email of [ANA.email, 'nobody@example.test']) {
        for (const token of [undefined, 'wrong', 5, 'x'.repeat(5000)]) {
          const { status, body } = await ask(email, token);
          answers.push([status, body]);
        }
      }
      expect(answers).toEqual(Array(8).fill([422, { statusCode: 422, code: 'CHALLENGE_FAILED', message: expect.any(String) }]));
      await ask(ANA.email, 't1').expect(202);
      await ask('nobody@example.test', 't1').expect(422);
      await ask('nobody@example.test', 't2').expect(202);
      await until(() => flow.mails.length === 2);
      expect(flow.mails.map((m) => m.to)).toEqual([ANA.email, 'nobody@example.test']);
      expect([...flow.store.rows.values()].filter((r) => r.kind === 'sign_in_code')).toHaveLength(2);
    });

    it('mails nothing while the check cannot be done (AC-03)', async () => {
      provider.mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new Error('down'));
      for (const email of [ANA.email, 'nobody@example.test']) expect((await ask(email, 't1')).body.code).toBe('CHALLENGE_UNAVAILABLE');
      await ask(ANA.email, 't1').expect(202);
      await until(() => flow.mails.length > 0);
      expect(flow.mails.map((m) => m.to)).toEqual([ANA.email]);
    });

    it('a signed-in person confirms without the check', async () => {
      flow.session.user = { userId: ANA.id, email: ANA.email };
      const answer = await http().post('/auth/code/confirm');
      expect(answer.body.code).not.toMatch(/^CHALLENGE/);
      expect(provider.mock.calls.filter(([url]) => String(url).includes('cloudflare'))).toEqual([]);
    });
  });

  describe('the right code', () => {
    it('answers like a password sign-in and marks the device; the time of the sign-in is that of the code (AC-01)', async () => {
      const before = now();
      const answer = await signIn('ana@example.test');
      expect(answer.status).toBe(200);
      expect(Object.keys(answer.body)).toEqual(['accessToken', 'refreshToken', 'user', 'tenant', 'teams', 'team', 'permissions']);
      expect(answer.body.user).toMatchObject({ id: ANA.id, email: ANA.email });
      expect(claims().auth_time).toBeGreaterThanOrEqual(before);
      expect(claims()).not.toHaveProperty('mfaVerifiedAt');
      expect(cookieOf(answer)).toMatch(new RegExp(`^known_device=${ANA.id}\\.\\d+\\.[^;]+; Max-Age=7776000; Path=/api/auth; Expires=[^;]+; HttpOnly; Secure; SameSite=Lax$`));
    });

    it('a marked device gets its code after strangers used up the allowance, and its checks are not refused by the network', async () => {
      const cookie = decodeURIComponent(String(cookieOf(await signIn(ANA.email))).split(';')[0]);
      await http().post('/auth/code').send({ email: ANA.email }).expect(202); // over the limit of the minute: no mail
      const { requestId, code } = await mailed(ANA.email, cookie);
      for (let i = 0; i < 12; i += 1) await verify({ requestId: 'A'.repeat(43), code: '00000000' });
      expect((await verify({ requestId, code })).status).toBe(429);
      expect((await verify({ requestId, code }, cookie)).status).toBe(200);
    });

    it('with a second factor: no session and no mark before it, no provider token, and the start of the session is the code (AC-07)', async () => {
      for (const legacy of [false, true]) {
        await flow.app.close();
        gotrue.reset();
        flow = await buildCodeFlow(gotrue, { legacy });
        flow.users.push({ ...ANA, status: 'active' });
        flow.provider.add({ ...ANA, confirmed: true, enrolled: true });

        const before = now();
        const first = await signIn(ANA.email);
        const after = now();
        expect(first.body).toEqual({ mfaRequired: true, mfaEnrolled: true, mfaTicket: expect.any(String) });
        expect(cookieOf(first)).toBeUndefined();
        expect(flow.jwt.sign).not.toHaveBeenCalled();
        const codeAt = (await flow.tickets.load(first.body.mfaTicket, { purposes: ['login_mfa'] })).codeAt as number;
        expect(codeAt).toBeGreaterThanOrEqual(before);
        expect(codeAt).toBeLessThanOrEqual(after);

        // the second factor comes later than the code
        jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
        const done = await complete(first.body.mfaTicket);
        jest.mocked(Date.now).mockRestore();
        expect(done.status).toBe(200);
        expect(claims()).toMatchObject({ sub: ANA.id, session_start: codeAt, mfaVerifiedAt: expect.any(String) });
        expect(claims().auth_time).toBeGreaterThan(codeAt);
        expect(cookieOf(done)).toContain(`known_device=${ANA.id}.`);
      }
    });

    it('an organization that demands a second factor gets the setup step', async () => {
      flow.users[0].mfaRequired = true;
      expect((await signIn(ANA.email)).body).toEqual({ mfaRequired: true, mfaEnrolled: false, mfaTicket: expect.any(String) });
    });

    it.each(['factors', 'read', 'link', 'verify'] as const)('signs nobody in when the provider fails at %s', async (step) => {
      const { requestId, code } = await mailed(ANA.email);
      flow.provider.broken.add(step);
      const answer = await verify({ requestId, code });
      expect(answer.status).toBe(503);
      expect(cookieOf(answer)).toBeUndefined();
      expect(flow.jwt.sign).not.toHaveBeenCalled();
    });

    it('a person without an organization gets a pass for their own invite link only', async () => {
      flow.users[0].noOrganization = true;
      const own = await flow.links.issue('invite', ANA.id, { payload: { tenantId: 't' } });
      const answer = await signIn(ANA.email, { inviteLinkToken: own.linkToken });
      expect([answer.status, answer.body]).toEqual([200, { joinPass: expect.any(String) }]);
      expect(cookieOf(answer)).toBeUndefined();

      flow.store.rows.clear();
      const foreign = await flow.links.issue('invite', BEN.id, { payload: { tenantId: 't' } });
      expect((await signIn(ANA.email, { inviteLinkToken: foreign.linkToken })).status).toBe(401);
      expect(flow.jwt.sign).not.toHaveBeenCalled();
    });

    it('refuses a provider session of another account', async () => {
      flow.provider.answersWith = BEN.id;
      expect((await signIn(ANA.email)).status).toBe(503);
      expect(flow.jwt.sign).not.toHaveBeenCalled();
    });
  });

  describe('who is not let in', () => {
    it('no account: 403 SIGNUP_CLOSED, and nothing is created anywhere (AC-09)', async () => {
      const answer = await signIn('new@example.test');
      expect([answer.status, answer.body.code]).toEqual([403, 'SIGNUP_CLOSED']);
      expect(flow.provider.accounts.size).toBe(2);
      expect(gotrue.requests).toEqual([]);
    });

    it('an open invitation: 403 INVITE_PENDING', async () => {
      flow.users[0].status = 'invited';
      const answer = await signIn(ANA.email);
      expect([answer.status, answer.body.code]).toEqual([403, 'INVITE_PENDING']);
      expect(gotrue.requests).toEqual([]);
    });

    it.each([
      ['inactive', true, 'Please verify your email before logging in.'],
      ['inactive', false, 'Please verify your email before logging in.'],
      ['suspended', true, 'User not found or inactive'],
      ['suspended', false, 'User not found or inactive'],
    ])('a disabled person (%s, confirmed: %s) gets the refusal of the password sign-in, and the provider account stays', async (status, confirmed, message) => {
      flow.users[0].status = status;
      const account = flow.provider.accounts.get(ANA.id)!;
      account.confirmed = confirmed;
      const answer = await signIn(ANA.email);
      expect([answer.status, answer.body.message]).toEqual([401, message]);
      expect(flow.provider.accounts.get(ANA.id)).toBe(account);
      expect(flow.users[0].status).toBe(status);
      expect(cookieOf(answer)).toBeUndefined();
    });

    it('a code whose address moved to another account opens neither', async () => {
      const { requestId, code } = await mailed(ANA.email);
      flow.users[0].email = 'moved@example.test';
      flow.users[1].email = ANA.email;
      const answer = await verify({ requestId, code });
      expect([answer.status, answer.body.code]).toEqual([401, 'CODE_INVALID']);
      expect(flow.jwt.sign).not.toHaveBeenCalled();
    });
  });

  describe('an address that was never confirmed at the provider (AC-13)', () => {
    /** A stranger signed up with the address before its owner: password, factor and an open session. */
    function prepared() {
      const account = flow.provider.add({ ...ANA, confirmed: false, password: 'chosen-by-the-stranger', enrolled: true });
      const { access_token } = flow.provider.session(account, 'aal1', [{ method: 'password', timestamp: now() }]);
      return { account, token: access_token };
    }

    it('nothing the stranger prepared works after the owner entered the code', async () => {
      const { token } = prepared();
      const signup = await flow.links.issue('signup', ANA.id, { payload: { password: 'chosen-by-the-stranger' } });
      const answer = await signIn(ANA.email);
      expect(answer.status).toBe(200);
      expect(answer.body.accessToken).toBeDefined();
      const account = flow.provider.accounts.get(ANA.id)!;
      expect(account).toMatchObject({ confirmed: true, factors: [] });
      expect(account.password).toMatch(/^[\w-]{43}$/);
      expect(account.sessions.has(token)).toBe(false);
      await expect(flow.links.peek('signup', signup.linkToken)).rejects.toThrow();
    });

    it('passkeys of whoever prepared the account go before it is replaced, of every host and also while passkeys are off (ALY-404)', async () => {
      const account = prepared().account;
      for (const rp_id of ['app.example.test', 'beta.example.test']) flow.prisma.passkey.add({ user_id: ANA.id, rp_id });
      const ofBen = flow.prisma.passkey.add({ user_id: BEN.id });

      flow.prisma.passkey.isDown = true;
      const { requestId, code } = await mailed(ANA.email);
      expect((await verify({ requestId, code })).status).toBe(503);
      expect(flow.provider.accounts.get(ANA.id)).toBe(account);
      expect(flow.jwt.sign).not.toHaveBeenCalled();

      flow.prisma.passkey.isDown = false;
      flow.store.rows.clear(); // a minute later
      expect((await signIn(ANA.email)).status).toBe(200);
      expect(flow.prisma.passkey.rows).toEqual([ofBen]);
    });

    it('a confirmed account keeps its passkeys', async () => {
      flow.prisma.passkey.add({ user_id: ANA.id });
      expect((await signIn(ANA.email)).status).toBe(200);
      expect(flow.prisma.passkey.rows).toHaveLength(1);
    });

    it('a confirmed account is never replaced', async () => {
      const account = flow.provider.accounts.get(ANA.id);
      await signIn(ANA.email);
      expect(flow.provider.accounts.get(ANA.id)).toBe(account);
      expect(gotrue.requests.map((r) => r.method)).not.toContain('DELETE');
    });

    it.each(['delete', 'create', 'link', 'verify'] as const)('a failure at %s signs nobody in, keeps the stranger out, and the next code works', async (step) => {
      const { token } = prepared();
      const first = await mailed(ANA.email);
      flow.provider.broken.add(step);
      expect((await verify(first)).status).toBe(400); // the mail is not part of the body
      const answer = await verify({ requestId: first.requestId, code: first.code });
      expect(answer.status).toBe(503);
      expect(flow.jwt.sign).not.toHaveBeenCalled();
      const left = flow.provider.accounts.get(ANA.id);
      // either untouched and still unconfirmed, or without anything of the stranger
      if (left?.sessions.has(token)) expect(left.confirmed).toBe(false);

      flow.provider.broken.clear();
      flow.store.rows.clear(); // a minute later
      expect((await signIn(ANA.email)).status).toBe(200);
      expect(flow.provider.accounts.get(ANA.id)?.sessions.has(token)).toBe(false);
    });

    it('a new provider account with another id than the asked one signs nobody in', async () => {
      prepared();
      flow.provider.createsAs = '33333333-3333-4333-8333-333333333333';
      expect((await signIn(ANA.email)).status).toBe(503);
      expect(gotrue.requests.at(-1)).toMatchObject({ method: 'POST', path: '/admin/users' });
      expect(flow.jwt.sign).not.toHaveBeenCalled();
    });

    it('a signup that only waits for its first confirmation becomes active; a failing provider does not lock it out', async () => {
      prepared();
      Object.assign(flow.users[0], { status: 'inactive', pendingSignup: true });
      const first = await mailed(ANA.email);
      flow.provider.broken.add('create');
      expect((await verify({ requestId: first.requestId, code: first.code })).status).toBe(503);
      flow.provider.broken.clear();
      flow.store.rows.clear();
      expect((await signIn(ANA.email)).status).toBe(200);
      expect(flow.users[0].status).toBe('active');
    });
  });

  describe('a provider session is no proof of a code (AC-14)', () => {
    it.each(['otp', 'magiclink', 'recovery', 'token_refresh', undefined])('an aal2 session that began with %s is refused where provider tokens are still taken', async (method) => {
      await flow.app.close();
      gotrue.reset();
      flow = await buildCodeFlow(gotrue, { legacy: true });
      flow.users.push({ ...ANA, status: 'active' });
      const account = flow.provider.add({ ...ANA, confirmed: true, enrolled: true });
      const at = { timestamp: now() };
      const own = flow.provider.session(account, 'aal2', [...(method ? [{ method, ...at }] : []), { method: 'totp', ...at }]);
      await http().post('/auth/mfa/complete').send({ supabaseAccessToken: own.access_token }).expect(401);
      await http().post('/auth/social-login').send({ supabaseAccessToken: own.access_token }).expect(401);
      const password = flow.provider.session(account, 'aal2', [{ method: 'password', ...at }, { method: 'totp', ...at }]);
      await http().post('/auth/mfa/complete').send({ supabaseAccessToken: password.access_token }).expect(200);
    });
  });

  describe('going on in another app (AC-15)', () => {
    const verifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(verifier).digest('base64url');

    it('answers only a one-time code, which works once and only with the verifier', async () => {
      const answer = await signIn(ANA.email, { codeChallenge });
      expect(answer.status).toBe(200);
      expect(answer.body).toEqual({ code: expect.stringMatching(/^[\w-]{43}$/) });
      expect(flow.jwt.sign).not.toHaveBeenCalled();
      expect(cookieOf(answer)).toContain(`known_device=${ANA.id}.`);
      expect([...flow.store.rows.values()].find((r) => r.kind === 'oauth_code')?.expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);

      const session = await flow.oauth.exchange(answer.body.code, verifier);
      expect(session).toHaveProperty('accessToken');
      await expect(flow.oauth.exchange(answer.body.code, verifier)).rejects.toMatchObject({ status: 400 });
    });

    it('a wrong verifier gets nothing, and the code is gone', async () => {
      const { code } = (await signIn(ANA.email, { codeChallenge })).body;
      await expect(flow.oauth.exchange(code, 'w'.repeat(43))).rejects.toMatchObject({ status: 400 });
      await expect(flow.oauth.exchange(code, verifier)).rejects.toMatchObject({ status: 400 });
    });

    it.each([null, '', 'short', `${codeChallenge}=`, 5, {}])('a challenge that is not one (%j) is refused before the code is used, never answered with a session', async (bad) => {
      const { requestId, code } = await mailed(ANA.email);
      expect((await verify({ requestId, code, codeChallenge: bad })).status).toBe(400);
      expect(flow.jwt.sign).not.toHaveBeenCalled();
      expect((await verify({ requestId, code, codeChallenge })).status).toBe(200);
    });

    it('the second factor is asked in the app: no mark here, and the session starts with the code', async () => {
      flow.provider.accounts.get(ANA.id)!.factors.push({ id: 'f', factor_type: 'totp', status: 'verified' });
      const answer = await signIn(ANA.email, { codeChallenge });
      expect(cookieOf(answer)).toBeUndefined();
      const step = (await flow.oauth.exchange(answer.body.code, verifier)) as { mfaTicket: string };
      expect(step).toEqual({ mfaRequired: true, mfaEnrolled: true, mfaTicket: expect.any(String) });
      expect((await flow.tickets.load(step.mfaTicket, { purposes: ['login_mfa'] })).codeAt).toEqual(expect.any(Number));
    });

    it('an organization that demands a second factor: no mark either', async () => {
      flow.users[0].mfaRequired = true;
      const answer = await signIn(ANA.email, { codeChallenge });
      expect([answer.status, answer.body]).toEqual([200, { code: expect.any(String) }]);
      expect(cookieOf(answer)).toBeUndefined();
    });

    it('refusals come here too: no account, and no one-time code for a disabled person', async () => {
      expect((await signIn('new@example.test', { codeChallenge })).body.code).toBe('SIGNUP_CLOSED');
      flow.users[0].status = 'suspended';
      expect((await signIn(ANA.email, { codeChallenge })).status).toBe(401);
      expect([...flow.store.rows.values()].filter((r) => r.kind === 'oauth_code')).toEqual([]);
    });

    it('opens only the account it was made for, also when the address moves to another one', async () => {
      const { code } = (await signIn(ANA.email, { codeChallenge })).body;
      flow.users[0].email = 'moved@example.test';
      flow.users[1].email = ANA.email;
      await expect(flow.oauth.exchange(code, verifier)).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('with a passkey and no authenticator app (ALY-404 AC-10, AC-11)', () => {
    const codeChallenge = createHash('sha256').update('v'.repeat(43)).digest('base64url');
    let restore: () => void;
    beforeEach(() => {
      restore = turnPasskeysOn();
      flow.prisma.passkey.add({ user_id: ANA.id });
    });
    afterEach(() => restore());

    it('an organization that requires two steps: PASSKEY_REQUIRED, and no session, ticket or mark', async () => {
      flow.users[0].alsoIn = { status: 'active', mfa_required: true };
      const answer = await signIn(ANA.email);
      expect([answer.status, answer.body.code]).toEqual([401, 'PASSKEY_REQUIRED']);
      expect(cookieOf(answer)).toBeUndefined();
      expect(flow.jwt.sign).not.toHaveBeenCalled();
      expect([...flow.store.rows.values()].filter((row) => row.kind === 'mfa_ticket')).toEqual([]);
    });

    it('going on in another app: no mark while the passkey is still missing, and the app gets PASSKEY_REQUIRED', async () => {
      flow.users[0].alsoIn = { status: 'active', mfa_required: true };
      const answer = await signIn(ANA.email, { codeChallenge });
      expect([answer.status, answer.body]).toEqual([200, { code: expect.any(String) }]);
      expect(cookieOf(answer)).toBeUndefined();
      await expect(flow.oauth.exchange(answer.body.code, 'v'.repeat(43))).rejects.toMatchObject({ status: 401, response: { code: 'PASSKEY_REQUIRED' } });
    });

    it('no organization requires two steps: signs in and marks the device, in both ways', async () => {
      expect((await signIn(ANA.email)).body.accessToken).toBeDefined();
      flow.store.rows.clear(); // a minute later
      expect(cookieOf(await signIn(ANA.email, { codeChallenge }))).toContain(`known_device=${ANA.id}.`);
    });
  });

  it('logs neither address, code, request id nor provider token (AC-11)', async () => {
    const { requestId, code } = await mailed(ANA.email);
    await verify({ requestId, code });
    const text = logs.text().toLowerCase();
    for (const secret of [ANA.email, code, requestId]) expect(text).not.toContain(secret.toLowerCase());
    expect(text).not.toMatch(/refresh-\d|hashed-\d/);
    expect(text).toContain('sign_in_code.sent');
  });
});
