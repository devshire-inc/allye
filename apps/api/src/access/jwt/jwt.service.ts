import { HttpException, HttpStatus, Injectable, Logger, OnModuleInit, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createPrivateKey, createPublicKey, KeyObject } from 'node:crypto';
import pkg from 'jsonwebtoken';
const { decode, verify, sign } = pkg;

export const SKILL_DISTRIBUTION_EXECUTION_TOKEN_TYPE = "skill_distribution_execution";
/** Fixed audience of skill distribution execution tokens (D-17). */
export const SKILL_DISTRIBUTION_EXECUTION_AUDIENCE = "allye-skill-distribution";
const SKILL_DISTRIBUTION_EXECUTION_ISSUER_SETTING = "SKILL_DISTRIBUTION_EXECUTION_ISSUER";

export type SkillDistributionExecutionClaims = {
  typ: typeof SKILL_DISTRIBUTION_EXECUTION_TOKEN_TYPE;
  actor: string;
  skillId: string;
  distributionId: string;
  releaseId: string;
  version: string;
  origin: Record<string, unknown> | null;
  runtime: string;
  target: string;
  expectedHash: string;
  exp: number;
};

type UnsignedSkillDistributionExecutionClaims = Omit<SkillDistributionExecutionClaims, "exp">;

/** Issuer and audience of every API token (ALY-192 D-07). */
export const API_TOKEN_ISSUER = 'allye-api';
export const API_TOKEN_AUDIENCE = 'allye-api';
type ApiTokenType = 'access' | 'refresh';
/** API tokens are ES256 with a dedicated key and kid (D-08); nothing else is ever accepted. */
const API_JWT_PRIVATE_KEY_SETTING = 'API_JWT_PRIVATE_KEY';
const API_JWT_KID_SETTING = 'API_JWT_KID';
const API_JWT_KID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
type ApiTokenKey = { signingKey: KeyObject; verificationKey: KeyObject; algorithm: 'ES256'; kid: string };
/** Future clock skew tolerated on auth_time and mfaVerifiedAt, the 60 s of ALY-191's sudo TOTP check. */
const MAX_FUTURE_SKEW_SECONDS = 60;

export type TokenRejectionReason = 'issuer' | 'audience' | 'token_type';

/**
 * A presented bearer that is not an API access token (BR-05). The body never says why; the
 * reason is for the `auth.rejected` log only.
 */
export class TokenNotAcceptedException extends UnauthorizedException {
  constructor(readonly reason: TokenRejectionReason) {
    super({ code: 'TOKEN_NOT_ACCEPTED', message: 'This token cannot be used to call the API; sign in again.' });
  }
}

/** True when mfaVerifiedAt is a parseable, positive time at most 60 s in the future (BR-06). */
export function hasValidMfaVerifiedAt(value: unknown, nowMs = Date.now()): boolean {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && time > 0 && time <= nowMs + MAX_FUTURE_SKEW_SECONDS * 1000;
}

/**
 * auth_time of a new token (D-16): the carried value, or now when the caller authenticates now.
 * A present but invalid value is a bug and fails; resetting it to now would extend the session.
 */
function authTimeFor(value: unknown): number {
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (value === undefined) return nowSeconds;
  if (typeof value === 'number' && Number.isInteger(value) && value <= nowSeconds + MAX_FUTURE_SKEW_SECONDS) return value;
  throw new HttpException('Invalid auth_time', HttpStatus.INTERNAL_SERVER_ERROR);
}

/**
 * session_start of a new token: when the sign-in began, carried through a step-up and every refresh. A token
 * without the claim started at its auth_time. When present it is a whole number not later than auth_time.
 */
function isSessionStart(value: unknown, authTime: unknown): boolean {
  return value === undefined || (Number.isInteger(value) && (value as number) <= (authTime as number));
}

function assertSessionStart(value: unknown, authTime: number): void {
  if (!isSessionStart(value, authTime)) throw new HttpException('Invalid session_start', HttpStatus.INTERNAL_SERVER_ERROR);
}

/**
 * The API signing key (D-08): a P-256 (prime256v1) EC private key in PEM. Errors name the
 * setting only, never its value.
 */
function apiSigningKey(pem: string | undefined): KeyObject {
  if (!pem?.trim()) throw new Error(`${API_JWT_PRIVATE_KEY_SETTING} must be configured`);
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error(`${API_JWT_PRIVATE_KEY_SETTING} is not a valid PEM private key`);
  }
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error(`${API_JWT_PRIVATE_KEY_SETTING} must be a P-256 (prime256v1) EC private key`);
  }
  return key;
}

