jest.mock('../../../../config/environments.js', () => ({ getFrontendUrl: () => 'https://app.test.com', env: {} }));

import { freshReauthRefusal } from '../../../../access/permissions/fresh-reauth.js';
import { isRefusedWhenReadOnly } from '../../../../access/permissions/read-only-routes.js';
import { stepUpRefusal } from '../../../../access/permissions/step-up.js';
import { PasskeyConfirmController } from '../../../../access/passkeys/passkey-confirm.controller.js';
import { TEST_TENANT_ID } from '../../../factories.js';
import type { Behavior, SoftPasskey } from '../../../support/soft-passkey.js';
import { FakeGoTrue, captureLogs, findLeaks, type LogCapture } from '../auth-bridge/fake-gotrue.js';
import { TOTP } from '../sign-in-code/code-flow.harness.js';
import { ANA, BEN, INVALID, buildPasskeyFlow, now, type PasskeyFlow } from './passkeys.harness.js';

describe('confirm with a passkey (ALY-404 BR-05, BR-06, AC-05, AC-07, AC-08, NFR-01, NFR-04)', () => {
  const gotrue = new FakeGoTrue();
  let flow: PasskeyFlow;
  let logs: LogCapture;
  let device: SoftPasskey;

  beforeAll(() => gotrue.start());
  afterAll(() => gotrue.close());
  beforeEach(async () => {
    gotrue.reset();
    logs = captureLogs();
    flow = await buildPasskeyFlow(gotrue);
    ({ device } = await flow.stored());
    flow.signedIn();
  });
  afterEach(async () => {
    await flow.close();
    logs.restore();
    jest.restoreAllMocks();
  });

  const open = () => flow.http().post('/auth/passkeys/confirm/options');
  const send = (body: object) => flow.http().post('/auth/passkeys/confirm/verify').send(body);
  async function confirm(behavior: Behavior = {}) {
    const { requestId, options } = (await open().expect(200)).body;
    return send({ requestId, response: device.use(options, behavior) });
  }
  const enrol = () => flow.provider.accounts.get(ANA.id)!.factors.push({ id: 'factor-ana', factor_type: 'totp', status: 'verified' });
  const reasons = () => logs.calls().filter(({ args }) => args[0] === 'auth.rejected').map(({ args }) => (args[1] as { data: { reason: string } }).data.reason);

  it('keeps the sign-in, the person and the organization, and makes both times new, without a call to the sign-in provider', async () => {
    const began = flow.signedIn(ANA, { tenantId: 'other-organization', mfaVerifiedAt: '2020-01-01T00:00:00.000Z' });
    flow.users[0].alsoIn = { status: 'active', mfa_required: true };
    const before = now();
    const answer = await confirm();
    const after = now();
    expect([answer.status, answer.body]).toEqual([200, { accessToken: 'api-access-token', refreshToken: 'api-refresh-token' }]);

    const { access, refresh } = flow.claims();
    expect(access).toMatchObject({ sub: ANA.id, email: ANA.email, tenantId: 'other-organization', session_start: began, mfaVerifiedAt: new Date(access.auth_time * 1000).toISOString() });
    expect(access.auth_time).toBeGreaterThanOrEqual(before);
    expect(access.auth_time).toBeLessThanOrEqual(after);
    expect(refresh).toMatchObject({ userId: ANA.id, tenantId: 'other-organization', sessionStart: began, authTime: access.auth_time, mfaVerifiedAt: access.mfaVerifiedAt });
    expect(gotrue.requests).toEqual([]);
  });

  it('names the passkeys of the caller on this server, and no other', async () => {
    await flow.stored(BEN);
    flow.prisma.passkey.add({ user_id: ANA.id, rp_id: 'beta.example.test' });
    const { options } = (await open().expect(200)).body;
    expect(options.allowCredentials.map(({ id }: { id: string }) => id)).toEqual([device.credentialId]);
    expect(options.userVerification).toBe('required');
  });

  it('a person without a passkey: 404 PASSKEY_NOT_FOUND', async () => {
    flow.signedIn(BEN);
    const answer = await open();
    expect([answer.status, answer.body.code]).toEqual([404, 'PASSKEY_NOT_FOUND']);
  });

  it.each<[string, Behavior]>([
    ['no check of the person', { checkedPerson: false }],
    ['another address', { origin: 'https://app.example.invalid' }],
    ['another person', { userId: BEN.id }],
  ])('%s: 401 PASSKEY_INVALID and no token', async (_what, behavior) => {
    const answer = await confirm(behavior);
    expect([answer.status, answer.body]).toEqual([401, INVALID]);
    expect(flow.jwt.sign).not.toHaveBeenCalled();
  });

  it('a passkey of somebody else, a request of another sign-in or of a sign-in, a used one and a malformed body are refused', async () => {
    const { device: ofBen } = await flow.stored(BEN);
    const foreign = (await open()).body;
    expect((await send({ requestId: foreign.requestId, response: ofBen.use(foreign.options) })).body).toEqual(INVALID);

    const mine = (await open()).body;
    flow.signedIn(ANA, { sessionStart: 1 });
    expect((await send({ requestId: mine.requestId, response: device.use(mine.options) })).body).toEqual(INVALID);

    const signIn = await flow.requests.openSignIn();
    expect((await send({ requestId: signIn.requestId, response: device.use(signIn.options) })).body).toEqual(INVALID);
    expect(flow.jwt.sign).not.toHaveBeenCalled();

    const good = (await open()).body;
    const body = { requestId: good.requestId, response: device.use(good.options) };
    await send(body).expect(200);
    expect((await send(body)).body).toEqual(INVALID);
    const deep = await flow.http().post('/auth/passkeys/confirm/verify').set('Content-Type', 'application/json').send(`{"response":${'['.repeat(50_000)}${']'.repeat(50_000)}}`);
    for (const answer of [deep, await send({})]) expect([answer.status, answer.body]).toEqual([401, INVALID]);
  });

  it.each<[string, () => void, string]>([
    ['a sign-in that ended meanwhile', () => void (flow.users[0].sessions_valid_from = new Date()), 'SESSION_ENDED'],
    ['an account that is no longer active', () => void (flow.users[0].status = 'suspended'), 'USER_INACTIVE'],
  ])('%s is refused as AuthGuard does, and gets no token', async (_what, change, code) => {
    const { requestId, options } = (await open()).body;
    change();
    const answer = await send({ requestId, response: device.use(options) });
    expect([answer.status, answer.body.code]).toEqual([401, code]);
    expect(flow.jwt.sign).not.toHaveBeenCalled();
    expect(reasons()).toEqual(['status']);
  });

  it.each(['pat', 'delegation', 'hook', 'execution', undefined])('refuses the principal %s, and opens and uses nothing', async (principal) => {
    const { requestId, options } = await flow.requests.openConfirmation({ userId: ANA.id, sessionStart: 1 }, []);
    flow.signedIn(ANA, { principal, sessionStart: 1 });
    for (const answer of [await open(), await send({ requestId, response: device.use(options) })]) {
      expect([answer.status, answer.body.code]).toEqual([403, 'INTERACTIVE_SESSION_REQUIRED']);
    }
    expect(flow.store.rows.size).toBe(1);
  });

  it('logs who confirmed, and never a request, a proof or an identifier', async () => {
    const { requestId, options } = (await open()).body;
    const response = device.use(options);
    await send({ requestId, response }).expect(200);
    expect(logs.calls().filter(({ args }) => args[0] === 'auth.passkey').map(({ args }) => args[1])).toEqual([
      expect.objectContaining({ user: { id: ANA.id }, data: { event: 'auth.passkey', action: 'confirm', result: 'done' } }),
    ]);
    expect(findLeaks(logs.text(), [requestId, options.challenge, device.credentialId, response.response.signature])).toEqual([]);
  });

  it('without the setting: 404 PASSKEYS_DISABLED', async () => {
    process.env.PASSKEY_RP_ID = '';
    for (const answer of [await open(), await send({})]) expect([answer.status, answer.body.code]).toEqual([404, 'PASSKEYS_DISABLED']);
  });

  it.each(['options', 'verify'] as const)('%s takes 10 requests a minute, and works in a read-only organization', (name) => {
    const handler = PasskeyConfirmController.prototype[name];
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(10);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
    expect(isRefusedWhenReadOnly({ method: 'POST', route: `/api/auth/passkeys/confirm/${name}` }, 'POST', {})).toBe(false);
  });

  describe('what one confirmation opens (AC-07)', () => {
    const setup = () => flow.others().post('/auth/mfa/setup-session').send({});
    const off = () => flow.others().delete('/auth/mfa/factor').send();
    const endAll = () => flow.others().post('/auth/sessions/end-all');
    const use = async () => {
      await confirm().then((answer) => expect(answer.status).toBe(200));
      flow.useNewTokens();
    };

    it('a passkey as the only proof: set-up of the authenticator app and "Sign out everywhere", which both refused before', async () => {
      flow.users[0].mfaRequired = true;
      for (const answer of [await setup(), await endAll()]) expect([answer.status, answer.body.code]).toEqual([403, 'REAUTH_REQUIRED']);
      await use();
      expect((await setup()).status).toBe(200);
      expect((await endAll()).status).toBe(204);
    });

    it('an authenticator app: it is turned off, and set up again with the same confirmation', async () => {
      enrol();
      flow.users[0].mfaRequired = true;
      expect((await off()).body.code).toBe('REAUTH_REQUIRED');
      await use();
      const removed = jest.spyOn(flow.supabase, 'deleteMfaFactor').mockImplementation(async () => void (flow.provider.accounts.get(ANA.id)!.factors.length = 0));
      expect((await off()).status).toBe(200);
      expect(removed).toHaveBeenCalledWith(ANA.id, 'factor-ana');
      expect((await setup()).status).toBe(200);
    });

    it('actions with the 2-hour window, and those that need a sign-in of the last 5 minutes', async () => {
      const person = { anyTenantMfaRequired: true, hasSecondFactor: true };
      expect(stepUpRefusal({ ...flow.session.user, ...person }, null)?.code).toBe('SUDO_REQUIRED');
      expect(freshReauthRefusal('jwt', flow.session.user!.authTime)?.code).toBe('REAUTH_REQUIRED');
      await use();
      expect(stepUpRefusal({ ...flow.session.user, ...person }, null)).toBeNull();
      expect(freshReauthRefusal('jwt', flow.session.user!.authTime)).toBeNull();
    });

    it('a switch to an organization that requires two steps', async () => {
      flow.users[0].alsoIn = { status: 'active', mfa_required: true };
      const switchTo = () => flow.authentication.switchOrganization(flow.session.user as never, { organizationId: 'other-organization', refreshToken: 'mine' });
      Object.assign(flow.jwt, { verifyToken: async () => ({ userId: ANA.id, sessionStart: flow.session.user!.sessionStart, authTime: flow.session.user!.authTime }) });
      await expect(switchTo()).rejects.toMatchObject({ response: { code: 'SUDO_REQUIRED' } });
      await use();
      await expect(switchTo()).resolves.toMatchObject({ accessToken: expect.any(String) });
      expect(flow.claims().access).toMatchObject({ tenantId: 'other-organization' });
    });
  });

  it('after a sign-in with a passkey, the code of the authenticator app confirms too, without a new sign-in (AC-21)', async () => {
    enrol();
    flow.signedIn(ANA, { mfaVerifiedAt: '2020-01-01T00:00:00.000Z' });
    const start = () => flow.others().post('/auth/mfa/sudo-verify');
    const { mfaTicket } = await flow.mfaBridge.sudoStart(flow.session.user as never);
    await expect(flow.mfaBridge.verify(mfaTicket, undefined, '000000')).rejects.toMatchObject({ response: { code: 'MFA_CODE_INVALID' } });
    expect((await start().send({ mfaTicket })).body.code).toBe('MFA_TICKET_INVALID');
    await flow.mfaBridge.verify(mfaTicket, undefined, TOTP);
    expect((await start().send({ mfaTicket })).status).toBe(200);
    expect(flow.claims().access).toMatchObject({ sub: ANA.id, tenantId: TEST_TENANT_ID, session_start: flow.session.user!.sessionStart });
  });
});
