import { createHash, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasValidSignature, InvalidStatementError, verifyEntitlementStatement } from '../../../../modules/billing/entitlement-statement.js';

const fixture = (name: string) => JSON.parse(readFileSync(join(__dirname, `../../../fixtures/billing-contract/${name}.json`), 'utf8'));
const publicKey = (x: string) => createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });

const now = new Date('2027-01-10T12:00:00.000Z');
const iat = 1799582400;
const current = generateKeyPairSync('ed25519');
const older = generateKeyPairSync('ed25519');
const settings = {
  url: 'https://billing.example.test',
  apiOrigin: 'https://api.example.test',
  statementKeys: new Map([['k2', { generation: 2, key: current.publicKey }], ['k1', { generation: 1, key: older.publicKey }]]),
};
const header = { alg: 'EdDSA', typ: 'allye-entitlement+jwt', kid: 'k2' };
const claims = {
  iss: settings.url, aud: settings.apiOrigin, iat, exp: iat + 300, jti: 'a', organization: 'org-1', revision: 3, generation: 2,
  checkedAt: '2027-01-10T11:59:00.123456Z', plan: 'team', live: true, interval: 'year', seats: 4, periodEndsAt: '2028-01-10T00:00:00Z',
  cancelsAt: null, pastDue: false, graceStartedAt: null, readOnlyAt: null, reason: null,
};
const encode = (value: unknown) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
const signed = (head: unknown, body: unknown, key: KeyObject = current.privateKey) => {
  const text = `${encode(head)}.${encode(body)}`;
  return `${text}.${sign(null, Buffer.from(text), key).toString('base64url')}`;
};
const faultOf = (statement: unknown, at = now, organization?: string): string => {
  try {
    verifyEntitlementStatement(statement, settings, at, organization);
  } catch (error) {
    if (error instanceof InvalidStatementError) return error.fault;
    throw error;
  }
  return 'valid';
};
const withClaims = (changes: object) => signed(header, { ...claims, ...changes });

/** ALY-380 AC-02, D-142. */
describe('entitlement statement', () => {
  it('reads a valid statement', () => {
    const statement = signed(header, claims);
    expect(verifyEntitlementStatement(statement, settings, now, 'org-1')).toEqual({
      organization: 'org-1', revision: 3, generation: 2, issuedAt: now, checkedAt: new Date('2027-01-10T11:59:00.123Z'), plan: 'team', live: true,
      interval: 'year', seats: 4, periodEndsAt: new Date('2028-01-10T00:00:00.000Z'), cancelsAt: null, pastDue: false, graceStartedAt: null,
      readOnlyAt: null, reason: null, statement,
    });
  });

  it('refuses a change of any byte and every other last character of each part', () => {
    const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'];
    // three lengths, so that the last character has unused bits in at least two of them
    for (const jti of ['a', 'aa', 'aaa']) {
      const parts = signed({ ...header, extra: jti }, { ...claims, jti }).split('.');
      expect(faultOf(parts.join('.'))).toBe('valid');
      parts.forEach((part, i) => {
        const other = (text: string) => faultOf(parts.map((p, j) => (i === j ? text : p)).join('.'));
        for (const letter of letters) {
          if (letter !== part.at(-1)) expect(other(part.slice(0, -1) + letter)).not.toBe('valid');
        }
        for (const at of [0, 10, 40]) expect(other(part.slice(0, at) + (part[at] === 'A' ? 'B' : 'A') + part.slice(at + 1))).not.toBe('valid');
        for (const text of [`${part}=`, `${part}\n`, ` ${part}`, '']) expect(other(text)).toBe('form');
        expect(other(`${part}A`)).not.toBe('valid');
      });
    }
  });

  it.each([undefined, null, 5, {}, '', 'a.b', 'a.b.c.d'])('refuses %j as a statement', (value) => {
    expect(faultOf(value)).toBe('form');
  });

  it.each([
    { alg: 'none' }, { alg: 'HS256' }, { alg: 'Ed25519' }, { alg: undefined }, { typ: 'JWT' }, { typ: 'ALLYE-ENTITLEMENT+JWT' }, { typ: undefined }, { kid: undefined }, { kid: 2 },
    { crit: [] }, { jwk: {} }, { jku: 'https://x.test' }, { x5c: [] }, { x5u: null },
  ])('refuses a header with %j', (changes) => {
    expect(faultOf(signed({ ...header, ...changes }, claims))).toBe('header');
  });

  it('takes only the key of the kid, and the generation configured for it', () => {
    expect(faultOf(signed({ ...header, kid: 'k3' }, claims))).toBe('key');
    expect(faultOf(signed({ ...header, kid: 'constructor' }, claims))).toBe('key');
    expect(faultOf(signed(header, claims, older.privateKey))).toBe('signature');
    expect(faultOf(signed({ ...header, kid: 'k1' }, claims, older.privateKey))).toBe('claims');
    expect(faultOf(signed({ ...header, kid: 'k1' }, { ...claims, generation: 1 }, older.privateKey))).toBe('valid');
  });

  it.each(Object.keys(claims))('refuses a statement without %s', (name) => {
    expect(faultOf(withClaims({ [name]: undefined }))).toBe('claims');
  });

  it.each([
    { iat: String(iat) }, { iat: iat + 0.5 }, { exp: null }, { iss: 1 }, { aud: [settings.apiOrigin] }, { jti: '' }, { organization: '' }, { organization: null },
    { revision: -1 }, { revision: 1.5 }, { revision: '3' }, { revision: 2 ** 31 }, { generation: '2' }, { checkedAt: null }, { checkedAt: iat }, { checkedAt: '2027-01-10' },
    { checkedAt: '2027-01-10T12:00:00+01:00' }, { checkedAt: '2027-02-30T12:00:00Z' }, { plan: 'Team' }, { plan: null }, { live: 1 }, { interval: 'week' }, { interval: null },
    { seats: 0 }, { seats: null }, { seats: 2.5 }, { seats: '4' }, { periodEndsAt: '' }, { cancelsAt: 0 }, { pastDue: null }, { graceStartedAt: 'x' }, { readOnlyAt: false }, { reason: 'other' },
  ])('refuses the claim %j', (changes) => {
    expect(faultOf(withClaims(changes))).toBe('claims');
  });

  it('refuses claims that are no JSON object', () => {
    for (const body of ['no json', '[]', 'null', '"a"']) expect(faultOf(signed(header, body))).toBe('claims');
  });

  it('takes none without seats, interval and dates', () => {
    expect(faultOf(withClaims({ plan: 'none', live: false, revision: 0, seats: null, interval: null, periodEndsAt: null }))).toBe('valid');
  });

  it('refuses the address of another service or environment', () => {
    expect(faultOf(withClaims({ iss: 'https://billing-staging.example.test' }))).toBe('address');
    expect(faultOf(withClaims({ aud: `${settings.apiOrigin}/` }))).toBe('address');
  });

  it('lives at most 10 minutes and allows 60 seconds of difference between the clocks', () => {
    const at = (seconds: number) => new Date((iat + seconds) * 1000);
    const statement = signed(header, claims);
    expect([-60, 0, 360].map((s) => faultOf(statement, at(s)))).toEqual(['valid', 'valid', 'valid']);
    expect([-61, 361].map((s) => faultOf(statement, at(s)))).toEqual(['time', 'time']);
    expect([600, 601, -1].map((life) => faultOf(withClaims({ exp: iat + life })))).toEqual(['valid', 'time', 'time']);
  });

  it('counts only for the organization that was asked for', () => {
    expect(faultOf(signed(header, claims), now, 'org-2')).toBe('organization');
  });

  it('agrees with the signature example of RFC 8037, appendix A.4', () => {
    const key = publicKey('11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo');
    const text = 'eyJhbGciOiJFZERTQSJ9.RXhhbXBsZSBvZiBFZDI1NTE5IHNpZ25pbmc';
    const signature = Buffer.from('hgyY0il_MGCjP0JzlnLWG1PPOt7-09PGcvMg3AIbQR6dWbhijcNR4ki4iylGjg5BhVsPt9g7sVvpAr_MuM0KAg', 'base64url');
    expect(hasValidSignature(text, signature, key)).toBe(true);
    expect(hasValidSignature(`${text}x`, signature, key)).toBe(false);
    expect(hasValidSignature(text, signature.subarray(0, 63), key)).toBe(false);
    expect(hasValidSignature(text, Buffer.concat([signature, Buffer.alloc(1)]), key)).toBe(false);
  });
});