/** The kid of the API signing key, trimmed (D-08). Errors name the setting only, never its value. */
function apiKeyId(value: string | undefined): string {
  const kid = value?.trim();
  if (!kid) throw new Error(`${API_JWT_KID_SETTING} must be configured`);
  if (!API_JWT_KID_PATTERN.test(kid)) throw new Error(`${API_JWT_KID_SETTING} must match ${API_JWT_KID_PATTERN.source}`);
  return kid;
}

/**
 * Unverified claims, for routing and the rejection reason only. A token that does not decode (for
 * example a JWT-typed header over a payload that is not JSON) has none, instead of throwing.
 */
function unverifiedClaims(token: string): ReturnType<typeof decode> {
  try {
    return decode(token);
  } catch {
    return null;
  }
}

/** Why a token is refused, read from its (unverified) claims: issuer, then audience, then type. */
function rejectionReason(claims: unknown): TokenRejectionReason {
  if (!claims || typeof claims !== 'object') return 'token_type';
  const { iss, aud } = claims as { iss?: unknown; aud?: unknown };
  if (iss !== API_TOKEN_ISSUER) return 'issuer';
  if (aud !== API_TOKEN_AUDIENCE) return 'audience';
  return 'token_type';
}

function hasApiClaims(payload: pkg.JwtPayload, type: ApiTokenType): boolean {
  const subject = payload.sub || payload.user_id;
  return payload.iss === API_TOKEN_ISSUER
    && payload.aud === API_TOKEN_AUDIENCE
    && payload.typ === type
    && typeof payload.auth_time === 'number'
    && Number.isFinite(payload.auth_time)
    && payload.auth_time <= Math.floor(Date.now() / 1000) + MAX_FUTURE_SKEW_SECONDS
    && isSessionStart(payload.session_start, payload.auth_time)
    && typeof subject === 'string'
    && subject.length > 0
    && typeof payload.exp === 'number'
    && Number.isFinite(payload.exp);
}

export type RefreshTokenClaims = {
  userId: string;
  email: string;
  tenantId: string;
  name: string;
  mfaVerifiedAt?: string;
  authTime: number;
  /** session_start, else auth_time. */
  sessionStart: number;
};

export type AuthUser = {
  userId: string;
  email: string;
  tenantId: string;
  name: string;
  mfaVerifiedAt?: string;
  /** Expiry in seconds since epoch; always finite on an API access token (hasApiClaims). */
  exp: number;
  /** auth_time claim in seconds (D-16); refresh preserves it, so it is never iat. Finite on every API access token. */
  authTime?: number;
  /** session_start, else auth_time: what sign-out and password change are compared with. */
  sessionStart?: number;
};

export interface ConsentIdentity {
  userId: string;
  /** The auth_time claim: when, and so which, sign-in this is. */
  authTime: number;
  sessionStart: number;
  assurance: 'aal1' | 'aal2';
  /** When the last code was entered; absent without one. */
  mfaVerifiedAt?: string;
}

@Injectable()
export class JwtService implements OnModuleInit {
  private readonly logger = new Logger(JwtService.name);
  private apiKey?: ApiTokenKey;

  constructor(private readonly config: ConfigService) {}

  /**
   * A missing or blank execution token issuer (D-17), or a missing or invalid API token key or
   * kid (ALY-192 D-08), stops the API at startup.
   */
  onModuleInit(): void {
    this.executionIssuer();
    this.apiTokenKey();
  }

  async verifyBearer(authorizationHeader?: string): Promise<AuthUser> {
    const payload = this.verifyWebPayload(authorizationHeader);
    const userId = payload.sub || payload.user_id;
    if (!userId) throw new HttpException('Token missing subject', HttpStatus.UNAUTHORIZED);
    return { userId, email: payload.email, tenantId: payload.tenantId, name: payload.name, mfaVerifiedAt: payload.mfaVerifiedAt, exp: payload.exp as number, authTime: payload.auth_time as number, sessionStart: (payload.session_start ?? payload.auth_time) as number };
  }

  async verifyConsentBearer(authorizationHeader: string): Promise<ConsentIdentity> {
    const payload = this.verifyWebPayload(authorizationHeader);
    const now = Date.now();
    if (typeof payload.sub !== 'string' || !payload.sub || typeof payload.email !== 'string' || !payload.email || typeof payload.name !== 'string' || !payload.name || typeof payload.iat !== 'number' || payload.iat * 1000 > now || typeof payload.exp !== 'number' || payload.exp <= payload.iat) {
      throw new HttpException('Invalid consent identity', HttpStatus.UNAUTHORIZED);
    }
    const mfaTime = typeof payload.mfaVerifiedAt === 'string' ? Date.parse(payload.mfaVerifiedAt) : NaN;
    return { userId: payload.sub, authTime: payload.auth_time as number, sessionStart: (payload.session_start ?? payload.auth_time) as number, assurance: Number.isFinite(mfaTime) && mfaTime > 0 && mfaTime <= now ? 'aal2' : 'aal1', mfaVerifiedAt: typeof payload.mfaVerifiedAt === 'string' ? payload.mfaVerifiedAt : undefined };
  }

