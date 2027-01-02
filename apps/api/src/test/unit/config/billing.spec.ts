import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseBillingSettings, readBillingSettings } from '../../../config/billing.js';

const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, `../../fixtures/billing-contract/${name}.json`), 'utf8'));
const publicX = () => generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x as string;
const requestJwk = { ...generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }), kid: 'api-1' };
const first = { kid: 'billing-1', generation: 1, x: publicX() };
const good = {
  BILLING_URL: 'https://billing.example.test',
  BILLING_REQUEST_SIGNING_KEY: JSON.stringify(requestJwk),
  BILLING_ENTITLEMENT_PUBLIC_KEYS: JSON.stringify([first, { kid: 'billing-2', generation: 2, x: publicX() }]),
  BILLING_READ_ONLY_ENFORCED: 'true',
};
const withKeys = (...keys: unknown[]) => ({ ...good, BILLING_ENTITLEMENT_PUBLIC_KEYS: JSON.stringify(keys) });
const withRequestKey = (changes: object) => ({ ...good, BILLING_REQUEST_SIGNING_KEY: JSON.stringify({ ...requestJwk, ...changes }) });
/** The message, after the proof that it holds no value. */
const refusal = (env: Record<string, string | undefined>): string => {
  try {
    parseBillingSettings(env);
  } catch (error) {
    const { message } = error as Error;
    for (const value of [...Object.values(env), requestJwk.d, first.x]) {
      if (value && value.length > 5) expect(message).not.toContain(value);
    }
    return message;
  }
  throw new Error('the settings were accepted');
};

/** ALY-380 BR-09, AC-13, D-142. */
describe('billing settings', () => {
  it('reads the four settings', () => {
    const settings = readBillingSettings(good, 'cloud', () => 'https://api.example.test');
    expect(settings).toMatchObject({ url: 'https://billing.example.test', apiOrigin: 'https://api.example.test', enforceReadOnly: true, requestKey: { kid: 'api-1' } });
    expect([...settings!.statementKeys].map(([kid, { generation }]) => [kid, generation])).toEqual([['billing-1', 1], ['billing-2', 2]]);
    expect(parseBillingSettings({ ...good, BILLING_READ_ONLY_ENFORCED: ' false\n' })?.enforceReadOnly).toBe(false);
  });

  it('is off without any of them, and on a self-hosted server whatever is configured', () => {
    expect(readBillingSettings({}, 'cloud')).toBeNull();
    expect(readBillingSettings({ BILLING_URL: ' ', BILLING_READ_ONLY_ENFORCED: '' }, 'cloud')).toBeNull();
    for (const env of [good, {}, { BILLING_URL: 'wrong' }]) expect(readBillingSettings(env, 'self_hosted')).toBeNull();
  });

  it.each(Object.keys(good))('stops when only %s is missing, by name', (name) => {
    expect(refusal({ ...good, [name]: '' })).toBe(`Set all four billing settings or none; missing: ${name}`);
  });

  it.each([
    'http://billing.example.test', 'https://billing.example.test/', 'https://billing.example.test/v1', 'https://Billing.example.test',
    'https://user@billing.example.test', 'https://billing.example.test:443', 'billing.example.test', 'unset',
  ])('refuses %s as the address', (BILLING_URL) => {
    expect(refusal({ ...good, BILLING_URL })).toMatch(/^BILLING_URL must be https/);
  });

  it.each(['TRUE', '1', 'yes', 'unset'])('refuses %s for the read-only switch', (BILLING_READ_ONLY_ENFORCED) => {
    expect(refusal({ ...good, BILLING_READ_ONLY_ENFORCED })).toBe('BILLING_READ_ONLY_ENFORCED must be true or false');
  });

  it('refuses a request key that is no private Ed25519 key with a kid, or whose two parts differ', () => {
    const wrong = [{ d: undefined }, { kid: undefined }, { kid: 'a b' }, { crv: 'X25519' }, { kty: 'EC' }, { d: 'short' }, { d: `${requestJwk.d}=` }, { x: publicX() }];
    for (const changes of wrong) expect(refusal(withRequestKey(changes))).toMatch(/^BILLING_REQUEST_SIGNING_KEY /);
    for (const text of ['not json', '[]', 'null']) expect(refusal({ ...good, BILLING_REQUEST_SIGNING_KEY: text })).toMatch(/^BILLING_REQUEST_SIGNING_KEY /);
  });

  it('refuses a list of public keys that is empty, ambiguous or holds more than public keys', () => {
    const lists: unknown[][] = [
      [], [{ ...first, kid: '' }], [{ ...first, generation: 0 }], [{ ...first, generation: 1.5 }], [{ ...first, generation: '1' }], [{ ...first, x: 'AAAA' }],
      [{ ...first, x: `${first.x}=` }], [{ ...first, d: requestJwk.d }], [{ kid: 'a', x: first.x }], [null],
      [first, { ...first, generation: 2, x: publicX() }], [first, { kid: 'b', generation: 1, x: publicX() }], [first, { ...first, kid: 'b', generation: 2 }],
    ];
    for (const list of lists) expect(refusal(withKeys(...list))).toMatch(/^BILLING_ENTITLEMENT_PUBLIC_KEYS /);
    for (const text of ['not json', '{}']) expect(refusal({ ...good, BILLING_ENTITLEMENT_PUBLIC_KEYS: text })).toMatch(/^BILLING_ENTITLEMENT_PUBLIC_KEYS /);
  });

  it('refuses the own request key as a key for statements: this server must not be able to make one', () => {
    expect(refusal(withKeys({ ...first, x: requestJwk.x }))).toMatch(/signs the requests/);
  });

  it('refuses every key of the contract examples and of RFC 8037', () => {
    const rfc8037 = { x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo', d: 'nWGxne_9WmC6hEr0kuwsxERJxWl7MmkZcDusAxyuf2A' };
    const published = [rfc8037.x, ...fixture('statements').keys.map((key: { x: string }) => key.x), fixture('requests').key.x];
    expect(published).toHaveLength(4);
    for (const x of published) expect(refusal(withKeys({ ...first, x }))).toMatch(/published example key/);
    expect(refusal(withRequestKey(rfc8037))).toMatch(/published example key/);
  });
});
