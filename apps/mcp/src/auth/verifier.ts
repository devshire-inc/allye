import { decodeProtectedHeader, importJWK, jwtVerify, type JWK, type JWTPayload } from 'jose';

/** The token is not one of ours, or no longer valid. */
export class InvalidTokenError extends Error {
  override readonly name = 'InvalidTokenError';
}

/** The signing keys of the sign-in service cannot be read or used: nobody knows whether the token is good. */
export class KeysUnavailableError extends Error {
  override readonly name = 'KeysUnavailableError';
}

const KEY_FETCH_TIMEOUT_MS = 10_000;

/**
 * The signing keys, kept for a while. An unknown key id asks for the set again, at most once per
 * cooldown: a stranger cannot make this server call the sign-in service for each made-up id.
 */
export class KeySet {
  readonly #url: string;
  readonly #cacheMs: number;
  readonly #cooldownMs: number;
  readonly #now: () => number;
  #keys: { list: readonly JWK[]; expiresAt: number } | undefined;
  #lastForced: number | undefined;
  #fetching: Promise<readonly JWK[]> | undefined;

  constructor(options: { url: string; cacheSeconds: number; cooldownSeconds: number; now?: () => number }) {
    this.#url = options.url;
    this.#cacheMs = options.cacheSeconds * 1000;
    this.#cooldownMs = options.cooldownSeconds * 1000;
    this.#now = options.now ?? (() => performance.now());
  }

  async find(kid: string): Promise<JWK | undefined> {
    const pick = (list: readonly JWK[]): JWK | undefined => list.find((key) => key.kid === kid);
    if (!this.#keys || this.#now() >= this.#keys.expiresAt) return pick(await this.#fetch());
    const known = pick(this.#keys.list);
    if (known) return known;
    if (!this.#fetching) {
      if (this.#lastForced !== undefined && this.#now() - this.#lastForced < this.#cooldownMs) return undefined;
      // Before the fetch, so that a failed one starts the cooldown too.
      this.#lastForced = this.#now();
    }
    return pick(await this.#fetch());
  }

  /** Requests that come together share one fetch. */
  #fetch(): Promise<readonly JWK[]> {
    this.#fetching ??= this.#load().finally(() => {
      this.#fetching = undefined;
    });
    return this.#fetching;
  }

  async #load(): Promise<readonly JWK[]> {
    let answer: unknown;
    try {
      const response = await fetch(this.#url, { redirect: 'manual', signal: AbortSignal.timeout(KEY_FETCH_TIMEOUT_MS) });
      const text = await response.text();
      answer = response.status === 200 ? JSON.parse(text) : undefined;
    } catch (error) {
      throw new KeysUnavailableError('The signing keys are unavailable', { cause: error });
    }
    const list = typeof answer === 'object' && answer !== null && 'keys' in answer ? answer.keys : undefined;
    const isKey = (key: unknown): key is JWK => typeof key === 'object' && key !== null && !Array.isArray(key);
    if (!Array.isArray(list) || !list.every(isKey)) throw new KeysUnavailableError('The signing keys are not a key set');
    this.#keys = { list, expiresAt: this.#now() + this.#cacheMs };
    return list;
  }
}

export interface Claims {
  userId: string;
  tenantId: string;
  clientId: string;
  grantId: string;
  resource: string;
  scopes: readonly string[];
  /** Seconds since 1970. */
  expiresAt: number;
}

const MAX_LIFETIME_SECONDS = 3600;

/** Accepts only RS256 `at+jwt` tokens of one issuer for one resource. */
export class TokenVerifier {
  readonly #keys: KeySet;
  readonly #issuer: string;
  readonly #resource: string;

  constructor(keys: KeySet, issuer: string, resource: string) {
    this.#keys = keys;
    this.#issuer = issuer;
    this.#resource = resource;
  }

  async verify(token: string): Promise<Claims> {
    // Algorithm, type and key id first: a token that can never be good causes no fetch.
    const kid = keyIdOf(token);
    const jwk = await this.#keys.find(kid);
    if (!jwk || jwk.kty !== 'RSA' || (jwk.alg ?? 'RS256') !== 'RS256' || (jwk.use ?? 'sig') !== 'sig') {
      throw new InvalidTokenError('The signing key is not one of ours');
    }
    let key: Awaited<ReturnType<typeof importJWK>>;
    try {
      key = await importJWK({ kty: 'RSA', n: jwk.n, e: jwk.e } as JWK, 'RS256');
    } catch {
      throw new KeysUnavailableError('The signing key is unusable');
    }

    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, key, {
        algorithms: ['RS256'],
        typ: 'at+jwt',
        issuer: this.#issuer,
        audience: this.#resource,
        requiredClaims: ['exp', 'iat'],
      }));
    } catch (error) {
      // jose explains a bad token with its own errors. A TypeError is about the key, such as one that is too short.
      if (error instanceof TypeError) throw new KeysUnavailableError('The signing key is unusable');
      throw new InvalidTokenError('The token is not valid');
    }
    return this.#claimsOf(payload);
  }

  #claimsOf(payload: JWTPayload): Claims {
    const text = (name: string): string => {
      const value = payload[name];
      if (typeof value !== 'string' || !value.trim()) throw new InvalidTokenError(`The claim ${name} must be a text`);
      return value;
    };
    const integer = (name: string): number => {
      const value = payload[name];
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new InvalidTokenError(`The claim ${name} must be an integer`);
      }
      return value;
    };
    text('jti');
    // A list as audience passes jose, also when it names other resources.
    if (text('aud') !== this.#resource) throw new InvalidTokenError('The token is for another resource');
    const expiresAt = integer('exp');
    const issuedAt = integer('iat');
    if (issuedAt > Date.now() / 1000) throw new InvalidTokenError('The token is from the future');
    if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_LIFETIME_SECONDS) {
      throw new InvalidTokenError('The token may live one hour at most');
    }
    const scopes = text('scope').trim().split(/\s+/);
    if (new Set(scopes).size !== scopes.length) throw new InvalidTokenError('The token names a scope twice');
    return {
      userId: text('sub'),
      tenantId: text('tenant_id'),
      clientId: text('client_id'),
      grantId: text('grant_id'),
      resource: this.#resource,
      scopes,
      expiresAt,
    };
  }
}

function keyIdOf(token: string): string {
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(token);
  } catch {
    throw new InvalidTokenError('The token is malformed');
  }
  if (header.alg !== 'RS256' || header.typ !== 'at+jwt') throw new InvalidTokenError('The token must be RS256 at+jwt');
  if (typeof header.kid !== 'string' || !header.kid.trim()) throw new InvalidTokenError('The token names no key');
  return header.kid;
}