describe('the contract examples', () => {
  interface Statement { name: string; statement: string; claims: typeof claims; fault: string }
  interface SignedRequest { name: string; method: string; path: string; body: string; authorization: string; claims: Record<string, unknown> }
  const statements: { now: string; issuer: string; audience: string; keys: Array<{ kid: string; generation: number; x: string }>; valid: Statement[]; refused: Statement[] } = fixture('statements');
  const requests: { issuer: string; audience: string; key: { kid: string; x: string }; requests: SignedRequest[] } = fixture('requests');
  const contract = {
    url: statements.issuer, apiOrigin: statements.audience,
    statementKeys: new Map(statements.keys.map((k) => [k.kid, { generation: k.generation, key: publicKey(k.x) }] as const)),
  };

  it.each(statements.valid)('accepts: $name', (example) => {
    const result = verifyEntitlementStatement(example.statement, contract, new Date(statements.now));
    for (const name of ['organization', 'revision', 'generation', 'plan', 'live', 'interval', 'seats', 'pastDue', 'reason'] as const) expect(result[name]).toBe(example.claims[name]);
    expect(result.readOnlyAt?.toISOString() ?? null).toBe(example.claims.readOnlyAt);
  });

  it.each(statements.refused)('refuses: $name', (example) => {
    expect(() => verifyEntitlementStatement(example.statement, contract, new Date(statements.now))).toThrow(`not valid: ${example.fault}`);
  });

  it.each(requests.requests)('holds a signed request: $name', (example) => {
    const [head, body, signature] = example.authorization.replace(/^Bearer /, '').split('.');
    expect(hasValidSignature(`${head}.${body}`, Buffer.from(signature, 'base64url'), publicKey(requests.key.x))).toBe(true);
    expect(JSON.parse(Buffer.from(body, 'base64url').toString())).toEqual(example.claims);
    expect(example.claims).toMatchObject({ iss: requests.issuer, aud: requests.audience, method: example.method, path: example.path });
    expect(example.claims.bodySha256).toBe(createHash('sha256').update(example.body).digest('base64url'));
  });

  it('holds public keys only', () => {
    for (const key of [...statements.keys, requests.key]) expect(Object.keys(key)).not.toContain('d');
    expect(JSON.stringify([statements, requests])).not.toMatch(/"d":|PRIVATE KEY/);
  });
});
