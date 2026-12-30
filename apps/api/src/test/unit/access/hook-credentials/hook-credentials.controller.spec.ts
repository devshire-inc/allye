/**
 * ALY-193.6 device routes over HTTP (AC-15 contract, AC-16, AC-21, BR-09, D-06, D-15, D-22, D-28). The real
 * HookCredentialsController and HookCredentialsService (repository mocked), the real global McpDelegationGuard
 * (service stubbed so a test header makes the request a delegation candidate) and the real HookCredentialGuard
 * (its auth service throws if reached), the real TeamRequiredInterceptor, the global validation pipe and
 * GlobalExceptionsFilter. AuthGuard is replaced by a stub that builds `req.user` like the real one (JWT or PAT
 * principal); the execution-token 401 is proved on the real AuthGuard in auth.guard.spec.ts.
 * Error bodies are compared on the `error` object only. Every secret is a generated throwaway value.
 */
import { CanActivate, ExecutionContext, INestApplication } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { HookCredentialsController } from '../../../../access/hook-credentials/hook-credentials.controller.js';
import { HookCredentialsService } from '../../../../access/hook-credentials/hook-credentials.service.js';
import { HookCredentialsRepository } from '../../../../access/hook-credentials/infrastructure/hook-credentials.repository.js';
import { HookCredentialAuthService } from '../../../../access/hook-credentials/hook-credential-auth.service.js';
import { HOOK_CLOCK } from '../../../../access/hook-credentials/hook-clock.js';
import { REQUIRE_SUDO_KEY } from '../../../../access/permissions/decorators/sudo.decorator.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { HookCredentialGuard } from '../../../../access/permissions/guards/hook-credential.guard.js';
import { McpDelegationGuard } from '../../../../access/permissions/guards/mcp-delegation.guard.js';
import { TeamRequiredInterceptor } from '../../../../access/permissions/interceptors/team-required.interceptor.js';
import { McpDelegationService } from '../../../../access/permissions/mcp-delegation.service.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';

const USER = '11111111-1111-4111-8111-111111111111';
const TENANT_A = '22222222-2222-4222-8222-222222222222';
const TENANT_B = '33333333-3333-4333-8333-333333333333';
const CREDENTIAL_ID = '7d3c1f9e-2b4a-4c8d-9e1f-0a2b3c4d5e6f';
const T0 = new Date('2026-10-22T12:00:00.000Z');

/** Stub of AuthGuard: builds a JWT principal (multi-team, no X-Team-Id) or a PAT principal, like the real one. */
const authStub: CanActivate = {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const header = String(req.headers['x-test-principal'] ?? '');
    if (header === 'jwt') {
      req.user = { userId: USER, tenantId: TENANT_A, teamId: undefined, teamIds: ['team-1', 'team-2'], principal: 'jwt' };
    } else if (header === 'jwt-one-team') {
      req.user = { userId: USER, tenantId: TENANT_A, teamId: 'team-1', teamIds: ['team-1'], principal: 'jwt' };
    } else if (header === 'pat') {
      req.user = { userId: USER, tenantId: TENANT_A, teamId: undefined, teamIds: ['team-1', 'team-2'], principal: 'pat', isPat: true };
    } else {
      return false;
    }
    return true;
  },
};

const device = (overrides: Record<string, unknown> = {}) => ({
  id: CREDENTIAL_ID,
  deviceName: 'laptop-1',
  clientKind: 'claude-code',
  clientName: 'Claude Code',
  tenantId: TENANT_B,
  tenantName: 'Org B',
  createdAt: new Date('2026-10-20T10:00:00.000Z'),
  lastUsedAt: null,
  expiresAt: new Date('2026-11-19T10:00:00.000Z'),
  ...overrides,
});

