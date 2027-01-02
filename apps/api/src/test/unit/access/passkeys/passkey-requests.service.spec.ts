import { PasskeyRequestsService, type PasskeyPurpose } from '../../../../access/passkeys/passkey-requests.service.js';
import { PasskeyTable } from '../../../support/passkey-table.js';
import { MemoryBridgeStore, captureLogs, findLeaks, type LogCapture } from '../auth-bridge/fake-gotrue.js';

const ANA = { id: '11111111-1111-4111-8111-111111111111', email: 'ana@example.test', name: 'Ana' };
const BEN = '22222222-2222-4222-8222-222222222222';
const INVALID = { status: 401, response: { code: 'PASSKEY_INVALID', message: 'This passkey did not work. Try again or sign in another way.' } };
const MINUTE = 60_000;

describe('passkey requests (ALY-404 AC-05, D-13, D-18, NFR-04)', () => {
  let store: MemoryBridgeStore;
  let requests: PasskeyRequestsService;
  let logs: LogCapture;
  const passkey = new PasskeyTable().add({ user_id: ANA.id, credential_id: 'AQID', transports: ['internal'] });
  const caller = { userId: ANA.id, sessionStart: 1000 };

  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, PASSKEY_RP_ID: 'app.example.test', FRONTEND_URL: 'https://app.example.test/hq', AUTH_LEGACY_SUPABASE_TOKENS_ENABLED: '' });
    store = new MemoryBridgeStore();
    requests = new PasskeyRequestsService(store as never);
    logs = captureLogs();
  });
  afterEach(() => {
    logs.restore();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** One open request of each kind, all of Ana. */
  const open = async () => ({
    sign_in: await requests.openSignIn(),
    confirm: await requests.openConfirmation(caller, [passkey]),
    register: await requests.openRegistration(ANA, [passkey]),
  });
  const callerOf = (purpose: PasskeyPurpose) => (purpose === 'sign_in' ? undefined : caller);

  it('a sign-in names no account and no passkey, and asks the device to check the person', async () => {
    const { requestId, options } = await requests.openSignIn();
    expect(requestId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.parse(JSON.stringify(options))).toEqual({
      rpId: 'app.example.test', challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), timeout: 5 * MINUTE, userVerification: 'required',
    });
  });

  it('a confirmation lists the passkeys of the caller', async () => {
    const { options } = await requests.openConfirmation(caller, [passkey]);
    expect(options).toMatchObject({ userVerification: 'required', allowCredentials: [{ id: 'AQID', transports: ['internal'], type: 'public-key' }] });
  });

  it('a registration asks for a passkey that the device can list, without attestation, and leaves out the ones it has', async () => {
    const { options } = await requests.openRegistration(ANA, [passkey]);
    expect(options).toMatchObject({
      rp: { name: 'Allye', id: 'app.example.test' },
      user: { id: Buffer.from(ANA.id).toString('base64url'), name: ANA.email, displayName: 'Ana' },
      attestation: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: [{ id: 'AQID', type: 'public-key' }],
    });
    expect(options.pubKeyCredParams.map(({ alg }) => alg)).toEqual([-8, -7, -257]);
  });

  it.each(['sign_in', 'confirm', 'register'] as const)('%s: the challenge comes back once, and only for its own purpose', async (purpose) => {
    const first = await open();
    await expect(requests.take(purpose, first[purpose].requestId, callerOf(purpose))).resolves.toBe(first[purpose].options.challenge);
    await expect(requests.take(purpose, first[purpose].requestId, callerOf(purpose))).rejects.toMatchObject(INVALID);

    for (const other of (['sign_in', 'confirm', 'register'] as const).filter((name) => name !== purpose)) {
      const { requestId } = (await open())[other];
      await expect(requests.take(purpose, requestId, callerOf(purpose))).rejects.toMatchObject(INVALID);
      // the wrong use ended it too
      await expect(requests.take(other, requestId, callerOf(other))).rejects.toMatchObject(INVALID);
    }
  });

  it('a request of somebody else is refused, and a confirmation also in another sign-in of the same person', async () => {
    for (const purpose of ['confirm', 'register'] as const) {
      await expect(requests.take(purpose, (await open())[purpose].requestId, { ...caller, userId: BEN })).rejects.toMatchObject(INVALID);
    }
    await expect(requests.take('confirm', (await open()).confirm.requestId, { ...caller, sessionStart: 2000 })).rejects.toMatchObject(INVALID);
    await expect(requests.take('register', (await open()).register.requestId, { ...caller, sessionStart: 2000 })).resolves.toEqual(expect.any(String));
  });

  it('a request ends after 5 minutes', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const { requestId } = await requests.openSignIn();
    const { requestId: late } = await requests.openSignIn();
    jest.setSystemTime(Date.now() + 5 * MINUTE - 1);
    await expect(requests.take('sign_in', requestId)).resolves.toEqual(expect.any(String));
    jest.setSystemTime(Date.now() + 1);
    await expect(requests.take('sign_in', late)).rejects.toMatchObject(INVALID);
  });

  it.each([undefined, null, 7, {}, '', 'short', 'A'.repeat(43), 'A'.repeat(100_000), `${'A'.repeat(42)}'`])('refuses the request id %#', async (requestId) => {
    await expect(requests.take('sign_in', requestId)).rejects.toMatchObject(INVALID);
  });

  it('a store that is down is a 503, never "wrong"', async () => {
    store.consume = async () => Promise.reject(Object.assign(new Error('down'), { status: 503 }));
    await expect(requests.take('sign_in', 'A'.repeat(43))).rejects.toMatchObject({ status: 503 });
  });

  it('keeps the id of a request only as a hash, and logs the reason without the request or a person', async () => {
    const { requestId, options } = await requests.openConfirmation(caller, [passkey]);
    expect(JSON.stringify([...store.rows])).not.toContain(requestId);
    await expect(requests.take('sign_in', requestId)).rejects.toMatchObject(INVALID);
    expect(logs.calls().find(({ channel }) => channel === 'LoggerService.logWarn')?.args).toEqual([
      'auth.rejected', { service: 'Passkeys', data: { event: 'auth.rejected', method: 'passkey', purpose: 'sign_in', reason: 'request' } },
    ]);
    expect(findLeaks(logs.text(), [requestId, options.challenge, ANA.id, 'AQID'])).toEqual([]);
  });

  it('without the setting nothing opens: 404 PASSKEYS_DISABLED', async () => {
    process.env.PASSKEY_RP_ID = '';
    const off = { status: 404, response: { code: 'PASSKEYS_DISABLED' } };
    await expect(requests.openSignIn()).rejects.toMatchObject(off);
    await expect(requests.openConfirmation(caller, [passkey])).rejects.toMatchObject(off);
    await expect(requests.openRegistration(ANA, [])).rejects.toMatchObject(off);
    expect(store.rows.size).toBe(0);
  });
});
