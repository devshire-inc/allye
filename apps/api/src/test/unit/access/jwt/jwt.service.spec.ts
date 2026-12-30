import { Test, TestingModule } from '@nestjs/testing';
import { HttpException, HttpStatus, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  JwtService,
  AuthUser,
  SKILL_DISTRIBUTION_EXECUTION_AUDIENCE,
  API_TOKEN_AUDIENCE,
  API_TOKEN_ISSUER,
  TokenNotAcceptedException,
  hasValidMfaVerifiedAt,
} from '../../../../access/jwt/jwt.service';
import jwt from 'jsonwebtoken';
import { createPublicKey, generateKeyPairSync, KeyObject } from 'node:crypto';

const TEST_ISSUER = 'https://api.allye.test';
const TEST_EXECUTION_PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
/** Throwaway test keys generated here (D-08): never real key material. */
const ecPrivateKeyPem = (namedCurve = 'prime256v1') =>
  generateKeyPairSync('ec', { namedCurve }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const TEST_API_PRIVATE_KEY = ecPrivateKeyPem();
const TEST_API_PUBLIC_KEY = createPublicKey(TEST_API_PRIVATE_KEY);
const TEST_API_KID = 'test-api-jwt-kid';
/** Stands in for the Supabase secret's value: an HS256 secret the API must never accept again (AC-13). */
const HS256_SECRET = 'test-supabase-jwt-secret-value';

const TOKEN_NOT_ACCEPTED = { code: 'TOKEN_NOT_ACCEPTED', message: 'This token cannot be used to call the API; sign in again.' };

/** A token with every API claim (D-07); an override replaces a claim, `undefined` drops it. */
const apiClaims = (overrides: Record<string, unknown> = {}) => {
  const claims: Record<string, unknown> = {
    sub: 'user-123', email: 'test@example.com', tenantId: 'tenant-456', name: 'Test User',
    typ: 'access', iss: 'allye-api', aud: 'allye-api', auth_time: Math.floor(Date.now() / 1000),
    ...overrides,
  };
  for (const key of Object.keys(claims)) if (claims[key] === undefined) delete claims[key];
  return claims;
};

/** The test settings; an override replaces a setting, `undefined` removes it. */
const createMockConfigService = (overrides: Record<string, string | undefined> = {}) => {
  const values: Record<string, string | undefined> = {
    API_JWT_PRIVATE_KEY: TEST_API_PRIVATE_KEY,
    API_JWT_KID: TEST_API_KID,
    SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY: TEST_EXECUTION_PRIVATE_KEY,
    SKILL_DISTRIBUTION_EXECUTION_KID: 'test-execution-key',
    SKILL_DISTRIBUTION_EXECUTION_ISSUER: TEST_ISSUER,
    ...overrides,
  };
  return { get: jest.fn((key: string) => values[key]) };
};

/** Signs like the API does (ES256 with the configured kid); options and key override that. */
const signApi = (claims: object, options: jwt.SignOptions = {}, key: string | KeyObject = TEST_API_PRIVATE_KEY) =>
  jwt.sign(claims, key, { algorithm: 'ES256', keyid: TEST_API_KID, ...options });
/** Verifies with the public half of the API key only. */
const verifyApi = (token: string) => jwt.verify(token, TEST_API_PUBLIC_KEY, { algorithms: ['ES256'] }) as any;
const headerOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString());

