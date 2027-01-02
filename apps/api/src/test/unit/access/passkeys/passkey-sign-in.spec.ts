jest.mock('../../../../config/environments.js', () => ({ getFrontendUrl: () => 'https://app.test.com', env: {} }));

import { Test } from '@nestjs/testing';
import { PasskeySignInController } from '../../../../access/passkeys/passkey-sign-in.controller.js';
import { PasskeysModule } from '../../../../access/passkeys/passkeys.module.js';
import { isRefusedWhenReadOnly } from '../../../../access/permissions/read-only-routes.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { TEST_TENANT_ID } from '../../../factories.js';
import type { Behavior, SoftPasskey } from '../../../support/soft-passkey.js';
import { FakeGoTrue, captureLogs, findLeaks, type LogCapture } from '../auth-bridge/fake-gotrue.js';
import { ANA, BEN, INVALID, ORIGIN, buildPasskeyFlow, now, type PasskeyFlow } from './passkeys.harness.js';

describe('sign in with a passkey (ALY-404 BR-03, BR-13, AC-02, AC-05, AC-06, NFR-01, NFR-04)', () => {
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
  });
  afterEach(async () => {
    await flow.close();
    logs.restore();
    jest.restoreAllMocks();
  });

  const open = async () => (await flow.http().post('/auth/passkeys/sign-in/options').expect(200)).body;
  const send = (body: object) => flow.http().post('/auth/passkeys/sign-in/verify').send(body);
  async function signIn(behavior: Behavior = {}, more: object = {}) {
    const { requestId, options } = await open();
    return send({ requestId, response: device.use(options, behavior), ...more });
  }
  const reasons = () => logs.calls().filter(({ args }) => args[0] === 'auth.rejected').map(({ args }) => (args[1] as { data: { reason: string } }).data.reason);

  it('signs in with both factors and a new session, without a call to the sign-in provider', async () => {
    const before = now();
    const answer = await signIn();
    const after = now();
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ accessToken: 'api-access-token', refreshToken: 'api-refresh-token', user: { id: ANA.id, tenantId: TEST_TENANT_ID }, tenant: { id: TEST_TENANT_ID }, permissions: ['projects:select'] });

    const { access, refresh } = flow.claims();
    expect(access.auth_time).toBeGreaterThanOrEqual(before);
    expect(access.auth_time).toBeLessThanOrEqual(after);
    expect(access).toMatchObject({ sub: ANA.id, tenantId: TEST_TENANT_ID, mfaVerifiedAt: new Date(access.auth_time * 1000).toISOString() });
    expect(access).not.toHaveProperty('session_start');
    expect(refresh).toMatchObject({ userId: ANA.id, authTime: access.auth_time, mfaVerifiedAt: access.mfaVerifiedAt });
    expect(refresh).not.toHaveProperty('sessionStart');
    expect(gotrue.requests).toEqual([]);
  });

  it('asks for no code of an authenticator app, and for none where the organization requires two steps', async () => {
    flow.provider.accounts.get(ANA.id)!.factors.push({ id: 'factor-ana', factor_type: 'totp', status: 'verified' });
    expect((await signIn()).body.accessToken).toBeDefined();
    flow.provider.accounts.get(ANA.id)!.factors.length = 0;
    flow.users[0].mfaRequired = true;
    expect((await signIn()).body.accessToken).toBeDefined();
    expect(gotrue.requests).toEqual([]);
  });

  it('the time of the sign-in is from before the check, so "Sign out everywhere" during it ends it too', async () => {
    const start = now();
    const prove = flow.proofs.proveSignIn.bind(flow.proofs);
    jest.spyOn(flow.proofs, 'proveSignIn').mockImplementation(async (answer) => {
      const proved = await prove(answer);
      jest.spyOn(Date, 'now').mockReturnValue((start + 30) * 1000);
      return proved;
    });
    await signIn();
    expect(flow.claims().access.auth_time).toBeLessThan(start + 30);
  });

  it.each<[string, Behavior]>([
    ['no check of the person', { checkedPerson: false }],
    ['another address', { origin: 'https://beta.app.example.test' }],
    ['another environment', { rpId: 'example.test' }],
    ['another person', { userId: BEN.id }],
  ])('%s: 401 PASSKEY_INVALID and no token', async (_what, behavior) => {
    const answer = await signIn(behavior);
    expect([answer.status, answer.body]).toEqual([401, INVALID]);
    expect(flow.jwt.sign).not.toHaveBeenCalled();
  });

  it('a request works once, and one of a confirmation never', async () => {
    const { requestId, options } = await open();
    const body = { requestId, response: device.use(options) };
    await send(body).expect(200);
    expect((await send(body)).body).toEqual(INVALID);
    const other = await flow.requests.openConfirmation({ userId: ANA.id, sessionStart: 1 }, []);
    expect((await send({ requestId: other.requestId, response: device.use(other.options) })).body).toEqual(INVALID);
    expect(flow.jwt.sign).toHaveBeenCalledTimes(1);
  });

  it.each<[string, object]>([
    ['nothing', {}],
    ['a list for a request', { requestId: ['a'], response: 7 }],
    ['an answer with 50 000 levels', { requestId: 'A'.repeat(43), response: 'DEEP' }],
  ])('a malformed body is refused like a wrong passkey: %s', async (_what, body) => {
    const text = JSON.stringify(body).replace('"DEEP"', '['.repeat(50_000) + ']'.repeat(50_000));
    const answer = await flow.http().post('/auth/passkeys/sign-in/verify').set('Content-Type', 'application/json').send(text);
    expect([answer.status, answer.body]).toEqual([401, INVALID]);
  });

  it.each(['deleted', 'suspended', 'invited', 'inactive'])('an account that is %s gets the refusal of a right password, and no token', async (status) => {
    flow.users[0].status = status;
    const answer = await signIn();
    const message = status === 'inactive' ? 'Please verify your email before logging in.' : 'User not found or inactive';
    expect([answer.status, answer.body.message]).toEqual([401, message]);
    expect(flow.jwt.sign).not.toHaveBeenCalled();
    expect(reasons()).toEqual(['status']);
  });

  it('a person whose only membership was deactivated, or who has none, gets the refusal of a right password', async () => {
    const find = flow.prisma.user.findUnique.getMockImplementation()!;
    flow.prisma.user.findUnique.mockImplementation(async (query: unknown) => {
      const row = await find(query);
      for (const membership of row?.tenant_users ?? []) membership.status = 'suspended';
      return row;
    });
    const suspended = await signIn();
    expect([suspended.status, suspended.body.code]).toEqual([401, 'MEMBERSHIP_INACTIVE']);
    flow.users[0].noOrganization = true;
    const none = await signIn();
    expect([none.status, none.body.message]).toEqual([401, 'User not associated with any organization']);
    expect(flow.jwt.sign).not.toHaveBeenCalled();
  });

  it('without an open organization, a live invite link of the person gives a pass and no token', async () => {
    flow.users[0].noOrganization = true;
    const link = await flow.links.issue('invite', ANA.id, { tenantId: 'other-organization' } as never);
    const answer = await signIn({}, { inviteLinkToken: link.linkToken });
    expect([answer.status, Object.keys(answer.body)]).toEqual([200, ['joinPass']]);
    expect(flow.jwt.sign).not.toHaveBeenCalled();

    const ofBen = await flow.links.issue('invite', BEN.id, { tenantId: 'other-organization' } as never);
    expect((await signIn({}, { inviteLinkToken: ofBen.linkToken })).status).toBe(401);
  });

  it('a database that is down is a 503', async () => {
    flow.prisma.user.findUnique.mockRejectedValue(new Error('down'));
    const answer = await signIn();
    expect([answer.status, answer.body.code]).toEqual([503, 'AUTH_UNAVAILABLE']);
  });

  it('logs who signed in, and never a request, a proof or an identifier', async () => {
    const { requestId, options } = await open();
    const response = device.use(options);
    const answer = await send({ requestId, response });
    expect(JSON.stringify(answer.body)).not.toContain(device.credentialId);
    expect(logs.calls().filter(({ args }) => args[0] === 'auth.passkey').map(({ args }) => args[1])).toEqual([
      expect.objectContaining({ user: { id: ANA.id }, data: { event: 'auth.passkey', action: 'sign_in', result: 'done' } }),
    ]);
    expect(findLeaks(logs.text(), [requestId, options.challenge, device.credentialId, response.response.signature])).toEqual([]);
  });

  it('opens the same question for everybody: no account and no passkey in it', async () => {
    const { requestId, options } = await open();
    expect(requestId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(options).toEqual({ rpId: 'app.example.test', challenge: expect.any(String), timeout: 300_000, userVerification: 'required' });
  });

  it('without the setting only the availability answers', async () => {
    expect((await flow.http().get('/auth/passkeys/availability').expect(200)).body).toEqual({ enabled: true });
    process.env.PASSKEY_RP_ID = '';
    expect((await flow.http().get('/auth/passkeys/availability').expect(200)).body).toEqual({ enabled: false });
    for (const path of ['options', 'verify']) {
      const answer = await flow.http().post(`/auth/passkeys/sign-in/${path}`).send({ more: 1 });
      expect([answer.status, answer.body.code]).toEqual([404, 'PASSKEYS_DISABLED']);
    }
  });

  it.each(['options', 'verify'] as const)('%s takes 10 requests a minute, and works in a read-only organization', (name) => {
    const handler = PasskeySignInController.prototype[name];
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(10);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
    expect(isRefusedWhenReadOnly({ method: 'POST', route: `/api/auth/passkeys/sign-in/${name}` }, 'POST', {})).toBe(false);
  });
});