  /** Only API access tokens are bearers (BR-05): serves verifyBearer and verifyConsentBearer. */
  private verifyWebPayload(authorizationHeader?: string): pkg.JwtPayload {
    if (!authorizationHeader) throw new HttpException('Missing Authorization header', HttpStatus.UNAUTHORIZED);
    const [scheme, token] = authorizationHeader.split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) throw new HttpException('Invalid Authorization header', HttpStatus.UNAUTHORIZED);
    return this.verifyApiToken(token, 'access');
  }

  /**
   * Header (alg ES256 and the configured kid, D-08), signature and D-07 claims first; any failure
   * is TOKEN_NOT_ACCEPTED. Expiry is checked last, so an expired API token keeps its own error
   * instead of hiding a foreign one.
   */
  private verifyApiToken(token: string, type: ApiTokenType): pkg.JwtPayload {
    const key = this.apiTokenKey();
    let payload: pkg.JwtPayload | undefined;
    try {
      const header = decode(token, { complete: true })?.header;
      if (header?.alg === key.algorithm && header.kid === key.kid) {
        const verified = verify(token, key.verificationKey, { algorithms: [key.algorithm], ignoreExpiration: true });
        if (typeof verified !== 'string') payload = verified;
      }
    } catch {
      payload = undefined;
    }
    if (!payload || !hasApiClaims(payload, type)) throw new TokenNotAcceptedException(rejectionReason(unverifiedClaims(token)));
    if (Math.floor(Date.now() / 1000) >= Number(payload.exp)) {
      throw new HttpException('Invalid token (TokenExpiredError)', HttpStatus.UNAUTHORIZED);
    }
    return payload;
  }

  /**
   * The one place that knows the API token key (D-08): loaded once, at startup or on first use,
   * and never replaced by another key or algorithm.
   */
  private apiTokenKey(): ApiTokenKey {
    if (!this.apiKey) {
      const signingKey = apiSigningKey(this.config.get<string>(API_JWT_PRIVATE_KEY_SETTING));
      const kid = apiKeyId(this.config.get<string>(API_JWT_KID_SETTING));
      this.apiKey = { signingKey, verificationKey: createPublicKey(signingKey), algorithm: 'ES256', kid };
    }
    return this.apiKey;
  }

  /** Access token (D-07): the fixed claims are spread last, so a payload cannot override them. */
  async sign(payload: any, expiresIn: string = '15m'): Promise<string> {
    const key = this.apiTokenKey();
    const authTime = authTimeFor(payload?.auth_time);
    assertSessionStart(payload?.session_start, authTime);
    return sign(
      { ...payload, typ: 'access', iss: API_TOKEN_ISSUER, aud: API_TOKEN_AUDIENCE, auth_time: authTime },
      key.signingKey,
      {
        algorithm: key.algorithm,
        keyid: key.kid,
        expiresIn: expiresIn as any,
      },
    );
  }

  async signSkillDistributionExecution(
    payload: UnsignedSkillDistributionExecutionClaims,
  ): Promise<{ executionToken: string; expiresAt: string }> {
    const executionToken = sign(payload, this.executionPrivateKey(), {
      algorithm: 'RS256',
      keyid: this.executionKeyId(),
      expiresIn: '10m',
      issuer: this.executionIssuer(),
      audience: SKILL_DISTRIBUTION_EXECUTION_AUDIENCE,
    });
    const decoded = decode(executionToken) as { exp?: unknown } | null;
    if (!decoded || typeof decoded.exp !== "number") {
      throw new HttpException('Could not issue execution token expiry', HttpStatus.INTERNAL_SERVER_ERROR);
    }
    return { executionToken, expiresAt: new Date(decoded.exp * 1000).toISOString() };
  }

  /** Public verification material for installers; this endpoint never exposes the signing key. */
  async getSkillDistributionExecutionJwks(): Promise<{ keys: Array<Record<string, unknown>> }> {
    const publicJwk = createPublicKey(this.executionPrivateKey()).export({ format: 'jwk' });
    return {
      keys: [{ ...publicJwk, kid: this.executionKeyId(), use: 'sig', alg: 'RS256' }],
    };
  }

  /**
   * Returns null for a normal access token so normal authenticated callers keep
   * their existing complete/fail path. A token that presents the execution type
   * but is expired, malformed, or tampered is rejected rather than downgraded.
   */
  async verifySkillDistributionExecutionBearer(
    authorizationHeader?: string,
  ): Promise<SkillDistributionExecutionClaims | null> {
    if (!authorizationHeader) return null;
    const [scheme, token] = authorizationHeader.split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token) return null;
    const unverified = unverifiedClaims(token) as { typ?: unknown } | null;
    if (unverified?.typ !== SKILL_DISTRIBUTION_EXECUTION_TOKEN_TYPE) return null;

    try {
      const decoded = decode(token, { complete: true });
      if (!decoded || typeof decoded === "string" || decoded.header.alg !== "RS256" || decoded.header.kid !== this.executionKeyId()) {
        throw new Error("invalid execution token header");
      }
      const payload = verify(token, createPublicKey(this.executionPrivateKey()), { algorithms: ['RS256'] }) as Partial<SkillDistributionExecutionClaims> & { iss?: unknown; aud?: unknown };
      this.assertExecutionIssuerAndAudience(payload);
      if (
        payload.typ !== SKILL_DISTRIBUTION_EXECUTION_TOKEN_TYPE
        || typeof payload.actor !== "string"
        || typeof payload.skillId !== "string"
        || typeof payload.distributionId !== "string"
        || typeof payload.releaseId !== "string"
        || typeof payload.version !== "string"
        || !payload.version.trim()
        || !(payload.origin === null || (typeof payload.origin === "object" && !Array.isArray(payload.origin)))
        || typeof payload.runtime !== "string"
        || typeof payload.target !== "string"
        || typeof payload.expectedHash !== "string"
        || typeof payload.exp !== "number"
      ) {
        throw new Error("invalid execution token claims");
      }
      return payload as SkillDistributionExecutionClaims;
    } catch {
      throw new HttpException('Execution token expired or invalid', HttpStatus.UNAUTHORIZED);
    }
  }

  /** Both iss and aud are required and must equal the configured values. */
  private assertExecutionIssuerAndAudience(payload: { iss?: unknown; aud?: unknown }): void {
    const issMismatch = payload.iss !== this.executionIssuer();
    if (issMismatch || payload.aud !== SKILL_DISTRIBUTION_EXECUTION_AUDIENCE) {
      this.logger.warn({
        event: 'skill_distribution_execution_token_rejected',
        reason: issMismatch ? 'issuer_mismatch' : 'audience_mismatch',
      });
      throw new Error('invalid execution token issuer or audience');
    }
  }

  private executionIssuer(): string {
    const issuer = this.config.get<string>(SKILL_DISTRIBUTION_EXECUTION_ISSUER_SETTING)?.trim();
    if (!issuer) {
      throw new Error(`${SKILL_DISTRIBUTION_EXECUTION_ISSUER_SETTING} must be configured`);
    }
    return issuer;
  }

  private executionPrivateKey(): KeyObject {
    const pem = this.config.get<string>('SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY');
    if (!pem) {
      throw new HttpException('SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY not configured', HttpStatus.INTERNAL_SERVER_ERROR);
    }
    try {
      return createPrivateKey(pem);
    } catch {
      throw new HttpException('SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY is invalid', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  private executionKeyId(): string {
    return this.config.get<string>('SKILL_DISTRIBUTION_EXECUTION_KID') || 'skill-distribution-execution-v1';
  }

  /** Refresh token (D-07): `authTime` carries the session's auth_time on refresh (D-16). */
  async signRefreshToken(payload: { userId: string; tenantId: string; mfaVerifiedAt?: string; authTime?: number; sessionStart?: number }): Promise<string> {
    const key = this.apiTokenKey();
    const authTime = authTimeFor(payload.authTime);
    assertSessionStart(payload.sessionStart, authTime);

    // `sub` (RFC 7519), as in the access token
    return sign(
      {
        sub: payload.userId,
        tenantId: payload.tenantId,
        ...(payload.mfaVerifiedAt && { mfaVerifiedAt: payload.mfaVerifiedAt }),
        typ: 'refresh',
        iss: API_TOKEN_ISSUER,
        aud: API_TOKEN_AUDIENCE,
        auth_time: authTime,
        ...(payload.sessionStart !== undefined && { session_start: payload.sessionStart }),
      },
      key.signingKey,
      {
        algorithm: key.algorithm,
        keyid: key.kid,
        expiresIn: '7d',
      },
    );
  }

  /** Accepts refresh tokens only (refresh and logout); null on any failure. */
  async verifyToken(token: string): Promise<RefreshTokenClaims | null> {
    try {
      const payload = this.verifyApiToken(token, 'refresh');
      return {
        userId: payload.sub || payload.user_id,
        email: payload.email,
        tenantId: payload.tenantId,
        name: payload.name,
        mfaVerifiedAt: payload.mfaVerifiedAt,
        authTime: payload.auth_time,
        sessionStart: payload.session_start ?? payload.auth_time,
      };
    } catch {
      // Invalid, expired or another kind of token
      return null;
    }
  }
}


