jest.mock('../../../../config/environments.js', () => ({ getFrontendUrl: () => 'https://app.test.com', env: {} }));

import { setUserContext, getUserContext } from '../../../../common/cache/user-context.cache.js';
import { PasskeysController } from '../../../../access/passkeys/passkeys.controller.js';
import { isRefusedWhenReadOnly } from '../../../../access/permissions/read-only-routes.js';
import { SoftPasskey, type Behavior } from '../../../support/soft-passkey.js';
import { FakeGoTrue, captureLogs, findLeaks, type LogCapture } from '../auth-bridge/fake-gotrue.js';
import { ANA, BEN, INVALID, ORIGIN, buildPasskeyFlow, now, type PasskeyFlow } from './passkeys.harness.js';

describe('the passkeys of a person (ALY-404 BR-07 to BR-09, BR-11, BR-12, AC-01, AC-12, AC-25, NFR-04)', () => {
  const gotrue = new FakeGoTrue();
  let flow: PasskeyFlow;
  let logs: LogCapture;

  beforeAll(() => gotrue.start());
  afterAll(() => gotrue.close());
  beforeEach(async () => {
    gotrue.reset();
    logs = captureLogs();
    flow = await buildPasskeyFlow(gotrue);
    fresh();
  });
  afterEach(async () => {
    await flow.close();
    logs.restore();
    jest.restoreAllMocks();
  });

  /** A session confirmed just now; `more` may say with what. */
  const fresh = (more: object = {}, person = ANA) => flow.signedIn(person, { authTime: now(), ...more });
  const rows = () => flow.prisma.passkey.rows;
  const list = () => flow.http().get('/auth/passkeys');
  const open = () => flow.http().post('/auth/passkeys/registration/options');
  const send = (body: object) => flow.http().post('/auth/passkeys/registration/verify').send(body);
  const rename = (id: string, name: unknown) => flow.http().patch(`/auth/passkeys/${id}`).send({ name });
  const remove = (id: string) => flow.http().delete(`/auth/passkeys/${id}`);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const subjects = async () => (await settle(), flow.mails.map(({ to, subject }) => [to, subject]));
  const enrol = () => flow.provider.accounts.get(ANA.id)!.factors.push({ id: 'factor-ana', factor_type: 'totp', status: 'verified' });
  async function add(name: unknown = 'Phone', device = new SoftPasskey(ORIGIN), behavior: Behavior = {}) {
    const { requestId, options } = (await open().expect(200)).body;
    return send({ requestId, name, response: device.register(options, behavior) });
  }

  it('adds a passkey, lists it, mails the owner, and it signs in', async () => {
    setUserContext(ANA.id, { userId: ANA.id } as never);
    const device = new SoftPasskey(ORIGIN);
    const answer = await add('  My phone ', device, { synced: true });
    expect([answer.status, answer.body]).toEqual([201, { id: expect.any(String), name: 'My phone', createdAt: expect.any(String), lastUsedAt: null, synced: true }]);
    expect(rows()).toEqual([expect.objectContaining({ user_id: ANA.id, credential_id: device.credentialId, rp_id: 'app.example.test', name: 'My phone' })]);
    expect((await list().expect(200)).body).toEqual([answer.body]);
    expect(await subjects()).toEqual([[ANA.email, 'A passkey was added to your Allye account']]);
    expect(flow.mails[0].text).not.toContain('My phone');
    expect(flow.audit).toEqual([expect.objectContaining({ action: 'PASSKEY_ADDED', entity: 'user', entity_id: ANA.id, user_id: ANA.id })]);
    expect(getUserContext(ANA.id)).toBeNull();

    const { requestId, options } = await flow.requests.openSignIn();
    await expect(flow.proofs.proveSignIn({ requestId, response: device.use(options) })).resolves.toMatchObject({ userId: ANA.id });
    expect((await list()).body[0].lastUsedAt).toEqual(expect.any(String));
  });

  it('stores only the known ways to reach the device', async () => {
    const { requestId, options } = (await open().expect(200)).body;
    const made = new SoftPasskey(ORIGIN).register(options);
    const response = { ...made, response: { ...made.response, transports: ['internal', 'telepathy', 7, 'usb'] } };
    expect((await send({ requestId, name: 'Phone', response })).status).toBe(201);
    expect(rows()).toEqual([expect.objectContaining({ transports: ['internal', 'usb'] })]);
  });

  it('asks the device for a passkey of this person, and not one it has already', async () => {
    const { device } = await flow.stored();
    const { options } = (await open().expect(200)).body;
    expect(options.user).toMatchObject({ id: Buffer.from(ANA.id).toString('base64url'), name: ANA.email });
    expect(options.excludeCredentials.map(({ id }: { id: string }) => id)).toEqual([device.credentialId]);
  });

  it('lists only the own passkeys of this server, without a key or an identifier', async () => {
    const { row, device } = await flow.stored();
    await flow.stored(BEN);
    flow.prisma.passkey.add({ user_id: ANA.id, rp_id: 'beta.example.test' });
    const answer = await list().expect(200);
    expect(answer.body).toEqual([{ id: row.id, name: 'Laptop', createdAt: row.created_at.toISOString(), lastUsedAt: null, synced: false }]);
    expect(answer.text).not.toContain(device.credentialId);
  });

  describe('a confirmation at most 5 minutes old', () => {
    it.each<[string, object, () => void]>([
      ['an older sign-in', { authTime: now() - 301 }, () => undefined],
      ['an authenticator app and only a new password', {}, () => void enrol()],
      ['a passkey, an organization that requires two steps and only a new password', {}, () => void (flow.users[0].mfaRequired = true)],
    ])('%s: every change is refused and changes nothing', async (_what, session, change) => {
      const { row } = await flow.stored();
      change();
      fresh(session);
      for (const answer of [await open(), await send({ name: 'Phone' }), await rename(row.id, 'New'), await remove(row.id)]) {
        expect([answer.status, answer.body.code]).toEqual([403, 'REAUTH_REQUIRED']);
      }
      expect(rows()).toMatchObject([{ name: 'Laptop' }]);
      fresh({ ...session, authTime: now(), mfaVerifiedAt: new Date().toISOString() });
      expect((await rename(row.id, 'New')).status).toBe(200);
    });

    it('a request opened before a new confirmation still works after it, also in another sign-in; the refusal before did not use it', async () => {
      const device = new SoftPasskey(ORIGIN);
      const { requestId, options } = (await open().expect(200)).body;
      const body = { requestId, name: 'Phone', response: device.register(options) };
      fresh({ authTime: now() - 400 });
      expect((await send(body)).body.code).toBe('REAUTH_REQUIRED');
      fresh({ sessionStart: now() });
      expect((await send(body)).status).toBe(201);
      expect((await send(body)).body).toEqual(INVALID);
    });
  });

  describe('what is refused when a passkey is added (AC-25)', () => {
    const nothing = async () => {
      expect(rows().filter(({ name }) => name !== 'Laptop')).toEqual([]);
      expect(await subjects()).toEqual([]);
      expect(flow.audit).toEqual([]);
    };

    it('the 11th, at both steps; passkeys of another server do not count', async () => {
      for (let i = 0; i < 9; i += 1) flow.prisma.passkey.add({ user_id: ANA.id });
      flow.prisma.passkey.add({ user_id: ANA.id, rp_id: 'beta.example.test' });
      const { requestId, options } = (await open().expect(200)).body;
      flow.prisma.passkey.add({ user_id: ANA.id });
      const full = { statusCode: 409, code: 'PASSKEY_LIMIT', message: 'You can have up to 10 passkeys. Remove one first.' };
      expect((await open()).body).toEqual(full);
      expect((await send({ requestId, name: 'Phone', response: new SoftPasskey(ORIGIN).register(options) })).body).toEqual(full);
      await nothing();
    });

    it.each<[string, unknown]>([['empty', ''], ['of spaces', '   '], ['of 61 characters', 'n'.repeat(61)], ['missing', null], ['a number', 7], ['with a control character', 'a\u0000b']])('a name that is %s', async (_what, name) => {
      expect((await add(name)).status).toBe(400);
      await nothing();
    });

    it('but a name of 60 characters is taken', async () => {
      expect((await add('é'.repeat(59) + '🔑')).status).toBe(201);
    });

    it('a device that has a passkey of the account, also when another request stored it meanwhile; of somebody else the one refusal', async () => {
      const { device } = await flow.stored();
      const registered = { statusCode: 409, code: 'PASSKEY_ALREADY_REGISTERED', message: 'This device already has a passkey for your account.' };
      expect((await add('Phone', device)).body).toEqual(registered);
      const { device: ofBen } = await flow.stored(BEN);
      expect((await add('Phone', ofBen)).body).toEqual(INVALID);

      // the first look finds nothing, the insert does
      for (const [known, body] of [[device, registered], [ofBen, INVALID]] as const) {
        jest.spyOn(flow.repository, 'ownerOf').mockResolvedValueOnce(null);
        expect((await add('Phone', known)).body).toEqual(body);
      }
      await nothing();
    });

    it('an address that is not confirmed, at both steps', async () => {
      const { requestId, options } = (await open().expect(200)).body;
      flow.provider.accounts.get(ANA.id)!.confirmed = false;
      for (const answer of [await open(), await send({ requestId, name: 'Phone', response: new SoftPasskey(ORIGIN).register(options) })]) {
        expect([answer.status, answer.body.code]).toEqual([403, 'EMAIL_NOT_CONFIRMED']);
      }
      await nothing();
    });

    it('a request of another person or purpose, and a device that did not check the person', async () => {
      const ofBen = await flow.requests.openRegistration({ ...BEN, name: 'Ben' }, []);
      expect((await send({ requestId: ofBen.requestId, name: 'Phone', response: new SoftPasskey(ORIGIN).register(ofBen.options as never) })).body).toEqual(INVALID);
      const signIn = await flow.requests.openSignIn();
      expect((await send({ requestId: signIn.requestId, name: 'Phone', response: {} })).body).toEqual(INVALID);
      expect((await add('Phone', undefined, { checkedPerson: false })).body).toEqual(INVALID);
      await nothing();
    });

    it('an answer of the device with 50 000 levels, like a wrong one; the name is still checked', async () => {
      const { requestId } = (await open().expect(200)).body;
      const levels = '['.repeat(50_000) + ']'.repeat(50_000);
      const sendDeep = (body: object) => flow.http().post('/auth/passkeys/registration/verify').set('Content-Type', 'application/json').send(JSON.stringify(body).replace('"DEEP"', levels));
      for (const body of [{ requestId, name: 'Phone', response: 'DEEP' }, { requestId: 'DEEP', name: 'Phone', response: {} }]) {
        const answer = await sendDeep(body);
        expect([answer.status, answer.body]).toEqual([401, INVALID]);
      }
      for (const name of ['', 'DEEP']) expect((await sendDeep({ requestId, name, response: 'DEEP' })).status).toBe(400);
      await nothing();
    });

    it('a provider that does not answer is a 503', async () => {
      flow.provider.broken.add('read');
      expect((await open()).status).toBe(503);
    });
  });

  it('renames: the list shows it, and no mail goes out', async () => {
    const { row } = await flow.stored();
    const answer = await rename(row.id, ' Work laptop ');
    expect([answer.status, answer.body]).toEqual([200, { id: row.id, name: 'Work laptop', createdAt: row.created_at.toISOString(), lastUsedAt: null, synced: false }]);
    expect((await list()).body).toEqual([answer.body]);
    for (const name of ['', 'n'.repeat(61)]) expect((await rename(row.id, name)).status).toBe(400);
    expect(await subjects()).toEqual([]);
  });

  it('removes: refused from that moment, with a mail, and open sign-ins go on', async () => {
    const { row, device } = await flow.stored();
    const before = await flow.requests.openSignIn();
    setUserContext(ANA.id, { userId: ANA.id } as never);
    const answer = await remove(row.id);
    expect([answer.status, answer.text]).toEqual([204, '']);
    await expect(flow.proofs.proveSignIn({ requestId: before.requestId, response: device.use(before.options) })).rejects.toMatchObject({ response: INVALID });
    expect((await list()).body).toEqual([]);
    expect(await subjects()).toEqual([[ANA.email, 'A passkey was removed from your Allye account']]);
    expect(flow.audit).toEqual([expect.objectContaining({ action: 'PASSKEY_REMOVED', entity: 'user', entity_id: ANA.id, user_id: ANA.id })]);
    expect(flow.users[0].sessions_valid_from).toBeUndefined();
    expect(getUserContext(ANA.id)).toBeNull();
  });

  it('a passkey of another person or server, and an unknown one, are not found and stay', async () => {
    const { row } = await flow.stored(BEN);
    const elsewhere = flow.prisma.passkey.add({ user_id: ANA.id, rp_id: 'beta.example.test' });
    for (const id of [row.id, elsewhere.id, '33333333-3333-4333-8333-333333333333']) {
      for (const answer of [await rename(id, 'Mine'), await remove(id)]) expect([answer.status, answer.body.code]).toEqual([404, 'PASSKEY_NOT_FOUND']);
    }
    expect(rows().map(({ name }) => name)).toEqual(['Laptop', 'Laptop']);
    expect(await subjects()).toEqual([]);
  });

  describe('the last proof where an organization requires two steps (BR-07)', () => {
    const last = { statusCode: 409, code: 'PASSKEY_LAST_FACTOR', message: 'Your organization requires two-step verification. Add another passkey or an authenticator app first.' };
    beforeEach(() => {
      flow.users[0].alsoIn = { status: 'active', mfa_required: true };
      fresh({ mfaVerifiedAt: new Date().toISOString() });
    });

    it('the last passkey stays; one of two goes', async () => {
      const [first, second] = [(await flow.stored()).row, (await flow.stored()).row];
      expect((await remove(first.id)).status).toBe(204);
      expect((await remove(second.id)).body).toEqual(last);
      expect(rows()).toHaveLength(1);
      expect(await subjects()).toHaveLength(1);
    });

    it('a passkey of another server is no proof here', async () => {
      const { row } = await flow.stored();
      flow.prisma.passkey.add({ user_id: ANA.id, rp_id: 'beta.example.test' });
      expect((await remove(row.id)).body).toEqual(last);
    });

    it('with an authenticator app the last one goes, and when that cannot be read nothing changes', async () => {
      const { row } = await flow.stored();
      flow.provider.broken.add('factors');
      expect((await remove(row.id)).status).toBe(503);
      expect(rows()).toHaveLength(1);
      flow.provider.broken.clear();
      enrol();
      expect((await remove(row.id)).status).toBe(204);
    });
  });

  it.each(['pat', 'delegation', 'hook', 'execution', undefined])('refuses the principal %s everywhere, and changes nothing', async (principal) => {
    const { row } = await flow.stored();
    fresh({ principal, mfaVerifiedAt: new Date().toISOString() });
    for (const answer of [await list(), await open(), await send({ name: 'Phone' }), await rename(row.id, 'New'), await remove(row.id)]) {
      expect([answer.status, answer.body.code]).toEqual([403, 'INTERACTIVE_SESSION_REQUIRED']);
    }
    expect(rows()).toMatchObject([{ name: 'Laptop' }]);
  });

  it('a database that is down is a 503', async () => {
    const { row } = await flow.stored();
    flow.prisma.passkey.isDown = true;
    for (const answer of [await list(), await open(), await rename(row.id, 'New'), await remove(row.id)]) expect(answer.status).toBe(503);
  });

  it('logs each change with its person, and never a name, a request, a proof or an identifier', async () => {
    const device = new SoftPasskey(ORIGIN);
    const { requestId, options } = (await open()).body;
    const response = device.register(options);
    const { id } = (await send({ requestId, name: 'Secret phone', response }).expect(201)).body;
    await rename(id, 'Secret laptop').expect(200);
    await remove(id).expect(204);
    const changes = logs.calls().filter(({ args }) => args[0] === 'auth.passkey').map(({ args }) => args[1] as { user: unknown; data: { action: string } });
    expect(changes.map(({ user, data }) => [user, data.action])).toEqual(['register', 'rename', 'remove'].map((action) => [{ id: ANA.id }, action]));
    expect(findLeaks(logs.text(), [requestId, options.challenge, device.credentialId, response.response.attestationObject, 'Secret phone', 'Secret laptop'])).toEqual([]);
  });

  it('without the setting: 404 PASSKEYS_DISABLED', async () => {
    const { row } = await flow.stored();
    process.env.PASSKEY_RP_ID = '';
    for (const answer of [await list(), await open(), await send({}), await rename(row.id, 'New'), await remove(row.id)]) {
      expect([answer.status, answer.body.code]).toEqual([404, 'PASSKEYS_DISABLED']);
    }
  });

  it.each([
    ['openRegistration', 5, 'POST', 'registration/options'],
    ['register', 5, 'POST', 'registration/verify'],
    ['rename', 10, 'PATCH', ':id'],
    ['remove', 10, 'DELETE', ':id'],
  ] as const)('%s takes %i requests a minute, and works in a read-only organization', (name, limit, method, path) => {
    const handler = PasskeysController.prototype[name];
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(limit);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60_000);
    expect(isRefusedWhenReadOnly({ method, route: `/api/auth/passkeys/${path}` }, method, {})).toBe(false);
  });
});
