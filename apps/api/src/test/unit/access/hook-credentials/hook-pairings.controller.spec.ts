/**
 * ALY-193.2 pairing routes over HTTP (AC-02, AC-05 malformed part, AC-19 exchange/start limits, BR-01, BR-10,
 * D-04, D-14, D-23). The real HookPairingsController, the real HookPairingsService (repository mocked), the
 * global validation pipe and GlobalExceptionsFilter, and the production UserThrottlerGuard behind a stub of the
 * global delegation guard (it sets `req.mcpDelegation` first, as McpDelegationGuard does). AuthGuard is replaced
 * by a stub that builds `req.user` like the real one: the delegation copy, or a JWT / PAT principal.
 * Error bodies are compared on the `error` object only. Every secret is a generated throwaway value.
 */
import { CanActivate, ExecutionContext, INestApplication, Injectable } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { HookPairingsController } from '../../../../access/hook-credentials/hook-pairings.controller.js';
import { HookPairingsService } from '../../../../access/hook-credentials/hook-pairings.service.js';
import { HookCredentialsRepository } from '../../../../access/hook-credentials/infrastructure/hook-credentials.repository.js';
import { HOOK_CLOCK } from '../../../../access/hook-credentials/hook-clock.js';
import { sha256Hex } from '../../../../access/hook-credentials/hook-token.js';
import { JwtService } from '../../../../access/jwt/jwt.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { UserThrottlerGuard } from '../../../../common/security/user-throttler.guard.js';
import { OAuthProviderService } from '../../../../modules/oauth/oauth-provider.service.js';

const USER = '11111111-1111-4111-8111-111111111111';
const USER_B = '66666666-6666-4666-8666-666666666666';
const TENANT = '22222222-2222-4222-8222-222222222222';
const T0 = new Date('2026-10-22T12:00:00.000Z');

/** Stub of the global McpDelegationGuard: `x-test-principal: delegation[:<userId>]` yields a verified delegation. */
@Injectable()
class DelegationStubGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const header = String(req.headers['x-test-principal'] ?? '');
    if (header.startsWith('delegation')) {
      const userId = header.split(':')[1] || USER;
      req.mcpDelegation = {
        userId,
        tenantId: TENANT,
        teamId: undefined,
        teamIds: ['team-1', 'team-2'],
        grantId: 'grant-throwaway',
        clientId: 'client-throwaway',
        resource: 'https://mcp.allye.test/mcp',
        scopes: ['memories:read'],
        isMcpDelegation: true,
      };
    }
    return true;
  }
}

/** Stub of AuthGuard: copies the delegation like the real early return, or builds a JWT / PAT principal. */
const authStub: CanActivate = {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const header = String(req.headers['x-test-principal'] ?? '');
    if (req.mcpDelegation?.isMcpDelegation === true) {
      req.user = { ...req.mcpDelegation, principal: 'delegation' };
    } else if (header === 'jwt') {
      req.user = { userId: USER, tenantId: TENANT, teamIds: ['team-1'], principal: 'jwt' };
    } else if (header === 'pat') {
      req.user = { userId: USER, tenantId: TENANT, teamIds: ['team-1'], principal: 'pat', isPat: true };
    } else {
      return false;
    }
    return true;
  },
};

const hex64 = () => randomBytes(32).toString('hex');
const pairingCode = () => `alyp_${randomBytes(16).toString('hex')}`;

