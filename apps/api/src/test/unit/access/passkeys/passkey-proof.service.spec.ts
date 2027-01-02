import { execFileSync } from 'node:child_process';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PasskeyProofService } from '../../../../access/passkeys/passkey-proof.service.js';
import { PasskeyRequestsService } from '../../../../access/passkeys/passkey-requests.service.js';
import { PasskeysRepository } from '../../../../access/passkeys/passkeys.repository.js';
import { PasskeyTable } from '../../../support/passkey-table.js';
import { SoftPasskey, type Behavior } from '../../../support/soft-passkey.js';
import { MemoryBridgeStore, captureLogs, findLeaks, type LogCapture } from '../auth-bridge/fake-gotrue.js';

const ORIGIN = 'https://app.example.test';
const ANA = { id: '11111111-1111-4111-8111-111111111111', email: 'ana@example.test', name: 'Ana' };
const BEN = { id: '22222222-2222-4222-8222-222222222222', email: 'ben@example.test', name: 'Ben' };
type DeviceAnswer = ReturnType<SoftPasskey['use']>;
const CALLER = { userId: ANA.id, sessionStart: 1000 };
const INVALID = { status: 401, response: { statusCode: 401, code: 'PASSKEY_INVALID', message: 'This passkey did not work. Try again or sign in another way.' } };

