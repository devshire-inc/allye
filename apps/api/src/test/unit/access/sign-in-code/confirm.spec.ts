jest.mock('../../../../config/environments.js', () => ({ getFrontendUrl: () => 'https://app.test.com', env: {} }));

import request from 'supertest';
import { TEST_TENANT_ID } from '../../../factories.js';
import { FakeGoTrue, captureLogs, type LogCapture } from '../auth-bridge/fake-gotrue.js';
import { turnPasskeysOn } from '../../../support/passkey-table.js';
import { TOTP, buildCodeFlow, codeIn, held, type CodeFlow } from './code-flow.harness.js';

const ANA = { id: '11111111-1111-4111-8111-111111111111', email: 'Ana@example.test' };
const BEN = { id: '22222222-2222-4222-8222-222222222222', email: 'ben@example.test' };
const now = () => Math.floor(Date.now() / 1000);
const MINUTE = 60;

describe('confirming a sensitive action (ALY-373 AC-07, AC-08, AC-17, BR-08, BR-10)', () => {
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
    signedIn(ANA);
  });
  afterEach(async () => {
    await flow.app.close();
    logs.restore();
  });

  /** A web session that began an hour ago. */
  function signedIn(person: typeof ANA, more: object = {}) {
    const began = now() - 60 * MINUTE;
    flow.session.user = { principal: 'jwt', userId: person.id, email: person.email, name: 'Ana', tenantId: TEST_TENANT_ID, authTime: began, sessionStart: began, ...more };
    return began;
  }
  const http = () => request(flow.app.getHttpServer());
  const ask = () => http().post('/auth/code/confirm');
  const verify = (body: object) => http().post('/auth/code/confirm/verify').send(body);
  const endAll = () => http().post('/auth/sessions/end-all');
  const enrol = () => flow.provider.accounts.get(ANA.id)!.factors.push({ id: 'factor-ana', factor_type: 'totp', status: 'verified' });
  async function mailed() {
    const before = flow.mails.length;
    const { requestId } = (await ask().expect(202)).body;
    for (let i = 0; i < 200 && flow.mails.length === before; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    return { requestId, code: codeIn(flow.mails[before]) };
  }
  /** The claims of the newest token, put on the session as AuthGuard does. */
  function useNewTokens() {
    const claims = flow.jwt.sign.mock.calls.at(-1)![0];
    Object.assign(flow.session.user!, { authTime: claims.auth_time, sessionStart: claims.session_start ?? claims.auth_time, mfaVerifiedAt: claims.mfaVerifiedAt });
    return claims;
  }

  describe('with a mailed code', () => {
    it('mails the stored address of the account and renews the authentication; the session keeps its start', async () => {
      const began = signedIn(ANA, { email: 'older@example.test' });
      const good = await mailed();
      expect(flow.mails[0]).toMatchObject({ to: ANA.email, subject: 'Your code to confirm an action in Allye' });
      const before = now();
      const answer = await verify(good);
      const after = now();
      expect([answer.status, Object.keys(answer.body)]).toEqual([200, ['accessToken', 'refreshToken']]);
      const claims = useNewTokens();
      expect(claims).toMatchObject({ sub: ANA.id, tenantId: TEST_TENANT_ID, session_start: began });
      expect(claims.auth_time).toBeGreaterThanOrEqual(before);
      expect(claims.auth_time).toBeLessThanOrEqual(after);
      expect(claims.mfaVerifiedAt).toBeUndefined();
      expect((await verify(good)).status).toBe(401);
    });

    it('the 202 arrives while the lookup and the mail are still open', async () => {
      const lookup = held<void>();
      const sending = held<void>();
      const until = async (done: () => boolean) => {
        for (let i = 0; i < 200 && !done(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      };
      const find = flow.prisma.user.findFirst.getMockImplementation()!;
      flow.prisma.user.findFirst.mockImplementationOnce(async (query: unknown) => (await lookup.promise, find(query)));
      const send = flow.mail.send.getMockImplementation()!;
      flow.mail.send.mockImplementationOnce(async (message) => (await sending.promise, send(message)));

      await ask().timeout(2000).expect(202);
      await until(() => flow.prisma.user.findFirst.mock.calls.length > 0);
      expect(flow.mail.send).not.toHaveBeenCalled();
      lookup.release();
      await until(() => flow.mail.send.mock.calls.length > 0);
      expect(flow.mails).toEqual([]);
      sending.release();
      await until(() => flow.mails.length > 0);
      expect(flow.mails.map((m) => m.to)).toEqual([ANA.email]);
    });

    it('refuses a code of another person and a sign-in code', async () => {
      const mine = await mailed();
      signedIn(BEN);
      expect((await verify(mine)).body.code).toBe('CODE_INVALID');
      signedIn(ANA);
      const asked = (await http().post('/auth/code').send({ email: ANA.email })).body;
      for (let i = 0; i < 200 && flow.mails.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      expect((await verify({ requestId: asked.requestId, code: codeIn(flow.mails[1]) })).body.code).toBe('CODE_INVALID');
      expect(flow.jwt.sign).not.toHaveBeenCalled();
    });

    it('over the limit the answer is the same and no mail goes out', async () => {
      await mailed();
      const second = await ask().expect(202);
      expect(Object.keys(second.body)).toEqual(['requestId', 'expiresAt']);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(flow.mails).toHaveLength(1);
    });

    it('an account with a second factor gets 409, also when the factor came after the mail', async () => {
      const good = await mailed();
      enrol();
      for (const answer of [await ask(), await verify(good)]) {
        expect([answer.status, answer.body.code]).toEqual([409, 'SECOND_FACTOR_REQUIRED']);
      }
      expect(flow.mails).toHaveLength(1);
      expect(flow.jwt.sign).not.toHaveBeenCalled();
    });

    it('factors that cannot be read are a 503, never "no second factor"', async () => {
      const good = await mailed();
      flow.provider.broken.add('factors');
      for (const answer of [await ask(), await verify(good)]) expect(answer.status).toBe(503);
      flow.provider.broken.clear();
      jest.spyOn(flow.supabase, 'listMfaFactors').mockResolvedValue({} as never);
      expect((await verify(good)).status).toBe(503);
    });
  });

  it.each(['pat', 'delegation', 'hook', 'execution', undefined])('refuses the principal %s everywhere, and does nothing (S-14)', async (principal) => {
    signedIn(ANA, { principal, authTime: now(), mfaVerifiedAt: new Date().toISOString() });
    const answers = [await ask(), await verify({ requestId: 'A'.repeat(43), code: '12345678' }), await endAll(), await http().post('/auth/mfa/setup-session').send({}), await http().delete('/auth/mfa/factor').send({})];
    expect(answers.map((a) => [a.status, a.body.code])).toEqual(Array(5).fill([403, 'INTERACTIVE_SESSION_REQUIRED']));
    expect([gotrue.requests, flow.mails, flow.ended]).toEqual([[], [], []]);
  });

  describe('turning a second factor on and off without a password', () => {
    const setup = () => http().post('/auth/mfa/setup-session').send({});
    const off = () => http().delete('/auth/mfa/factor').send();

    it('on: needs a confirmation at most 5 minutes old, then gives a ticket and no provider token', async () => {
      expect((await setup()).body.code).toBe('REAUTH_REQUIRED');
      await verify(await mailed()).expect(200);
      useNewTokens();
      const answer = await setup();
      expect([answer.status, answer.body]).toEqual([200, { mfaTicket: expect.any(String) }]);
      expect((await flow.mfaBridge.factors(answer.body.mfaTicket)).factors).toEqual([]);

      signedIn(ANA, { authTime: now() - 5 * MINUTE - 1 });
      expect((await setup()).body.code).toBe('REAUTH_REQUIRED');
    });

    it('off: a confirmation by mail is not enough, a second-factor code of the last 5 minutes is (AC-07)', async () => {
      enrol();
      const code = (ageSeconds: number) => new Date(Date.now() - ageSeconds * 1000).toISOString();
      for (const mfaVerifiedAt of [undefined, code(5 * MINUTE + 5)]) {
        signedIn(ANA, { authTime: now(), mfaVerifiedAt });
        const answer = await off();
        expect([answer.status, answer.body.code]).toEqual([403, 'REAUTH_REQUIRED']);
      }
      expect(gotrue.requests.map((r) => r.method)).not.toContain('DELETE');

      const removed = jest.spyOn(flow.supabase, 'deleteMfaFactor').mockResolvedValue(undefined);
      signedIn(ANA, { mfaVerifiedAt: code(4 * MINUTE) });
      expect((await off()).status).toBe(200);
      expect(removed).toHaveBeenCalledWith(ANA.id, 'factor-ana');
    });

    it('a person with a second factor cannot open the setup with a mailed code', async () => {
      enrol();
      signedIn(ANA, { authTime: now() });
      expect((await setup()).body.code).toBe('REAUTH_REQUIRED');
    });
  });

  describe('with a passkey (ALY-404 BR-06, AC-09, AC-11)', () => {
    let restore: () => void;
    beforeEach(() => {
      restore = turnPasskeysOn();
      flow.prisma.passkey.add({ user_id: ANA.id });
    });
    afterEach(() => restore());
    const setup = () => http().post('/auth/mfa/setup-session').send({});

    it('an organization that requires two steps: no code is mailed or taken, and a code alone opens nothing', async () => {
      const good = await mailed();
      flow.users[0].alsoIn = { status: 'active', mfa_required: true };
      for (const answer of [await ask(), await verify(good)]) {
        expect([answer.status, answer.body.code, answer.body.message]).toEqual([409, 'SECOND_FACTOR_REQUIRED', 'Confirm with your passkey.']);
      }
      expect(flow.mails).toHaveLength(1);
      expect(flow.jwt.sign).not.toHaveBeenCalled();

      signedIn(ANA, { authTime: now() });
      for (const answer of [await setup(), await endAll()]) expect([answer.status, answer.body.code]).toEqual([403, 'REAUTH_REQUIRED']);
      signedIn(ANA, { authTime: now(), mfaVerifiedAt: new Date().toISOString() });
      for (const answer of [await setup(), await endAll()]) expect(answer.status).toBeLessThan(300);
    });

    it('no organization requires two steps: a mailed code confirms, as without a passkey', async () => {
      await verify(await mailed()).expect(200);
      useNewTokens();
      expect((await setup()).status).toBe(200);
    });
  });

  describe('ending all sign-ins (BR-10)', () => {
    it('with a fresh confirmation everything ends, under its own name, without a mail', async () => {
      await verify(await mailed()).expect(200);
      useNewTokens();
      const open = flow.provider.session(flow.provider.accounts.get(ANA.id)!, 'aal1', []).access_token;
      const mark = flow.devices.issue(ANA.id);
      await new Promise((resolve) => setTimeout(resolve, 2));
      const answer = await endAll();
      expect([answer.status, answer.text]).toEqual([204, '']);
      expect(flow.users[0].sessions_valid_from).toBeInstanceOf(Date);
      expect(flow.ended).toEqual([`tokens of ${ANA.id}`, 'grant-1', `tokens of ${ANA.id}`, 'grant-1', `push of ${ANA.id}`]);
      expect(flow.provider.accounts.get(ANA.id)!.sessions.has(open)).toBe(false);
      expect(flow.audit).toEqual([expect.objectContaining({ action: 'SESSIONS_END_ALL', user_id: ANA.id })]);
      expect(await flow.devices.accountOf(mark, ANA.email)).toBeNull();
      expect(flow.mails).toHaveLength(1); // only the code
    });

    it('without one it refuses and ends nothing; a second factor must be fresh too', async () => {
      expect((await endAll()).body.code).toBe('REAUTH_REQUIRED');
      enrol();
      signedIn(ANA, { authTime: now() });
      expect((await endAll()).body.code).toBe('REAUTH_REQUIRED');
      signedIn(ANA, { authTime: now(), mfaVerifiedAt: new Date().toISOString() });
      expect(flow.ended).toEqual([]);
      expect((await endAll()).status).toBe(204);
    });

    it('a failing provider is a 503, never a success', async () => {
      signedIn(ANA, { authTime: now() });
      flow.provider.broken.add('link');
      expect((await endAll()).status).toBe(503);
      expect(flow.audit).toEqual([]);
    });
  });

  describe('wrong second-factor codes (BR-10)', () => {
    const session = { accessToken: '', refreshToken: 'r' };
    beforeEach(() => {
      enrol();
      session.accessToken = flow.provider.session(flow.provider.accounts.get(ANA.id)!, 'aal1', []).access_token;
      jest.spyOn(flow.supabase, 'refreshSupabaseSession').mockImplementation(async () => ({ ...session }));
      return flow.tickets.rememberSudoSession(ANA.id, 'r');
    });
    const sudoTicket = async () => (await flow.mfaBridge.sudoStart(flow.session.user as never)).mfaTicket;
    const loginTicket = () => flow.tickets.issue({ userId: ANA.id, purpose: 'login_mfa', session: { ...session } });
    const guess = (ticket: string, code: string) => flow.mfaBridge.verify(ticket, undefined, code).then(() => 200, (e) => e.status as number);
    async function lock(ticket: () => Promise<string>) {
      const answers: number[] = [];
      for (let t = 0; t < 2; t += 1) {
        const open = await ticket();
        for (let i = 0; i < 5; i += 1) answers.push(await guess(open, '000000'));
      }
      expect(answers).toEqual(Array(10).fill(401));
      expect(await guess(await ticket(), TOTP)).toBe(429);
    }

    it('a locked confirmation in one session leaves sign-in, and confirming and ending all from another session, working', async () => {
      const first = signedIn(ANA);
      await lock(sudoTicket);

      expect(await guess(await loginTicket(), TOTP)).toBe(200);
      signedIn(ANA, { sessionStart: first + 10 });
      const other = await sudoTicket();
      expect(await guess(other, TOTP)).toBe(200);
      const sudo = await http().post('/auth/mfa/sudo-verify').send({ mfaTicket: other });
      expect([sudo.status, sudo.body.message]).toEqual([200, undefined]);
      useNewTokens();
      expect((await endAll()).status).toBe(204);

      signedIn(ANA, { sessionStart: first });
      expect(await guess(await sudoTicket(), TOTP)).toBe(429);
    });

    it('a locked sign-in leaves the confirmations of a signed-in session working', async () => {
      await lock(loginTicket);
      expect(await guess(await sudoTicket(), TOTP)).toBe(200);
      expect(await guess(await loginTicket(), TOTP)).toBe(429);
    });
  });
});