describe('HookPairingsController (ALY-193.2)', () => {
  let app: INestApplication;
  let repository: { findStartContext: jest.Mock; createPairing: jest.Mock; runExchange: jest.Mock };
  let service: HookPairingsService;

  beforeEach(async () => {
    jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
    jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
    repository = {
      findStartContext: jest.fn(async () => ({ email: 'user@example.test', tenantName: 'Acme' })),
      createPairing: jest.fn(async () => undefined),
      runExchange: jest.fn(async () => {
        throw new Error('runExchange must not be reached');
      }),
    };
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 1000 }])],
      controllers: [HookPairingsController],
      providers: [
        HookPairingsService,
        { provide: HookCredentialsRepository, useValue: repository },
        { provide: HOOK_CLOCK, useValue: { now: () => new Date(T0) } },
        {
          provide: OAuthProviderService,
          useValue: { getProvider: async () => ({ Client: { find: async () => ({ metadata: () => ({ client_name: 'Claude Code' }) }) } }) },
        },
        { provide: JwtService, useValue: { verifyBearer: jest.fn(async () => { throw new Error('not an API token'); }) } },
        { provide: APP_GUARD, useClass: DelegationStubGuard },
        { provide: APP_GUARD, useClass: UserThrottlerGuard },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue(authStub)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
    service = moduleRef.get(HookPairingsService);
  });

  afterEach(async () => {
    await app?.close();
    jest.restoreAllMocks();
  });

  const startBody = () => ({ challenge: hex64(), deviceName: 'laptop-1', clientKind: 'claude-code' });

  describe('POST /hook-pairings', () => {
    it('answers 201 with exactly the start fields to an MCP delegation (AC-01)', async () => {
      const response = await request(app.getHttpServer())
        .post('/hook-pairings')
        .set('x-test-principal', 'delegation')
        .send(startBody())
        .expect(201);
      expect(Object.keys(response.body).sort()).toEqual(['deviceName', 'email', 'expiresAt', 'pairingCode', 'tenantName']);
      expect(repository.createPairing).toHaveBeenCalledTimes(1);
    });

    it.each(['jwt', 'pat'])('answers 403 HOOK_PAIRING_MCP_ONLY to a %s and creates nothing (AC-02)', async (principal) => {
      const response = await request(app.getHttpServer())
        .post('/hook-pairings')
        .set('x-test-principal', principal)
        .send(startBody())
        .expect(403);
      expect(response.body.error).toEqual({
        statusCode: 403,
        message: { code: 'HOOK_PAIRING_MCP_ONLY', message: 'Start pairing from the Allye MCP connected through OAuth.' },
      });
      expect(repository.findStartContext).not.toHaveBeenCalled();
      expect(repository.createPairing).not.toHaveBeenCalled();
    });

    const canary = 'CANARY0value0NOT0ECHOED';
    it.each([
      ['challenge', { challenge: `${canary}${'a'.repeat(40)}` }],
      ['challenge', { challenge: hex64().toUpperCase() }],
      ['challenge', { challenge: hex64().slice(0, 63) }],
      ['challenge', { challenge: 42 }],
      ['deviceName', { deviceName: `${canary}${'x'.repeat(64)}` }],
      ['deviceName', { deviceName: `bad/${canary}` }],
      ['deviceName', { deviceName: '' }],
      ['clientKind', { clientKind: canary }],
      ['clientKind', { clientKind: undefined }],
      [canary, { [canary]: 'x' }],
    ])('answers 400 VALIDATION_FAILED naming %s without echoing the value, and creates nothing (AC-02)', async (field, patch) => {
      const body: Record<string, unknown> = { ...startBody(), ...patch };
      const response = await request(app.getHttpServer())
        .post('/hook-pairings')
        .set('x-test-principal', 'delegation')
        .send(body)
        .expect(400);
      expect(response.body.error.message.code).toBe('VALIDATION_FAILED');
      expect(response.body.error.message.details.fields.map((entry: { field: string }) => entry.field)).toContain(field);
      const value = (patch as Record<string, unknown>)[field];
      if (typeof value === 'string' && value.length >= 8) {
        expect(JSON.stringify(response.body.error.message).replace(/property \S+ should not exist/g, '')).not.toContain(value);
      }
      expect(repository.createPairing).not.toHaveBeenCalled();
    });

    it.each(['claude-code', 'codex', 'opencode'])('accepts clientKind %s and stores it (ALY-351 D-01)', async (clientKind) => {
      await request(app.getHttpServer())
        .post('/hook-pairings')
        .set('x-test-principal', 'delegation')
        .send({ ...startBody(), clientKind })
        .expect(201);
      expect(repository.createPairing).toHaveBeenCalledTimes(1);
      expect(repository.createPairing).toHaveBeenCalledWith(expect.objectContaining({ clientKind }));
    });

    it.each([
      ['missing', undefined],
      ['pi', 'pi'],
      ['omp', 'omp'],
      ['unknown', canary],
      ['Codex', 'Codex'],
      ['codex with a space', 'codex '],
      ['null', null],
      ['a list', ['codex']],
    ])('answers 400 with the accepted kinds and nothing else when clientKind is %s, and stores nothing (ALY-351 AC-02)', async (_label, clientKind) => {
      const response = await request(app.getHttpServer())
        .post('/hook-pairings')
        .set('x-test-principal', 'delegation')
        .send({ ...startBody(), clientKind })
        .expect(400);
      const message = 'clientKind must be one of: claude-code, codex, opencode';
      expect(response.body.error).toEqual({
        statusCode: 400,
        message: {
          code: 'VALIDATION_FAILED',
          message: `Validation failed: ${message}`,
          details: { fields: [{ field: 'clientKind', constraints: ['isIn'], messages: [message] }] },
        },
      });
      expect(JSON.stringify(response.body)).not.toContain(canary);
      expect(repository.createPairing).not.toHaveBeenCalled();
    });

    it('runs AuthGuard on the start handler', () => {
      const guards = Reflect.getMetadata(GUARDS_METADATA, HookPairingsController.prototype.start) ?? [];
      expect(guards).toContain(AuthGuard);
    });

    it('limits pairing starts to 10 per hour per user, in the user bucket (AC-19, BR-10)', async () => {
      const server = app.getHttpServer();
      for (let index = 0; index < 10; index += 1) {
        await request(server).post('/hook-pairings').set('x-test-principal', 'delegation').send(startBody()).expect(201);
      }
      await request(server).post('/hook-pairings').set('x-test-principal', 'delegation').send(startBody()).expect(429);
      // Another user behind the same IP has their own bucket.
      await request(server).post('/hook-pairings').set('x-test-principal', `delegation:${USER_B}`).send(startBody()).expect(201);
      const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', HookPairingsController.prototype.start);
      expect(ttl).toBe(3_600_000);
    });
  });

  describe('POST /hook-pairings/exchange', () => {
    const exchanged = { token: 'alyh_x', email: 'user@example.test', tenantName: 'Acme', deviceName: 'laptop-1', absoluteExpiresAt: T0.toISOString() };

    it('is unauthenticated: no AuthGuard on the handler or the class, and an anonymous call reaches the service', async () => {
      expect(Reflect.getMetadata(GUARDS_METADATA, HookPairingsController.prototype.exchange) ?? []).not.toContain(AuthGuard);
      expect(Reflect.getMetadata(GUARDS_METADATA, HookPairingsController) ?? []).not.toContain(AuthGuard);
      const exchange = jest.spyOn(service, 'exchange').mockResolvedValue(exchanged);
      const response = await request(app.getHttpServer())
        .post('/hook-pairings/exchange')
        .send({ pairingCode: pairingCode(), verifier: hex64() })
        .expect(201);
      expect(response.body).toEqual(exchanged);
      expect(exchange).toHaveBeenCalledTimes(1);
    });

    const canary = 'CANARY0value0NOT0ECHOED';
    it.each([
      ['pairingCode', { pairingCode: `alyp_${canary}` }],
      ['pairingCode', { pairingCode: `alyp_${randomBytes(16).toString('hex').toUpperCase()}` }],
      ['pairingCode', { pairingCode: randomBytes(16).toString('hex') }],
      ['verifier', { verifier: `${canary}${'0'.repeat(41)}` }],
      ['verifier', { verifier: hex64().slice(1) }],
      ['verifier', { verifier: undefined }],
      [canary, { [canary]: 'x' }],
    ])('answers 400 VALIDATION_FAILED naming %s without reading any pairing (AC-05, D-19)', async (field, patch) => {
      const response = await request(app.getHttpServer())
        .post('/hook-pairings/exchange')
        .send({ pairingCode: pairingCode(), verifier: hex64(), ...patch })
        .expect(400);
      expect(response.body.error.message.code).toBe('VALIDATION_FAILED');
      expect(response.body.error.message.details.fields.map((entry: { field: string }) => entry.field)).toContain(field);
      const value = (patch as Record<string, unknown>)[field];
      if (typeof value === 'string' && value.length >= 8) {
        expect(JSON.stringify(response.body.error.message).replace(/property \S+ should not exist/g, '')).not.toContain(value);
      }
      expect(repository.runExchange).not.toHaveBeenCalled();
    });

    it('answers a well-formed non-match with 400 HOOK_PAIRING_INVALID in the error object', async () => {
      repository.runExchange.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) =>
        work({ consumePairing: async () => null }),
      );
      const response = await request(app.getHttpServer())
        .post('/hook-pairings/exchange')
        .send({ pairingCode: pairingCode(), verifier: hex64() })
        .expect(400);
      expect(response.body.error).toEqual({
        statusCode: 400,
        message: { code: 'HOOK_PAIRING_INVALID', message: 'This pairing code is invalid or expired; start a new pairing.' },
      });
    });

    it('limits exchanges to 10 per minute per client IP (AC-19, BR-10)', async () => {
      jest.spyOn(service, 'exchange').mockResolvedValue(exchanged);
      const server = app.getHttpServer();
      for (let index = 0; index < 10; index += 1) {
        await request(server).post('/hook-pairings/exchange').send({ pairingCode: pairingCode(), verifier: hex64() }).expect(201);
      }
      await request(server).post('/hook-pairings/exchange').send({ pairingCode: pairingCode(), verifier: hex64() }).expect(429);
      expect(Reflect.getMetadata('THROTTLER:TTLdefault', HookPairingsController.prototype.exchange)).toBe(60_000);
      expect(Reflect.getMetadata('THROTTLER:LIMITdefault', HookPairingsController.prototype.exchange)).toBe(10);
    });

    it('never puts the code or verifier in the error body of a refused exchange', async () => {
      const code = pairingCode();
      const verifier = hex64();
      repository.runExchange.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) =>
        work({ consumePairing: async () => null }),
      );
      const response = await request(app.getHttpServer()).post('/hook-pairings/exchange').send({ pairingCode: code, verifier }).expect(400);
      const text = JSON.stringify(response.body);
      for (const secret of [code, verifier, sha256Hex(code), sha256Hex(verifier)]) expect(text).not.toContain(secret);
    });
  });
});