describe('passkey proofs (ALY-404 BR-02, BR-13, BR-15, AC-05, NFR-01, NFR-04)', () => {
  let store: MemoryBridgeStore;
  let table: PasskeyTable;
  let requests: PasskeyRequestsService;
  let proofs: PasskeyProofService;
  let logs: LogCapture;
  let network: jest.SpyInstance;

  beforeEach(() => {
    jest.replaceProperty(process, 'env', { ...process.env, PASSKEY_RP_ID: 'app.example.test', FRONTEND_URL: `${ORIGIN}/hq`, AUTH_LEGACY_SUPABASE_TOKENS_ENABLED: '' });
    store = new MemoryBridgeStore();
    table = new PasskeyTable();
    requests = new PasskeyRequestsService(store as never);
    proofs = new PasskeyProofService(requests, new PasskeysRepository({ passkey: table } as never));
    logs = captureLogs();
    network = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'));
  });
  afterEach(() => {
    expect(network).not.toHaveBeenCalled();
    logs.restore();
    jest.restoreAllMocks();
  });

  const reasons = () => logs.calls().filter(({ args }) => args[0] === 'auth.rejected').map(({ args }) => (args[1] as { data: { reason: string } }).data.reason);

  async function register(device: SoftPasskey, person = ANA, behavior: Behavior = {}) {
    const { requestId, options } = await requests.openRegistration(person, []);
    const proved = await proofs.proveRegistration(person.id, { requestId, response: device.register(options as never, behavior) });
    return table.add({ ...(proved as object), user_id: person.id });
  }
  async function signIn(device: SoftPasskey, behavior: Behavior = {}, change: (answer: DeviceAnswer) => unknown = (answer) => answer) {
    const { requestId, options } = await requests.openSignIn();
    return proofs.proveSignIn({ requestId, response: change(device.use(options, behavior)) });
  }
  async function confirm(device: SoftPasskey, behavior: Behavior = {}, caller = CALLER) {
    const { requestId, options } = await requests.openConfirmation(caller, []);
    return proofs.proveConfirmation(caller, { requestId, response: device.use(options, behavior) });
  }

  describe('registration', () => {
    it.each(['ES256', 'EdDSA', 'RS256'] as const)('a key of %s is proved, and then signs in', async (algorithm) => {
      const device = new SoftPasskey(ORIGIN, algorithm);
      const row = await register(device);
      expect(row).toMatchObject({ rp_id: 'app.example.test', credential_id: device.credentialId, counter: 0n, transports: ['internal', 'hybrid'], device_type: 'singleDevice', backed_up: false });
      await expect(signIn(device)).resolves.toEqual({ passkeyId: row.id, userId: ANA.id });
    });

    it('a synced passkey is accepted, and told apart', async () => {
      expect(await register(new SoftPasskey(ORIGIN), ANA, { synced: true })).toMatchObject({ device_type: 'multiDevice', backed_up: true });
    });

    it.each<[string, Behavior]>([
      ['no check of the person', { checkedPerson: false }],
      ['another address', { origin: 'https://app.example.invalid' }],
      ['a page inside a page of another address', { crossOrigin: true }],
      ['another environment', { rpId: 'example.test' }],
      ['an older challenge', { challenge: 'AAAA' }],
      ['the answer of a sign-in', { type: 'webauthn.get' }],
      ['an unknown attestation', { attestation: { format: 'other', statement: new Map() } }],
      ['a false attestation of itself', { attestation: { format: 'packed', statement: new Map<string, number | Buffer>([['alg', -7], ['sig', Buffer.from('x')]]) } }],
    ])('%s is refused', async (_what, behavior) => {
      await expect(register(new SoftPasskey(ORIGIN), ANA, behavior)).rejects.toMatchObject(INVALID);
      expect(table.rows).toEqual([]);
    });

    it('a right statement of the maker is refused too: its certificates may name addresses to fetch', async () => {
      const folder = mkdtempSync(join(tmpdir(), 'passkey-maker-'));
      try {
        const [key, certificate] = [join(folder, 'key.pem'), join(folder, 'certificate.pem')];
        execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '2', '-keyout', key, '-out', certificate,
          '-subj', '/C=US/O=Example/OU=Authenticator Attestation/CN=Example', '-addext', 'basicConstraints=critical,CA:FALSE'], { stdio: 'ignore' });
        const maker = { key: createPrivateKey(readFileSync(key)), certificate: new X509Certificate(readFileSync(certificate)).raw };
        await expect(register(new SoftPasskey(ORIGIN), ANA, { maker })).rejects.toMatchObject(INVALID);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    });

    it('a kind of key that we did not ask for is refused', async () => {
      await expect(register(new SoftPasskey(ORIGIN, 'ES384'))).rejects.toMatchObject(INVALID);
    });

    it('a passkey that is stored already: 409 for its own person, and the one refusal for somebody else', async () => {
      const device = new SoftPasskey(ORIGIN);
      await register(device);
      await expect(register(device)).rejects.toMatchObject({ status: 409, response: { code: 'PASSKEY_ALREADY_REGISTERED', message: 'This device already has a passkey for your account.' } });
      await expect(register(device, BEN)).rejects.toMatchObject(INVALID);
      expect(table.rows).toHaveLength(1);

      table.rows[0].rp_id = 'beta.example.test'; // stored by another host of a copied database
      await expect(register(device, BEN)).rejects.toMatchObject(INVALID);
      expect(reasons()).toEqual(['owner', 'owner']);
      expect(findLeaks(logs.text(), [device.credentialId, ANA.id, BEN.id])).toEqual([]);
    });
  });

  describe('sign-in', () => {
    let device: SoftPasskey;
    beforeEach(async () => {
      device = new SoftPasskey(ORIGIN);
      await register(device);
    });

    it('proves whose passkey it is, and keeps the counter and the time', async () => {
      device.counter = 5;
      const before = Date.now();
      await expect(signIn(device)).resolves.toEqual({ passkeyId: table.rows[0].id, userId: ANA.id });
      expect(table.rows[0].counter).toBe(5n);
      expect(table.rows[0].last_used_at!.getTime()).toBeGreaterThanOrEqual(before);
    });

    it.each<[string, Behavior, string]>([
      ['no check of the person', { checkedPerson: false }, 'proof'],
      ['another address', { origin: 'https://app.example.invalid' }, 'proof'],
      ['a page inside a page of another address', { crossOrigin: true }, 'proof'],
      ['a subdomain', { origin: 'https://beta.app.example.test' }, 'proof'],
      ['another environment', { rpId: 'example.test' }, 'proof'],
      ['an older challenge', { challenge: 'AAAA' }, 'proof'],
      ['the answer of a registration', { type: 'webauthn.create' }, 'proof'],
      ['another person', { userId: BEN.id }, 'owner'],
      ['no person', { userId: null }, 'owner'],
    ])('%s is refused', async (_what, behavior, reason) => {
      await expect(signIn(device, behavior)).rejects.toMatchObject(INVALID);
      expect(reasons()).toEqual([reason]);
      expect(table.rows[0].last_used_at).toBeNull();
    });

    it('a signature of another key is refused, also with the identifier of the stored passkey', async () => {
      const stranger = new SoftPasskey(ORIGIN);
      Object.assign(stranger, { credentialId: device.credentialId, userId: ANA.id });
      await expect(signIn(stranger)).rejects.toMatchObject(INVALID);
      expect(reasons()).toEqual(['proof']);
    });

    it('an unknown passkey, a removed one and one of another environment get the same answer', async () => {
      const stranger = new SoftPasskey(ORIGIN);
      stranger.userId = ANA.id;
      await expect(signIn(stranger)).rejects.toMatchObject(INVALID);
      table.rows[0].rp_id = 'beta.example.test';
      await expect(signIn(device)).rejects.toMatchObject(INVALID);
      table.rows.length = 0;
      await expect(signIn(device)).rejects.toMatchObject(INVALID);
      expect(reasons()).toEqual(['unknown', 'unknown', 'unknown']);
    });

    it('a counter that goes back or stands still is refused; a device that always says 0 works', async () => {
      await signIn(device);
      await signIn(device);
      device.counter = 5;
      await signIn(device);
      for (const counter of [5, 4, 0]) {
        device.counter = counter;
        await expect(signIn(device)).rejects.toMatchObject(INVALID);
      }
      expect(reasons()).toEqual(['counter', 'counter', 'counter']);
      expect(table.rows[0].counter).toBe(5n);
    });

    it('of two proofs with the same counter at the same time one wins', async () => {
      device.counter = 1;
      const results = await Promise.allSettled([signIn(device), signIn(device)]);
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(reasons()).toEqual(['counter']);
    });

    it('a failed check ends its request, so the right answer needs a new one', async () => {
      const { requestId, options } = await requests.openSignIn();
      await expect(proofs.proveSignIn({ requestId, response: device.use(options, { checkedPerson: false }) })).rejects.toMatchObject(INVALID);
      await expect(proofs.proveSignIn({ requestId, response: device.use(options) })).rejects.toMatchObject(INVALID);
      expect(reasons()).toEqual(['proof', 'request']);
      await expect(signIn(device)).resolves.toMatchObject({ userId: ANA.id });
    });

    it.each<[string, (answer: DeviceAnswer) => unknown]>([
      ['nothing', () => undefined],
      ['a text', () => 'x'],
      ['a list', () => []],
      ['no answer of the device', ({ response: _gone, ...rest }) => rest],
      ['a number for an identifier', (answer) => ({ ...answer, id: 7, rawId: 7 })],
      ['two identifiers', (answer) => ({ ...answer, rawId: 'AAAA' })],
      ['another type', (answer) => ({ ...answer, type: 'password' })],
      ['an identifier that is too long', (answer) => ({ ...answer, id: 'A'.repeat(1365), rawId: 'A'.repeat(1365) })],
      ['a signature that is a list', (answer) => ({ ...answer, response: { ...answer.response, signature: ['A'] } })],
      ['a signature that is not base64url', (answer) => ({ ...answer, response: { ...answer.response, signature: '***' } })],
      ['client data that is no JSON', (answer) => ({ ...answer, response: { ...answer.response, clientDataJSON: 'AAAA' } })],
      ['client data that is null', (answer) => ({ ...answer, response: { ...answer.response, clientDataJSON: Buffer.from('null').toString('base64url') } })],
      ['device data that is cut', (answer) => ({ ...answer, response: { ...answer.response, authenticatorData: 'AAAA' } })],
      ['device data that is huge', (answer) => ({ ...answer, response: { ...answer.response, authenticatorData: 'A'.repeat(1_000_000) } })],
      ['a person that is an object', (answer) => ({ ...answer, response: { ...answer.response, userHandle: {} } })],
    ])('a malformed or oversized answer is a 401, never a 500: %s', async (_what, change) => {
      await expect(signIn(device, {}, change)).rejects.toMatchObject(INVALID);
    });

    it('a database that is down is a 503, and its text is not logged', async () => {
      table.isDown = true;
      await expect(signIn(device)).rejects.toMatchObject({ status: 503, response: { code: 'AUTH_UNAVAILABLE' } });
      expect(logs.text()).not.toContain('the database is down');
    });

    it('no log holds a request, a challenge, a signature or an identifier', async () => {
      const { requestId, options } = await requests.openSignIn();
      const response = device.use(options, { origin: 'https://app.example.invalid' });
      await expect(proofs.proveSignIn({ requestId, response })).rejects.toMatchObject(INVALID);
      expect(findLeaks(logs.text(), [requestId, options.challenge, device.credentialId, response.response.signature, ANA.id])).toEqual([]);
    });
  });

  describe('confirmation', () => {
    let device: SoftPasskey;
    beforeEach(async () => {
      device = new SoftPasskey(ORIGIN);
      await register(device);
    });

    it('a passkey of the caller confirms, also when the device does not name the person', async () => {
      await expect(confirm(device)).resolves.toEqual({ passkeyId: table.rows[0].id, userId: ANA.id });
      await expect(confirm(device, { userId: null })).resolves.toMatchObject({ userId: ANA.id });
    });

    it('another person is refused: as the named one, and as the owner of the passkey', async () => {
      await expect(confirm(device, { userId: BEN.id })).rejects.toMatchObject(INVALID);
      for (const userId of [null, ANA.id]) {
        await expect(confirm(device, { userId }, { userId: BEN.id, sessionStart: 1000 })).rejects.toMatchObject(INVALID);
      }
      expect(reasons()).toEqual(['owner', 'owner', 'owner']);
    });

    it('needs the check of the person, and a request of a confirmation', async () => {
      await expect(confirm(device, { checkedPerson: false })).rejects.toMatchObject(INVALID);
      const { requestId, options } = await requests.openSignIn();
      await expect(proofs.proveConfirmation(CALLER, { requestId, response: device.use(options) })).rejects.toMatchObject(INVALID);
      const other = await requests.openConfirmation(CALLER, []);
      await expect(proofs.proveSignIn({ requestId: other.requestId, response: device.use(other.options) })).rejects.toMatchObject(INVALID);
      expect(reasons()).toEqual(['proof', 'request', 'request']);
    });
  });
});