describe('JwtService', () => {
  let service: JwtService;
  let configService: ReturnType<typeof createMockConfigService>;

  beforeEach(async () => {
    configService = createMockConfigService();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        JwtService,
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    service = module.get<JwtService>(JwtService);
  });

  // ==================== sign() ====================

  describe('sign', () => {
    const payload = {
      sub: 'user-123',
      email: 'test@example.com',
      tenantId: 'tenant-456',
      name: 'Test User',
    };

    it('should generate a valid JWT string', async () => {
      const token = await service.sign(payload);

      expect(typeof token).toBe('string');
      expect(token.split('.')).toHaveLength(3);

      // Verify it's a real JWT signed with the API key
      expect(verifyApi(token)).toBeDefined();
    });

    it('should include all payload fields in the token', async () => {
      const token = await service.sign(payload);
      const decoded = verifyApi(token);

      expect(decoded.sub).toBe('user-123');
      expect(decoded.email).toBe('test@example.com');
      expect(decoded.tenantId).toBe('tenant-456');
      expect(decoded.name).toBe('Test User');
    });

    it('signs with ES256 and the configured kid, and nothing else in the header (D-08)', async () => {
      const token = await service.sign(payload);

      expect(headerOf(token)).toEqual({ alg: 'ES256', typ: 'JWT', kid: TEST_API_KID });
    });

    it('should use default 15m expiration when none specified', async () => {
      const token = await service.sign(payload);
      const decoded = verifyApi(token);

      const expectedExpiry = decoded.iat + 900; // 15 minutes = 900 seconds
      expect(decoded.exp).toBe(expectedExpiry);
    });

    it('should use custom expiration when specified', async () => {
      const token = await service.sign(payload, '15m');
      const decoded = verifyApi(token);

      const expectedExpiry = decoded.iat + 900; // 15 minutes = 900 seconds
      expect(decoded.exp).toBe(expectedExpiry);
    });

    it('fails naming API_JWT_PRIVATE_KEY when the key is not configured (no fallback)', async () => {
      const instance = new JwtService(createMockConfigService({ API_JWT_PRIVATE_KEY: undefined }) as unknown as ConfigService);

      await expect(instance.sign(payload)).rejects.toThrow(/API_JWT_PRIVATE_KEY/);
    });

    it('adds typ access, the API issuer and audience and auth_time = now (D-07, D-16)', async () => {
      const before = Math.floor(Date.now() / 1000);
      const decoded = verifyApi(await service.sign(payload));

      expect(API_TOKEN_ISSUER).toBe('allye-api');
      expect(API_TOKEN_AUDIENCE).toBe('allye-api');
      expect(decoded).toMatchObject({ typ: 'access', iss: 'allye-api', aud: 'allye-api' });
      expect(Number.isInteger(decoded.auth_time)).toBe(true);
      expect(decoded.auth_time).toBeGreaterThanOrEqual(before);
      expect(decoded.auth_time).toBeLessThanOrEqual(decoded.iat);
    });

    it('does not let the payload override typ, iss or aud', async () => {
      const decoded = verifyApi(
        await service.sign({ ...payload, typ: 'refresh', iss: 'https://evil.example', aud: 'authenticated' }),
      );

      expect(decoded).toMatchObject({ typ: 'access', iss: 'allye-api', aud: 'allye-api' });
    });

    it('keeps a carried auth_time, up to 60 s in the future', async () => {
      const now = Math.floor(Date.now() / 1000);

      expect((jwt.decode(await service.sign({ ...payload, auth_time: now - 86400 })) as any).auth_time).toBe(now - 86400);
      expect((jwt.decode(await service.sign({ ...payload, auth_time: now + 60 })) as any).auth_time).toBe(now + 60);
    });

    it.each<[string, unknown]>([
      ['a string', '1700000000'],
      ['a fraction', 1_700_000_000.5],
      ['null', null],
      ['NaN', Number.NaN],
      ['more than 60 s in the future', Math.floor(Date.now() / 1000) + 120],
    ])('fails with 500 instead of resetting an invalid auth_time (%s) to now', async (_label, authTime) => {
      await expect(service.sign({ ...payload, auth_time: authTime })).rejects.toMatchObject({ status: HttpStatus.INTERNAL_SERVER_ERROR });
    });
  });

  // ==================== signRefreshToken() ====================

  describe('signRefreshToken', () => {
    const refreshPayload = { userId: 'user-123', tenantId: 'tenant-456' };

    it('should generate a valid JWT for refresh', async () => {
      const token = await service.signRefreshToken(refreshPayload);

      expect(typeof token).toBe('string');
      expect(token.split('.')).toHaveLength(3);

      expect(verifyApi(token)).toBeDefined();
    });

    it('should use sub field for userId (RFC 7519 standard)', async () => {
      const token = await service.signRefreshToken(refreshPayload);
      const decoded = verifyApi(token);

      expect(decoded.sub).toBe('user-123');
      expect(decoded.userId).toBeUndefined();
    });

    it('should include tenantId in payload', async () => {
      const token = await service.signRefreshToken(refreshPayload);
      const decoded = verifyApi(token);

      expect(decoded.tenantId).toBe('tenant-456');
    });

    it('should set 7-day expiration', async () => {
      const token = await service.signRefreshToken(refreshPayload);
      const decoded = verifyApi(token);

      const expectedExpiry = decoded.iat + (7 * 24 * 60 * 60); // 7 days in seconds
      expect(decoded.exp).toBe(expectedExpiry);
    });

    it('signs with ES256 and the configured kid (D-08)', async () => {
      const token = await service.signRefreshToken(refreshPayload);

      expect(headerOf(token)).toEqual({ alg: 'ES256', typ: 'JWT', kid: TEST_API_KID });
    });

    it('fails naming API_JWT_PRIVATE_KEY when the key is not configured (no fallback)', async () => {
      const instance = new JwtService(createMockConfigService({ API_JWT_PRIVATE_KEY: undefined }) as unknown as ConfigService);

      await expect(instance.signRefreshToken(refreshPayload)).rejects.toThrow(/API_JWT_PRIVATE_KEY/);
    });

    it('adds typ refresh, the API issuer and audience and auth_time = now', async () => {
      const before = Math.floor(Date.now() / 1000);
      const decoded = verifyApi(await service.signRefreshToken(refreshPayload));

      expect(decoded).toMatchObject({ sub: 'user-123', tenantId: 'tenant-456', typ: 'refresh', iss: 'allye-api', aud: 'allye-api' });
      expect(Number.isInteger(decoded.auth_time)).toBe(true);
      expect(decoded.auth_time).toBeGreaterThanOrEqual(before);
    });

    it('carries authTime and mfaVerifiedAt', async () => {
      const authTime = Math.floor(Date.now() / 1000) - 3600;
      const mfaVerifiedAt = new Date().toISOString();

      const decoded = jwt.decode(await service.signRefreshToken({ ...refreshPayload, authTime, mfaVerifiedAt })) as any;

      expect(decoded).toMatchObject({ auth_time: authTime, mfaVerifiedAt });
    });

    it('fails with 500 for an invalid authTime', async () => {
      await expect(service.signRefreshToken({ ...refreshPayload, authTime: 1.5 })).rejects.toMatchObject({ status: HttpStatus.INTERNAL_SERVER_ERROR });
    });
  });

  // ==================== verifyBearer() ====================

  describe('verifyBearer', () => {
    const tokenPayload = {
      sub: 'user-123',
      email: 'test@example.com',
      tenantId: 'tenant-456',
      name: 'Test User',
    };

    async function createValidToken(): Promise<string> {
      return service.sign(tokenPayload);
    }

    it('should verify a valid Bearer token and return AuthUser', async () => {
      const token = await createValidToken();
      const result = await service.verifyBearer(`Bearer ${token}`);

      const { exp, auth_time } = jwt.decode(token) as { exp: number; auth_time: number };
      expect(Number.isFinite(exp)).toBe(true);
      expect(Number.isFinite(auth_time)).toBe(true);
      expect(result).toEqual({
        userId: 'user-123',
        email: 'test@example.com',
        tenantId: 'tenant-456',
        name: 'Test User',
        exp,
        authTime: auth_time,
        sessionStart: auth_time,
      });
    });

    it('should throw 401 when Authorization header is missing', async () => {
      await expect(service.verifyBearer(undefined)).rejects.toThrow(HttpException);

      try {
        await service.verifyBearer(undefined);
      } catch (err: any) {
        expect(err.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
        expect(err.message).toContain('Missing Authorization header');
      }
    });

    it('should throw 401 when Authorization header has no Bearer scheme', async () => {
      const token = await createValidToken();

      try {
        await service.verifyBearer(`Basic ${token}`);
        fail('Should have thrown');
      } catch (err: any) {
        expect(err.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
        expect(err.message).toContain('Invalid Authorization header');
      }
    });

    it('should throw 401 when Bearer token is empty', async () => {
      try {
        await service.verifyBearer('Bearer ');
        fail('Should have thrown');
      } catch (err: any) {
        expect(err.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
      }
    });

    it('should throw 401 for expired token', async () => {
      // An API access token whose only flaw is its expiry
      const expiredToken = signApi(apiClaims({ exp: Math.floor(Date.now() / 1000) - 1 }));

      try {
        await service.verifyBearer(`Bearer ${expiredToken}`);
        fail('Should have thrown');
      } catch (err: any) {
        expect(err.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
        expect(err.message).toContain('TokenExpiredError');
      }
    });

    it('should throw 401 TOKEN_NOT_ACCEPTED for a token signed with another P-256 key', async () => {
      const wrongToken = signApi(apiClaims(), { expiresIn: '1h' }, ecPrivateKeyPem());

      await expect(service.verifyBearer(`Bearer ${wrongToken}`)).rejects.toMatchObject({
        status: HttpStatus.UNAUTHORIZED,
        response: TOKEN_NOT_ACCEPTED,
        reason: 'token_type',
      });
    });

    it('should throw 401 TOKEN_NOT_ACCEPTED for malformed token', async () => {
      await expect(service.verifyBearer('Bearer not.a.valid.jwt')).rejects.toMatchObject({
        status: HttpStatus.UNAUTHORIZED,
        response: TOKEN_NOT_ACCEPTED,
        reason: 'token_type',
      });
    });

    it('should throw 401 TOKEN_NOT_ACCEPTED when token has no subject (sub/user_id)', async () => {
      const noSubToken = signApi(apiClaims({ sub: undefined }), { expiresIn: '1h' });

      await expect(service.verifyBearer(`Bearer ${noSubToken}`)).rejects.toMatchObject({
        status: HttpStatus.UNAUTHORIZED,
        response: TOKEN_NOT_ACCEPTED,
      });
    });

    it.each<[string, Record<string, unknown>, string]>([
      ['a refresh token', { typ: 'refresh' }, 'token_type'],
      ['a token without typ', { typ: undefined }, 'token_type'],
      ['a pre-deploy token', { typ: undefined, iss: undefined, aud: undefined, auth_time: undefined }, 'issuer'],
      ['a Supabase access token', { typ: undefined, auth_time: undefined, iss: 'https://abc.supabase.co/auth/v1', aud: 'authenticated' }, 'issuer'],
      ['a foreign audience', { aud: 'authenticated' }, 'audience'],
      ['an audience list', { aud: ['allye-api'] }, 'audience'],
      ['a token without auth_time', { auth_time: undefined }, 'token_type'],
      ['an auth_time more than 60 s in the future', { auth_time: Math.floor(Date.now() / 1000) + 120 }, 'token_type'],
    ])('rejects %s with TokenNotAcceptedException (reason %s, never in the body)', async (_label, overrides, reason) => {
      const token = signApi(apiClaims(overrides), { expiresIn: '1h' });

      const error = await service.verifyBearer(`Bearer ${token}`).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(TokenNotAcceptedException);
      expect((error as TokenNotAcceptedException).reason).toBe(reason);
      expect((error as TokenNotAcceptedException).getResponse()).toEqual(TOKEN_NOT_ACCEPTED);
    });

    it('reports a foreign token as not accepted rather than expired', async () => {
      const token = signApi(apiClaims({ iss: 'https://evil.example', exp: Math.floor(Date.now() / 1000) - 1 }));

      await expect(service.verifyBearer(`Bearer ${token}`)).rejects.toMatchObject({ response: TOKEN_NOT_ACCEPTED, reason: 'issuer' });
    });

    it('fails naming API_JWT_PRIVATE_KEY, rather than verifying with anything else, when the key is not configured', async () => {
      const token = await createValidToken();
      const instance = new JwtService(createMockConfigService({ API_JWT_PRIVATE_KEY: undefined }) as unknown as ConfigService);

      await expect(instance.verifyBearer(`Bearer ${token}`)).rejects.toThrow(/API_JWT_PRIVATE_KEY/);
    });

    it('should extract userId from sub field', async () => {
      const token = await service.sign({ sub: 'user-from-sub', email: 'a@b.com', tenantId: 't1', name: 'N' });

      const result = await service.verifyBearer(`Bearer ${token}`);
      expect(result.userId).toBe('user-from-sub');
    });

    it('should extract userId from user_id field when sub is missing', async () => {
      const token = await service.sign({ user_id: 'user-from-uid', email: 'a@b.com', tenantId: 't1', name: 'N' });

      const result = await service.verifyBearer(`Bearer ${token}`);
      expect(result.userId).toBe('user-from-uid');
    });
  });

  // ==================== verifyToken() ====================

  describe('verifyToken', () => {
    const tokenPayload = {
      sub: 'user-123',
      email: 'test@example.com',
      tenantId: 'tenant-456',
      name: 'Test User',
    };

    it('should return the refresh claims and auth_time for a valid refresh token', async () => {
      const authTime = Math.floor(Date.now() / 1000) - 60;
      const mfaVerifiedAt = new Date().toISOString();
      const token = await service.signRefreshToken({ userId: 'user-123', tenantId: 'tenant-456', mfaVerifiedAt, authTime });

      const result = await service.verifyToken(token);

      expect(result).toEqual({ userId: 'user-123', tenantId: 'tenant-456', mfaVerifiedAt, authTime, sessionStart: authTime });
    });

    it('should return null for an access token (refresh tokens only)', async () => {
      const token = await service.sign(tokenPayload);

      expect(await service.verifyToken(token)).toBeNull();
    });

    it('should return null for a pre-deploy refresh token without typ, iss, aud or auth_time', async () => {
      const legacy = jwt.sign({ sub: 'user-123', tenantId: 'tenant-456' }, HS256_SECRET, { algorithm: 'HS256', expiresIn: '7d' });

      expect(await service.verifyToken(legacy)).toBeNull();
    });

    it('should return null for expired token', async () => {
      const expiredToken = signApi(apiClaims({ typ: 'refresh', exp: Math.floor(Date.now() / 1000) - 1 }));

      const result = await service.verifyToken(expiredToken);
      expect(result).toBeNull();
    });

    it('should return null for invalid/garbage token', async () => {
      const result = await service.verifyToken('garbage.not.jwt');
      expect(result).toBeNull();
    });

    it('should return null for a refresh token signed with another P-256 key', async () => {
      const wrongToken = signApi(apiClaims({ typ: 'refresh' }), { expiresIn: '1h' }, ecPrivateKeyPem());

      const result = await service.verifyToken(wrongToken);
      expect(result).toBeNull();
    });

    it('should return null when token has no userId (no sub, no user_id)', async () => {
      const noSubToken = signApi(apiClaims({ typ: 'refresh', sub: undefined }), { expiresIn: '1h' });

      const result = await service.verifyToken(noSubToken);
      expect(result).toBeNull();
    });

    it('should return null when the key is not configured (no fallback)', async () => {
      const token = await service.signRefreshToken({ userId: 'user-123', tenantId: 'tenant-456' });
      const instance = new JwtService(createMockConfigService({ API_JWT_PRIVATE_KEY: undefined }) as unknown as ConfigService);

      expect(await instance.verifyToken(token)).toBeNull();
    });

    it('should return null for an HS256 refresh token signed with the Supabase secret value, with every API claim', async () => {
      const token = jwt.sign(apiClaims({ typ: 'refresh' }), HS256_SECRET, { algorithm: 'HS256', keyid: TEST_API_KID, expiresIn: '7d' });

      expect(await service.verifyToken(token)).toBeNull();
    });
  });

  // ==================== verifyConsentBearer() ====================

  describe('verifyConsentBearer', () => {
    it('gives the time of the sign-in, not the time the token was issued', async () => {
      const signedIn = Math.floor(Date.now() / 1000) - 3600;
      const token = await service.sign({ sub: 'user-123', email: 'a@b.com', name: 'N', auth_time: signedIn });

      await expect(service.verifyConsentBearer(`Bearer ${token}`)).resolves.toEqual({ userId: 'user-123', authTime: signedIn, sessionStart: signedIn, assurance: 'aal1' });
    });

    it('refuses a session_start later than auth_time or not a whole number, when signing', async () => {
      const authTime = Math.floor(Date.now() / 1000) - 10;
      for (const session_start of [authTime + 1, authTime - 0.5]) {
        await expect(service.sign({ sub: 'user-123', auth_time: authTime, session_start })).rejects.toMatchObject({ status: 500 });
      }
      const token = await service.sign({ sub: 'user-123', email: 'a@b.com', name: 'N', auth_time: authTime, session_start: authTime - 100 });
      await expect(service.verifyBearer(`Bearer ${token}`)).resolves.toMatchObject({ authTime, sessionStart: authTime - 100 });
    });

    it('rejects a refresh token with 401 TOKEN_NOT_ACCEPTED', async () => {
      const token = await service.signRefreshToken({ userId: 'user-123', tenantId: 'tenant-456' });

      await expect(service.verifyConsentBearer(`Bearer ${token}`)).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED, response: TOKEN_NOT_ACCEPTED });
    });
  });

  // ==================== API token key (D-08) ====================

  describe('API token key (D-08, AC-13)', () => {
    /** A JWT-typed token whose payload segment is not JSON: unverified decoding throws on it. */
    const notJsonPayload = `${Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: TEST_API_KID })).toString('base64url')}.${Buffer.from('notjson').toString('base64url')}.sig`;
    const unsigned = (header: Record<string, unknown>) =>
      `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(apiClaims({ exp: Math.floor(Date.now() / 1000) + 600 }))).toString('base64url')}.`;

    it('rejects an HS256 token signed with the Supabase secret value, even with every API claim and the configured kid', async () => {
      const token = jwt.sign(apiClaims(), HS256_SECRET, { algorithm: 'HS256', keyid: TEST_API_KID, expiresIn: '1h' });

      const error = await service.verifyBearer(`Bearer ${token}`).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(TokenNotAcceptedException);
      expect((error as TokenNotAcceptedException).getResponse()).toEqual(TOKEN_NOT_ACCEPTED);
      await expect(service.verifyConsentBearer(`Bearer ${token}`)).rejects.toBeInstanceOf(TokenNotAcceptedException);
    });

    it.each<[string, () => string]>([
      ['another kid', () => signApi(apiClaims(), { keyid: 'another-kid', expiresIn: '1h' })],
      ['no kid', () => jwt.sign(apiClaims(), TEST_API_PRIVATE_KEY, { algorithm: 'ES256', expiresIn: '1h' })],
      ['another P-256 key with the configured kid', () => signApi(apiClaims(), { expiresIn: '1h' }, ecPrivateKeyPem())],
      ['a P-384 key (ES384) with the configured kid', () => signApi(apiClaims(), { algorithm: 'ES384', expiresIn: '1h' }, ecPrivateKeyPem('secp384r1'))],
      ['an RS256 key with the configured kid', () => signApi(apiClaims(), { algorithm: 'RS256', expiresIn: '1h' }, TEST_EXECUTION_PRIVATE_KEY)],
      ['HS256 keyed with the public key PEM (algorithm confusion)', () =>
        jwt.sign(apiClaims(), TEST_API_PUBLIC_KEY.export({ type: 'spki', format: 'pem' }).toString(), { algorithm: 'HS256', keyid: TEST_API_KID, expiresIn: '1h' })],
      ['alg none with the configured kid', () => unsigned({ alg: 'none', typ: 'JWT', kid: TEST_API_KID })],
      ['alg ES256 and the configured kid but no signature', () => unsigned({ alg: 'ES256', typ: 'JWT', kid: TEST_API_KID })],
      ['a JWT-typed token whose payload is not JSON', () => notJsonPayload],
    ])('rejects %s with TokenNotAcceptedException, with no fallback', async (_label, build) => {
      const token = build();

      await expect(service.verifyBearer(`Bearer ${token}`)).rejects.toBeInstanceOf(TokenNotAcceptedException);
      expect(await service.verifyToken(token)).toBeNull();
    });

    it('treats a JWT-typed token whose payload is not JSON as no execution token, and verifyBearer refuses it', async () => {
      await expect(service.verifySkillDistributionExecutionBearer(`Bearer ${notJsonPayload}`)).resolves.toBeNull();
      await expect(service.verifyBearer(`Bearer ${notJsonPayload}`)).rejects.toMatchObject({ response: TOKEN_NOT_ACCEPTED, reason: 'token_type' });
    });

    it('accepts its own tokens after onModuleInit loaded the key', async () => {
      service.onModuleInit();
      const token = await service.sign({ sub: 'user-123', email: 'a@b.com', tenantId: 't1', name: 'N' });

      await expect(service.verifyBearer(`Bearer ${token}`)).resolves.toMatchObject({ userId: 'user-123' });
    });

    it('signs with the trimmed kid', async () => {
      const instance = new JwtService(createMockConfigService({ API_JWT_KID: `  ${TEST_API_KID}\n` }) as unknown as ConfigService);
      instance.onModuleInit();
      const token = await instance.sign({ sub: 'user-123', email: 'a@b.com', tenantId: 't1', name: 'N' });

      expect(headerOf(token).kid).toBe(TEST_API_KID);
      await expect(instance.verifyBearer(`Bearer ${token}`)).resolves.toMatchObject({ userId: 'user-123' });
    });

    const startupError = (overrides: Record<string, string | undefined>) => {
      const instance = new JwtService(createMockConfigService(overrides) as unknown as ConfigService);
      try {
        instance.onModuleInit();
      } catch (error) {
        return error as Error;
      }
      throw new Error('onModuleInit did not throw');
    };

    it.each<[string, string | undefined]>([
      ['missing', undefined],
      ['blank', '  \n '],
      ['not a PEM', 'not-a-private-key'],
      ['an RSA private key', TEST_EXECUTION_PRIVATE_KEY],
      ['a P-384 EC private key', ecPrivateKeyPem('secp384r1')],
      ['a P-256 public key', TEST_API_PUBLIC_KEY.export({ type: 'spki', format: 'pem' }).toString()],
    ])('stops at startup naming API_JWT_PRIVATE_KEY when it is %s, without echoing it', (_label, value) => {
      const error = startupError({ API_JWT_PRIVATE_KEY: value });

      expect(error.message).toMatch(/API_JWT_PRIVATE_KEY/);
      expect(error.message).not.toMatch(/-----BEGIN|PRIVATE KEY-----|not-a-private-key/);
      if (value?.includes('-----')) expect(error.message).not.toContain(value.split('\n')[1]);
    });

    it.each<[string, string | undefined]>([
      ['missing', undefined],
      ['empty', ''],
      ['blank', '   '],
      ['not in [A-Za-z0-9._-]', 'bad kid!'],
      ['longer than 64 characters', 'k'.repeat(65)],
    ])('stops at startup naming API_JWT_KID when it is %s, without echoing it', (_label, value) => {
      const error = startupError({ API_JWT_KID: value });

      expect(error.message).toMatch(/API_JWT_KID/);
      expect(error.message).not.toContain('bad kid!');
      expect(error.message).not.toContain('k'.repeat(65));
    });

    it('checks the issuer, then the key, then the kid', () => {
      expect(startupError({ SKILL_DISTRIBUTION_EXECUTION_ISSUER: undefined, API_JWT_PRIVATE_KEY: undefined, API_JWT_KID: undefined }).message)
        .toMatch(/SKILL_DISTRIBUTION_EXECUTION_ISSUER/);
      expect(startupError({ API_JWT_PRIVATE_KEY: undefined, API_JWT_KID: undefined }).message).toMatch(/API_JWT_PRIVATE_KEY/);
    });

    it('starts with a 64-character kid made of [A-Za-z0-9._-]', () => {
      const instance = new JwtService(createMockConfigService({ API_JWT_KID: `allye-api_hml.2026${'x'.repeat(46)}` }) as unknown as ConfigService);

      expect(() => instance.onModuleInit()).not.toThrow();
    });
  });

  // ==================== hasValidMfaVerifiedAt() ====================

  describe('hasValidMfaVerifiedAt', () => {
    const now = Date.parse('2026-10-22T12:00:00.000Z');

    it.each<[string, unknown, boolean]>([
      ['a past ISO time', '2026-10-22T11:00:00.000Z', true],
      ['exactly 60 s in the future', '2026-10-22T12:01:00.000Z', true],
      ['61 s in the future', '2026-10-22T12:01:01.000Z', false],
      ['an unparseable string', 'not-a-date', false],
      ['the epoch', '1970-01-01T00:00:00.000Z', false],
      ['a number', now, false],
      ['undefined', undefined, false],
      ['null', null, false],
    ])('%s → %s', (_label, value, expected) => {
      expect(hasValidMfaVerifiedAt(value, now)).toBe(expected);
    });
  });

  // ==================== Security ====================

  describe('skill distribution execution tokens', () => {
    const executionPayload = {
      typ: 'skill_distribution_execution' as const,
      actor: 'user-1',
      skillId: 'skill-1',
      distributionId: 'distribution-1',
      releaseId: 'release-1',
      version: '1.2.3',
      origin: { repository: 'allye/skills', commit: 'abc123' },
      runtime: 'pi',
      target: 'workspace:/repo',
      expectedHash: 'a'.repeat(64),
    };

    it('issues an asymmetric JWS with kid that is publicly verifiable through JWKS', async () => {
      const issued = await service.signSkillDistributionExecution(executionPayload);
      const claims = await service.verifySkillDistributionExecutionBearer(`Bearer ${issued.executionToken}`);
      const header = JSON.parse(Buffer.from(issued.executionToken.split('.')[0], 'base64url').toString());
      const jwks = await service.getSkillDistributionExecutionJwks();

      expect(new Date(issued.expiresAt).valueOf()).toBeGreaterThan(Date.now());
      expect(header).toMatchObject({ alg: 'RS256', kid: expect.any(String) });
      expect(jwks.keys).toEqual([expect.objectContaining({ kid: header.kid, kty: 'RSA', use: 'sig', alg: 'RS256' })]);
      expect(claims).toMatchObject(executionPayload);
      expect(claims?.exp).toEqual(expect.any(Number));
    });

    const signRaw = (claims: Record<string, unknown>) =>
      jwt.sign({ ...executionPayload, ...claims }, TEST_EXECUTION_PRIVATE_KEY, { algorithm: 'RS256', keyid: 'test-execution-key', expiresIn: '10m' });

    describe('issuer and audience (D-17, AC-12)', () => {
      let warn: jest.SpyInstance;

      beforeEach(() => {
        warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      });

      afterEach(() => warn.mockRestore());

      it('signs execution tokens with the configured iss and the fixed aud', async () => {
        const issued = await service.signSkillDistributionExecution(executionPayload);
        const decoded = jwt.decode(issued.executionToken) as Record<string, unknown>;

        expect(SKILL_DISTRIBUTION_EXECUTION_AUDIENCE).toBe('allye-skill-distribution');
        expect(decoded).toMatchObject({ iss: TEST_ISSUER, aud: 'allye-skill-distribution' });
        await expect(service.verifySkillDistributionExecutionBearer(`Bearer ${issued.executionToken}`)).resolves.toMatchObject(executionPayload);
        expect(warn).not.toHaveBeenCalled();
      });

      it.each([
        ['issuer', { iss: 'https://other.example', aud: 'allye-skill-distribution' }],
        ['audience', { iss: TEST_ISSUER, aud: 'other-audience' }],
        ['audience list', { iss: TEST_ISSUER, aud: ['allye-skill-distribution', 'other'] }],
      ])('rejects a present %s with a different value as an invalid token', async (_name, claims) => {
        await expect(service.verifySkillDistributionExecutionBearer(`Bearer ${signRaw(claims)}`)).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'skill_distribution_execution_token_rejected' }));
      });

      it.each([
        ['iss and aud', {}],
        ['iss', { aud: 'allye-skill-distribution' }],
        ['aud', { iss: TEST_ISSUER }],
      ])('rejects a token without %s', async (_name, claims) => {
        await expect(service.verifySkillDistributionExecutionBearer(`Bearer ${signRaw(claims)}`)).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'skill_distribution_execution_token_rejected' }));
      });

      it.each([undefined, '', '   '])('fails at startup when the issuer setting is %p', (issuer) => {
        const config = { get: jest.fn((key: string) => key === 'SKILL_DISTRIBUTION_EXECUTION_ISSUER' ? issuer : undefined) };
        const instance = new JwtService(config as unknown as ConfigService);

        expect(() => instance.onModuleInit()).toThrow(/SKILL_DISTRIBUTION_EXECUTION_ISSUER/);
      });

      it('starts when the issuer setting is present', () => {
        expect(() => service.onModuleInit()).not.toThrow();
      });
    });

    it.each([
      ['expired', jwt.sign({ ...executionPayload, exp: Math.floor(Date.now() / 1000) - 1 }, HS256_SECRET, { algorithm: 'HS256' })],
      ['tampered', `${jwt.sign(executionPayload, HS256_SECRET, { algorithm: 'HS256' }).split('.').slice(0, 2).join('.')}.bad-signature`],
    ])('rejects %s execution tokens rather than treating them as normal auth', async (_name, token) => {
      await expect(service.verifySkillDistributionExecutionBearer(`Bearer ${token}`)).rejects.toMatchObject({ status: HttpStatus.UNAUTHORIZED });
    });
  });

  describe('Security', () => {
    it('should reject a tampered token', async () => {
      const token = await service.sign({
        sub: 'user-1',
        email: 'a@b.com',
        tenantId: 't1',
        name: 'Test',
      });

      // Tamper with the payload section (second part of JWT)
      const parts = token.split('.');
      const tamperedPayload = Buffer.from(
        JSON.stringify({ sub: 'hacker', email: 'hacker@evil.com', tenantId: 't1', name: 'Hacker' }),
      ).toString('base64url');
      const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

      try {
        await service.verifyBearer(`Bearer ${tamperedToken}`);
        fail('Should have thrown for tampered token');
      } catch (err: any) {
        expect(err.getStatus()).toBe(HttpStatus.UNAUTHORIZED);
      }
    });

    it('should not embed key material in the token (no jwk, x5c or jku header)', async () => {
      const token = await service.sign({
        sub: 'user-1',
        email: 'a@b.com',
        tenantId: 't1',
        name: 'Test',
      });

      expect(Object.keys(headerOf(token)).sort()).toEqual(['alg', 'kid', 'typ']);
      expect(token).not.toContain(TEST_API_PRIVATE_KEY.split('\n')[1]);
    });
  });
});