describe('HookCredentialsController (ALY-193.6)', () => {
  let app: INestApplication;
  let repository: { listDevices: jest.Mock; revokeOwnedDevice: jest.Mock };
  let hookAuth: { authenticate: jest.Mock };
  let delegation: { isCandidate: jest.Mock; authenticateService: jest.Mock; resolveVerified: jest.Mock };
  let logWarn: jest.SpyInstance;

  beforeEach(async () => {
    logWarn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
    jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
    repository = {
      listDevices: jest.fn(async () => [device()]),
      revokeOwnedDevice: jest.fn(async () => true),
    };
    hookAuth = {
      authenticate: jest.fn(async () => {
        throw new Error('the hook credential must never be read on a device route');
      }),
    };
    delegation = {
      isCandidate: jest.fn((_authorization: unknown, headers: Record<string, unknown>) => headers['x-test-principal'] === 'delegation'),
      authenticateService: jest.fn(() => ({ subject: 'allye-mcp' })),
      resolveVerified: jest.fn(async () => {
        throw new Error('a device route must never resolve a delegation');
      }),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [HookCredentialsController],
      providers: [
        HookCredentialsService,
        { provide: HookCredentialsRepository, useValue: repository },
        { provide: HOOK_CLOCK, useValue: { now: () => new Date(T0) } },
        { provide: McpDelegationService, useValue: delegation },
        { provide: HookCredentialAuthService, useValue: hookAuth },
        { provide: PrismaService, useValue: { team: { findMany: jest.fn(async () => [{ id: 'team-1', name: 'Dev', prefix: 'DEV' }]) } } },
        { provide: APP_GUARD, useClass: McpDelegationGuard },
        { provide: APP_GUARD, useClass: HookCredentialGuard },
        { provide: APP_INTERCEPTOR, useClass: TeamRequiredInterceptor },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue(authStub)
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterEach(async () => {
    await app?.close();
    jest.restoreAllMocks();
  });

  it('runs AuthGuard first on the class and carries no sudo metadata (D-15)', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, HookCredentialsController) ?? [];
    expect(guards[0]).toBe(AuthGuard);
    for (const target of [HookCredentialsController, HookCredentialsController.prototype.list, HookCredentialsController.prototype.revoke]) {
      expect(Reflect.getMetadata(REQUIRE_SUDO_KEY, target)).toBeFalsy();
    }
  });

  describe('GET /hook-credentials', () => {
    it('answers 200 {items} with exactly the D-06 fields of the caller across organizations (AC-15)', async () => {
      repository.listDevices.mockResolvedValue([
        device(),
        device({ id: '8d3c1f9e-2b4a-4c8d-9e1f-0a2b3c4d5e6f', tenantId: TENANT_A, tenantName: 'Org A', createdAt: new Date('2026-10-19T10:00:00.000Z') }),
      ]);
      const response = await request(app.getHttpServer()).get('/hook-credentials').set('x-test-principal', 'jwt').expect(200);
      expect(Object.keys(response.body)).toEqual(['items']);
      expect(response.body.items).toHaveLength(2);
      for (const item of response.body.items) {
        expect(Object.keys(item).sort()).toEqual(
          ['clientKind', 'clientName', 'createdAt', 'deviceName', 'expiresAt', 'id', 'lastUsedAt', 'tenantId', 'tenantName'],
        );
      }
      expect(response.body.items.map((item: { tenantId: string }) => item.tenantId)).toEqual([TENANT_B, TENANT_A]);
      expect(repository.listDevices).toHaveBeenCalledWith(USER, T0);
    });

    it('answers 403 INTERACTIVE_SESSION_REQUIRED to a PAT without reading devices (AC-16)', async () => {
      const response = await request(app.getHttpServer()).get('/hook-credentials').set('x-test-principal', 'pat').expect(403);
      expect(response.body.error.message.code).toBe('INTERACTIVE_SESSION_REQUIRED');
      expect(repository.listDevices).not.toHaveBeenCalled();
      expect(logWarn).toHaveBeenCalledWith('auth.rejected', expect.objectContaining({
        data: expect.objectContaining({ reason: 'interactive_session_required', principal: 'pat', route: 'GET /api/hook-credentials' }),
      }));
    });
  });

  describe('DELETE /hook-credentials/:id', () => {
    it('answers 204 with no body after revoking the caller\'s credential, without X-Team-Id for a multi-team user (AC-15, AC-21)', async () => {
      const response = await request(app.getHttpServer()).delete(`/hook-credentials/${CREDENTIAL_ID}`).set('x-test-principal', 'jwt').expect(204);
      expect(response.text).toBe('');
      expect(repository.revokeOwnedDevice).toHaveBeenCalledWith(USER, CREDENTIAL_ID, T0);
    });

    it('answers 404 when nothing of the caller was revoked (unknown, another user\'s or already revoked id) (AC-15)', async () => {
      repository.revokeOwnedDevice.mockResolvedValue(false);
      const response = await request(app.getHttpServer()).delete(`/hook-credentials/${CREDENTIAL_ID}`).set('x-test-principal', 'jwt').expect(404);
      expect(response.body.error.statusCode).toBe(404);
      expect(JSON.stringify(response.body)).not.toContain(CREDENTIAL_ID);
    });

    // The D-28 exemption matches DELETE /hook-credentials/<any one segment>: the team gate (an interceptor, before
    // pipes) lets the request through and ParseUUIDPipe answers the malformed id, for one-team and multi-team callers.
    it.each(['not-a-uuid', '7d3c1f9e2b4a4c8d9e1f0a2b3c4d5e6f', `${CREDENTIAL_ID}x`])('answers 400 to the malformed id %s without revoking (AC-15)', async (id) => {
      await request(app.getHttpServer()).delete(`/hook-credentials/${id}`).set('x-test-principal', 'jwt-one-team').expect(400);
      expect(repository.revokeOwnedDevice).not.toHaveBeenCalled();
    });

    it.each(['not-a-uuid', `${CREDENTIAL_ID}x`])('answers the ParseUUIDPipe 400 (not 422 TEAM_SELECTION_REQUIRED) to a multi-team caller without X-Team-Id for the malformed id %s (AC-15, AC-21)', async (id) => {
      const response = await request(app.getHttpServer()).delete(`/hook-credentials/${id}`).set('x-test-principal', 'jwt').expect(400);
      expect(response.body.error.statusCode).toBe(400);
      expect(JSON.stringify(response.body)).not.toContain('TEAM_SELECTION_REQUIRED');
      expect(JSON.stringify(response.body)).toMatch(/uuid/i);
      expect(repository.revokeOwnedDevice).not.toHaveBeenCalled();
    });

    it('answers 403 INTERACTIVE_SESSION_REQUIRED to a PAT without revoking (AC-16)', async () => {
      const response = await request(app.getHttpServer()).delete(`/hook-credentials/${CREDENTIAL_ID}`).set('x-test-principal', 'pat').expect(403);
      expect(response.body.error.message.code).toBe('INTERACTIVE_SESSION_REQUIRED');
      expect(repository.revokeOwnedDevice).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ['GET', '/hook-credentials'],
    ['DELETE', `/hook-credentials/${CREDENTIAL_ID}`],
  ])('%s %s refused before the handler', (method, path) => {
    const send = (headers: Record<string, string>) => {
      const req = method === 'GET' ? request(app.getHttpServer()).get(path) : request(app.getHttpServer()).delete(path);
      for (const [name, value] of Object.entries(headers)) req.set(name, value);
      return req;
    };

    it('answers 403 MCP_FORBIDDEN to an MCP delegation: the route is not delegated (AC-16)', async () => {
      const response = await send({ 'x-test-principal': 'delegation', authorization: 'Bearer service-throwaway' }).expect(403);
      expect(response.body.error.message.code).toBe('MCP_FORBIDDEN');
      expect(delegation.resolveVerified).not.toHaveBeenCalled();
      expect(repository.listDevices).not.toHaveBeenCalled();
      expect(repository.revokeOwnedDevice).not.toHaveBeenCalled();
    });

    it('answers 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN to an alyh_ bearer without reading it (BR-04, BR-09)', async () => {
      const response = await send({ authorization: `Bearer alyh_${randomBytes(32).toString('base64url')}` }).expect(403);
      expect(response.body.error.message.code).toBe('HOOK_CREDENTIAL_ROUTE_FORBIDDEN');
      expect(hookAuth.authenticate).not.toHaveBeenCalled();
      expect(repository.listDevices).not.toHaveBeenCalled();
      expect(repository.revokeOwnedDevice).not.toHaveBeenCalled();
    });
  });
});
