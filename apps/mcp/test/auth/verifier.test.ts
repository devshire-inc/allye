import { createHmac, createPublicKey } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvalidTokenError, KeySet, KeysUnavailableError, TokenVerifier } from '../../src/auth/verifier.ts';
import { FakeApi, type Reply } from '../support/fake-api.ts';
import { RESOURCE } from '../support/settings.ts';
import { KEY_SET, makeToken, publicKey } from '../support/sign-in.ts';

const ISSUER = 'https://api.example.test/oauth/v2';
const CLAIMS = {
  iss: ISSUER,
  sub: 'user-1',
  aud: RESOURCE,
  client_id: 'client-1',
  tenant_id: 'tenant-1',
  grant_id: 'grant-1',
  scope: 'mcp:tools other',
  jti: 'token-1',
  iat: -10,
  exp: 600,
};

let signIn: FakeApi;
beforeAll(async () => {
  signIn = await FakeApi.start();
});
afterAll(() => signIn.stop());

/** Key sets that the sign-in service gives one after the other; the last one stays. A number is a status. */
function keySet(...answers: (string[] | number)[]) {
  let time = 0;
  signIn.use((): Reply => {
    const answer = (answers.length > 1 ? answers.shift() : answers[0]) ?? [];
    return typeof answer === 'number' ? { status: answer, body: {} } : { body: { keys: answer.map(publicKey) } };
  });
  const keys = new KeySet({ url: `${signIn.url}/jwks`, cacheSeconds: 3600, cooldownSeconds: 10, now: () => time });
  return { keys, after: (seconds: number) => (time += seconds * 1000), fetches: () => signIn.calls.length };
}

describe('the key set', () => {
  it('is kept for its time, also when the sign-in service is down', async () => {
    const { keys, after, fetches } = keySet(['a'], 500);
    expect(await keys.find('a')).toMatchObject({ kid: 'a' });
    after(3599);
    expect(await keys.find('a')).toMatchObject({ kid: 'a' });
    expect(fetches()).toBe(1);
    after(1);
    await expect(keys.find('a')).rejects.toBeInstanceOf(KeysUnavailableError);
  });

  it('is read again for a new key', async () => {
    const { keys, fetches } = keySet(['a'], ['a', 'b']);
    await keys.find('a');
    expect(await keys.find('b')).toMatchObject({ kid: 'b' });
    expect(fetches()).toBe(2);
  });

  it('is read at most once per cooldown for unknown keys, and known keys go on', async () => {
    const { keys, after, fetches } = keySet(['a']);
    await keys.find('a');
    for (const kid of ['x', 'y', 'z']) expect(await keys.find(kid)).toBeUndefined();
    expect(fetches()).toBe(2);
    expect(await keys.find('a')).toMatchObject({ kid: 'a' });
    after(10);
    expect(await keys.find('x')).toBeUndefined();
    expect(fetches()).toBe(3);
  });

  it('starts the cooldown also when the read fails, and keeps the old keys', async () => {
    const { keys, after, fetches } = keySet(['a'], 500, ['a', 'b']);
    await keys.find('a');
    await expect(keys.find('b')).rejects.toBeInstanceOf(KeysUnavailableError);
    expect(await keys.find('b')).toBeUndefined();
    expect(await keys.find('a')).toMatchObject({ kid: 'a' });
    expect(fetches()).toBe(2);
    after(10);
    expect(await keys.find('b')).toMatchObject({ kid: 'b' });
  });

  it('has no cooldown while it is empty: it works as soon as the sign-in service does', async () => {
    const { keys } = keySet(500, ['a']);
    await expect(keys.find('a')).rejects.toBeInstanceOf(KeysUnavailableError);
    expect(await keys.find('a')).toMatchObject({ kid: 'a' });
  });

  it('is read once for requests that come together', async () => {
    const { keys, fetches } = keySet(['a'], ['a', 'b']);
    await Promise.all(Array.from({ length: 20 }, () => keys.find('a')));
    expect(fetches()).toBe(1);
    const found = await Promise.all(Array.from({ length: 20 }, () => keys.find('b')));
    expect(found.every((key) => key?.kid === 'b')).toBe(true);
    expect(fetches()).toBe(2);
  });
});

describe('a token', () => {
  const verifierFor = (reply: Reply = { body: KEY_SET }): TokenVerifier => {
    signIn.use(() => reply);
    const keys = new KeySet({ url: `${signIn.url}/jwks`, cacheSeconds: 3600, cooldownSeconds: 10 });
    return new TokenVerifier(keys, ISSUER, RESOURCE);
  };

  // The contract file has a case for each wrong claim. Here are the result and what it does not show.
  it('gives the person, the grant and the scopes', async () => {
    expect(await verifierFor().verify(makeToken(CLAIMS))).toEqual({
      userId: 'user-1',
      tenantId: 'tenant-1',
      clientId: 'client-1',
      grantId: 'grant-1',
      resource: RESOURCE,
      scopes: ['mcp:tools', 'other'],
      expiresAt: expect.any(Number),
    });
  });

  it('signed with our public key as a shared secret is refused before any read of the keys', async () => {
    const [header, payload] = makeToken(CLAIMS, { header: { alg: 'HS256' } }).split('.');
    const pem = createPublicKey({ key: publicKey('key-1'), format: 'jwk' }).export({ type: 'spki', format: 'pem' });
    const signature = createHmac('sha256', pem).update(`${header}.${payload}`).digest('base64url');
    await expect(verifierFor().verify(`${header}.${payload}.${signature}`)).rejects.toBeInstanceOf(InvalidTokenError);
    expect(signIn.calls).toEqual([]);
  });

  it.each(['', 'a', 'a.b.c', '..', `${'a'.repeat(9000)}.b.c`])('that is no token is refused (%#)', async (token) => {
    await expect(verifierFor().verify(token)).rejects.toBeInstanceOf(InvalidTokenError);
    expect(signIn.calls).toEqual([]);
  });

  it('with changed claims is refused', async () => {
    const [header, , signature] = makeToken(CLAIMS).split('.');
    const [, changed] = makeToken({ ...CLAIMS, sub: 'user-2' }).split('.');
    await expect(verifierFor().verify(`${header}.${changed}.${signature}`)).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('takes the organization only from its own claim, never from metadata', async () => {
    const { tenant_id, ...rest } = CLAIMS;
    const token = makeToken({ ...rest, app_metadata: { tenant_id } });
    await expect(verifierFor().verify(token)).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it.each([{ alg: 'RS512' }, { use: 'enc' }, { kty: 'EC' }])('is refused when its key is for something else: %o', async (change) => {
    const verifier = verifierFor({ body: { keys: [{ ...publicKey('key-1'), ...change }] } });
    await expect(verifier.verify(makeToken(CLAIMS))).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('cannot be checked with a key that is too short', async () => {
    // Half of the modulus: a public key of 1024 bits, without making a weak key pair.
    const whole = publicKey('key-1');
    const n = Buffer.from(whole.n as string, 'base64url').subarray(128).toString('base64url');
    const verifier = verifierFor({ body: { keys: [{ ...whole, n }] } });
    await expect(verifier.verify(makeToken(CLAIMS))).rejects.toBeInstanceOf(KeysUnavailableError);
  });
});