describe('the start with passkeys (ALY-404 AC-18, D-14, D-15)', () => {
  const start = async (settings: Record<string, string>) => {
    jest.replaceProperty(process, 'env', { ...process.env, PASSKEY_RP_ID: 'app.example.test', FRONTEND_URL: `${ORIGIN}/hq`, AUTH_LEGACY_SUPABASE_TOKENS_ENABLED: '', ...settings });
    const module = await Test.createTestingModule({ imports: [PasskeysModule] }).useMocker(() => ({})).compile();
    const app = module.createNestApplication();
    await app.init();
    await app.close();
  };
  let warn: jest.SpyInstance;
  beforeEach(() => void (warn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined)));
  afterEach(() => jest.restoreAllMocks());

  it('stops on a wrong host, and with the old provider-token paths', async () => {
    await expect(start({ PASSKEY_RP_ID: 'example.test' })).rejects.toThrow('PASSKEY_RP_ID must be exactly the host of FRONTEND_URL');
    await expect(start({ AUTH_LEGACY_SUPABASE_TOKENS_ENABLED: 'true' })).rejects.toThrow('PASSKEY_RP_ID needs AUTH_LEGACY_SUPABASE_TOKENS_ENABLED to be off');
  });

  it('starts with a right setting and without one, and warns once when no notice can be mailed', async () => {
    await start({ PASSKEY_RP_ID: '' });
    await start({ AUTH_OWN_MAIL_ENABLED: 'true' });
    expect(warn).not.toHaveBeenCalled();
    await start({ AUTH_OWN_MAIL_ENABLED: 'false' });
    expect(warn.mock.calls.map(([event]) => event)).toEqual(['passkey_notice_unavailable']);
  });
});
