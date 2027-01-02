import { createPublicKey, generateKeyPairSync, sign } from 'node:crypto';

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

export interface TokenChanges {
  header?: Record<string, unknown>;
  /** `iat`, `nbf` and `exp` are seconds from now. */
  claims?: Record<string, unknown>;
  without?: string[];
  signature?: 'other';
}

/** Keys made for this run. None is ever written to a file. */
const ours = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;

export const publicKey = (kid: string): Record<string, unknown> => ({
  ...createPublicKey(ours).export({ format: 'jwk' }),
  kid,
  alg: 'RS256',
  use: 'sig',
});
export const KEY_SET = { keys: [publicKey('key-1')] };

/** A token with the claims of a contract file, changed for one case. */
export function makeToken(base: Record<string, unknown>, { header, claims, without, signature }: TokenChanges = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = { ...base, ...claims };
  for (const name of ['iat', 'nbf', 'exp']) if (typeof payload[name] === 'number') payload[name] += now;
  for (const name of without ?? []) delete payload[name];
  const fullHeader = Object.entries({ alg: 'RS256', typ: 'at+jwt', kid: 'key-1', ...header }).filter(([, value]) => value !== null);
  const content = `${encode(Object.fromEntries(fullHeader))}.${encode(payload)}`;
  const key = signature === 'other' ? other : ours;
  return `${content}.${sign('sha256', Buffer.from(content), key).toString('base64url')}`;
}
