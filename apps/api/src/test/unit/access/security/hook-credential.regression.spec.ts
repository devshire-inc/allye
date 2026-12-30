/**
 * ALY-193.4 hook credential HTTP regression (BR-04, BR-05, AC-07, AC-09, AC-10, AC-11, AC-24, D-05, D-10, D-13,
 * D-18, NFR-01, NFR-02) and ALY-193.5 (renewal on use BR-06, AC-12; per-user and per-IP limits BR-10, AC-19, D-23).
 *
 * The app boots the production global guard list (APP_GLOBAL_GUARDS: McpDelegationGuard, HookCredentialGuard,
 * UserThrottlerGuard) with ThrottlerModule, the real AuthGuard, JwtService (throwaway keys), PatService, the real
 * HookCredentialAuthService and HookCredentialAuthRepository, the real MemoriesController, MemoryScopeGuard
 * (MEMORY_SCOPE_ENFORCEMENT=on) and GlobalExceptionsFilter, and the real HookPairingsController. Prisma is a
 * double that answers only `hookCredential.findUnique` by `where.token_hash` and the renewal's conditional
 * `hookCredential.updateMany` (evaluated on the stored row) and records any other access;
 * Supabase, McpDelegationService, PermissionsService and the memory services are doubles. Error bodies are
 * compared on the `error` object only. Every token is a generated throwaway value.
 */
import { Controller, Delete, Get, INestApplication, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { I18nService } from 'nestjs-i18n';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { APP_GLOBAL_GUARDS, appGlobalGuardProviders } from '../../../../app-global-guards.js';
import { HOOK_CLOCK } from '../../../../access/hook-credentials/hook-clock.js';
import { HookCredentialAuthService } from '../../../../access/hook-credentials/hook-credential-auth.service.js';
import { HookPairingsController } from '../../../../access/hook-credentials/hook-pairings.controller.js';
import { HookPairingsService } from '../../../../access/hook-credentials/hook-pairings.service.js';
import { sha256Hex } from '../../../../access/hook-credentials/hook-token.js';
import { HookCredentialAuthRepository } from '../../../../access/hook-credentials/infrastructure/hook-credential-auth.repository.js';
import { JwtService } from '../../../../access/jwt/jwt.service.js';
import { PatService } from '../../../../access/pat/pat.service.js';
import { RequireSudo } from '../../../../access/permissions/decorators/sudo.decorator.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { HookCredentialGuard } from '../../../../access/permissions/guards/hook-credential.guard.js';
import { McpDelegationGuard } from '../../../../access/permissions/guards/mcp-delegation.guard.js';
import { McpDelegationService } from '../../../../access/permissions/mcp-delegation.service.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import * as userContextCache from '../../../../common/cache/user-context.cache.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { MemoriesController } from '../../../../modules/memories/memories.controller.js';
import { MemoriesService } from '../../../../modules/memories/memories.service.js';
import { MemoryGraphService } from '../../../../modules/memories/memory-graph.service.js';
import { MemoryScopeGuard } from '../../../../modules/memories/memory-scope.guard.js';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { RelocationService } from '../../../../modules/memories/relocation.service.js';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service.js';
import { createMockI18nService } from '../../../mocks.js';

const USER = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';
const TENANT_B = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-10-22T12:00:00.000Z');
const DAY = 86_400_000;
const PREFERENCES = '/api/memories/preferences';

const settings: Record<string, string> = {
  API_JWT_PRIVATE_KEY: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  API_JWT_KID: 'test-api-jwt-kid',
  SKILL_DISTRIBUTION_EXECUTION_ISSUER: 'https://api.allye.test',
  SKILL_DISTRIBUTION_EXECUTION_KID: 'test-execution-key',
  SKILL_DISTRIBUTION_EXECUTION_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};

const ERROR_TEXT = {
  HOOK_CREDENTIAL_INVALID: "This device's Allye hook credential is invalid, expired or revoked; pair again.",
  HOOK_CREDENTIAL_ROUTE_FORBIDDEN: 'This credential cannot call this route.',
  HOOK_CREDENTIAL_TENANT_FIXED: 'This credential is bound to one organization.',
  MEMBERSHIP_INACTIVE: 'Your membership in this organization is not active. Contact your organization administrator.',
  USER_INACTIVE: 'Your account is not active. Contact your organization administrator.',
  TENANT_INACTIVE: 'Your organization is not active. Contact support.',
} as const;
type ErrorCode = keyof typeof ERROR_TEXT;
const errorOf = (statusCode: number, code: ErrorCode) => ({ statusCode, message: { code, message: ERROR_TEXT[code] } });

/** Probes guarded by AuthGuard: a sudo route and a plain route outside the allowlist. */
@UseGuards(AuthGuard)
@Controller('probe')
class HookProbeController {
  handled = 0;

  @Delete('sudo')
  @RequireSudo()
  sudo() {
    this.handled += 1;
    return { ok: true };
  }

  @Get('plain')
  plain() {
    this.handled += 1;
    return { ok: true };
  }
}

interface StoredCredential {
  id: string;
  user_id: string;
  tenant_id: string;
  mcp_grant_id: string;
  oauth_client_id: string;
  scopes: string[];
  expires_at: Date;
  absolute_expires_at: Date;
  revoked_at: Date | null;
  last_used_at?: Date | null;
  owner: { status: string | null; tenant_users: Array<{ tenant_id: string; status: string | null }> } | null;
  tenant: { status: string | null; mfa_required?: boolean } | null;
}

const credentialRow = (overrides: Partial<StoredCredential> = {}): StoredCredential => ({
  id: 'cred-1',
  user_id: USER,
  tenant_id: TENANT,
  mcp_grant_id: 'grant-1',
  oauth_client_id: 'client-1',
  scopes: ['memories:preferences:read', 'agent_runs:write'],
  expires_at: new Date(NOW.getTime() + 30 * DAY),
  absolute_expires_at: new Date(NOW.getTime() + 90 * DAY),
  revoked_at: null,
  last_used_at: null,
  owner: { status: 'active', tenant_users: [{ tenant_id: TENANT, status: 'active' }, { tenant_id: TENANT_B, status: 'active' }] },
  tenant: { status: 'active', mfa_required: true },
  ...overrides,
});

/** Nest probes these on every provider at boot and shutdown; they are not data access. */
const LIFECYCLE = new Set(['then', 'onModuleInit', 'onApplicationBootstrap', 'onModuleDestroy', 'beforeApplicationShutdown', 'onApplicationShutdown']);
const isProbe = (prop: string | symbol) => typeof prop === 'symbol' || LIFECYCLE.has(prop);

const store = new Map<string, StoredCredential>();
const prismaAccesses: string[] = [];
const findUnique = jest.fn(async (args: { where: { token_hash?: string } }) => {
  if (typeof args?.where?.token_hash !== 'string' || Object.keys(args.where).length !== 1) throw new Error('unexpected where');
  const row = store.get(args.where.token_hash);
  return row ? { ...row } : null;
});
/** Runs between the read and the renewal write when set (the race of AC-12). */
let beforeRenewal: (() => void) | undefined;
type RenewWhere = { id: string; revoked_at: null; expires_at: { gt: Date }; absolute_expires_at: { gt: Date } };
const updateMany = jest.fn(async (args: { where: RenewWhere; data: { last_used_at: Date; expires_at: Date } }) => {
  beforeRenewal?.();
  const { where, data } = args;
  let count = 0;
  for (const row of store.values()) {
    if (
      row.id === where.id &&
      where.revoked_at === null &&
      row.revoked_at === null &&
      row.expires_at.getTime() > where.expires_at.gt.getTime() &&
      row.absolute_expires_at.getTime() > where.absolute_expires_at.gt.getTime()
    ) {
      row.last_used_at = data.last_used_at;
      row.expires_at = data.expires_at;
      count += 1;
    }
  }
  return { count };
});
const prismaDouble = new Proxy({}, {
  get(_target, prop) {
    if (isProbe(prop)) return undefined;
    if (prop === 'hookCredential') {
      return new Proxy({}, {
        get(_t, method) {
          if (method === 'findUnique') return findUnique;
          if (method === 'updateMany') return updateMany;
          prismaAccesses.push(`hookCredential.${String(method)}`);
          throw new Error(`unexpected prisma.hookCredential.${String(method)}`);
        },
      });
    }
    prismaAccesses.push(String(prop));
    throw new Error(`unexpected prisma.${String(prop)}`);
  },
});

/** Counting Supabase double: any method call is recorded (AC-24 expects none). */
const supabaseCalls: string[] = [];
const supabaseDouble = new Proxy({}, {
  get(_target, prop) {
    if (isProbe(prop)) return undefined;
    return (..._args: unknown[]) => {
      supabaseCalls.push(String(prop));
      throw new Error(`unexpected supabase.${String(prop)}`);
    };
  },
});

const getPreferencesBriefing = jest.fn(async () => ({ items: [] as unknown[] }));
const hookPairings = { start: jest.fn(), exchange: jest.fn() };
let now = new Date(NOW);

async function buildApp(limit: number): Promise<{ app: INestApplication; port: number; moduleRef: Awaited<ReturnType<ReturnType<typeof Test.createTestingModule>['compile']>> }> {
  const moduleRef = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit }])],
    controllers: [MemoriesController, HookProbeController, HookPairingsController],
    providers: [
      ...appGlobalGuardProviders(),
      McpDelegationGuard,
      {
        provide: McpDelegationService,
        useValue: { isCandidate: () => false, authenticateService: jest.fn(), resolveVerified: jest.fn() },
      },
      HookCredentialAuthService,
      HookCredentialAuthRepository,
      { provide: HOOK_CLOCK, useValue: { now: () => new Date(now) } },
      AuthGuard,
      MemoryScopeGuard,
      PatService,
      { provide: PlanLimitsService, useValue: { assertWithinLimit: jest.fn(), assertNotOver: jest.fn() } },
      JwtService,
      Reflector,
      { provide: ConfigService, useValue: { get: (key: string) => settings[key] } },
      { provide: PrismaService, useValue: prismaDouble },
      { provide: SupabaseService, useValue: supabaseDouble },
      { provide: PermissionsService, useValue: { hasPermission: jest.fn(async () => true) } },
      { provide: MemoriesService, useValue: { getPreferencesBriefing } },
      { provide: SmartMemoryService, useValue: {} },
      { provide: MemoryGraphService, useValue: {} },
      { provide: MemorySkillLinkService, useValue: {} },
      { provide: RelocationService, useValue: {} },
      { provide: HookPairingsService, useValue: hookPairings },
      { provide: I18nService, useValue: createMockI18nService() },
    ],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.setGlobalPrefix('api');
  app.useGlobalFilters(new GlobalExceptionsFilter());
  await app.init();
  const server = app.getHttpServer() as http.Server;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { app, port: (server.address() as AddressInfo).port, moduleRef };
}

let app: INestApplication;
let port: number;
let probe: HookProbeController;
let resolveBearer: jest.SpyInstance;
let verifySkillDistributionExecutionBearer: jest.SpyInstance;
let getUserContext: jest.SpyInstance;
let setUserContext: jest.SpyInstance;
let logSpies: jest.SpyInstance[];
const previousEnforcement = process.env.MEMORY_SCOPE_ENFORCEMENT;

beforeAll(async () => {
  process.env.MEMORY_SCOPE_ENFORCEMENT = 'on';
  logSpies = (['logWarn', 'logInfo', 'logError', 'logDebug', 'logOperationStart', 'logOperationEnd', 'logExternalCall'] as const).map(
    (name) => jest.spyOn(LoggerService, name).mockImplementation(() => undefined),
  );
  const built = await buildApp(10_000);
  app = built.app;
  port = built.port;
  probe = built.moduleRef.get(HookProbeController);
  resolveBearer = jest.spyOn(built.moduleRef.get(PatService), 'resolveBearer');
  verifySkillDistributionExecutionBearer = jest.spyOn(built.moduleRef.get(JwtService), 'verifySkillDistributionExecutionBearer');
  getUserContext = jest.spyOn(userContextCache, 'getUserContext');
  setUserContext = jest.spyOn(userContextCache, 'setUserContext');
});

afterAll(async () => {
  await app.close();
  jest.restoreAllMocks();
  if (previousEnforcement === undefined) delete process.env.MEMORY_SCOPE_ENFORCEMENT;
  else process.env.MEMORY_SCOPE_ENFORCEMENT = previousEnforcement;
});

beforeEach(() => {
  store.clear();
  prismaAccesses.length = 0;
  supabaseCalls.length = 0;
  now = new Date(NOW);
  beforeRenewal = undefined;
  probe.handled = 0;
  userContextCache.clearAllUserContext();
  for (const mock of [findUnique, updateMany, getPreferencesBriefing, hookPairings.start, hookPairings.exchange]) mock.mockClear();
  for (const spy of [resolveBearer, verifySkillDistributionExecutionBearer, getUserContext, setUserContext, ...logSpies]) spy.mockClear();
});

const newToken = () => `alyh_${randomBytes(32).toString('base64url')}`;
function seed(overrides: Partial<StoredCredential> = {}): string {
  const token = newToken();
  store.set(sha256Hex(token), credentialRow(overrides));
  return token;
}
const bearer = (token: string) => `Bearer ${token}`;
const getPreferences = (authorization: string) => request(app.getHttpServer()).get(PREFERENCES).set('Authorization', authorization);

/** A raw request with several Authorization header lines, in the given order (Node keeps only the first parsed). */
function rawGet(path: string, authorizations: string[]): Promise<{ status: number; body: { error?: unknown } }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : {} }));
    });
    req.on('error', reject);
    req.setHeader('Authorization', authorizations);
    req.end();
  });
}

/** Every log line written during the test (all LoggerService methods), as one string. */
const loggedText = () => JSON.stringify(logSpies.map((spy) => spy.mock.calls));
const hookRejections = () =>
  (logSpies[0].mock.calls as Array<[string, { data: Record<string, unknown> }]>).filter(([event]) => event === 'hook_credential.rejected');

/** NFR-02: nothing secret in any log line; the PAT, execution-token, identity and cache paths never ran (AC-09). */
function expectHookOnly(token: string) {
  const text = loggedText();
  expect(text).not.toContain(token);
  expect(text).not.toContain(token.slice('alyh_'.length));
  expect(text).not.toContain(sha256Hex(token));
  expect(text).not.toContain('127.0.0.1');
  expect(resolveBearer).not.toHaveBeenCalled();
  expect(verifySkillDistributionExecutionBearer).not.toHaveBeenCalled();
  expect(getUserContext).not.toHaveBeenCalled();
  expect(setUserContext).not.toHaveBeenCalled();
  expect(supabaseCalls).toEqual([]);
  expect(prismaAccesses).toEqual([]);
}

describe('Hook credentials behind the production global guard list (ALY-193.4)', () => {
  it('boots McpDelegationGuard, HookCredentialGuard, UserThrottlerGuard in that order', () => {
    expect(APP_GLOBAL_GUARDS.slice(0, 2)).toEqual([McpDelegationGuard, HookCredentialGuard]);
    expect(APP_GLOBAL_GUARDS[2].name).toBe('UserThrottlerGuard');
  });

  describe('served (D-05, D-18, AC-24)', () => {
    it('serves GET /api/memories/preferences for the credential user and tenant, with no team', async () => {
      getPreferencesBriefing.mockResolvedValueOnce({ items: [{ id: 'm1', title: null, content: 'tabs', tags: [], createdAt: NOW, updatedAt: NOW }] });
      const token = seed();

      const res = await getPreferences(bearer(token));

      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      expect(getPreferencesBriefing).toHaveBeenCalledWith(USER, TENANT);
      expect(findUnique).toHaveBeenCalledTimes(1);
      expectHookOnly(token);
    });

    it('serves an MFA-required tenant with no MFA check and no Supabase call (AC-24)', async () => {
      const token = seed({ tenant: { status: 'active', mfa_required: true } });

      const res = await getPreferences(bearer(token));

      expect(res.status).toBe(200);
      expect(supabaseCalls).toEqual([]);
      expectHookOnly(token);
    });

    it.each(['trial', 'expired'])('serves a tenant whose status is %s (AC-24)', async (status) => {
      const res = await getPreferences(bearer(seed({ tenant: { status } })));

      expect(res.status).toBe(200);
      expect(getPreferencesBriefing).toHaveBeenCalledWith(USER, TENANT);
    });

    it('ignores X-Team-Id (AC-11)', async () => {
      const res = await getPreferences(bearer(seed())).set('X-Team-Id', '44444444-4444-4444-8444-444444444444');

      expect(res.status).toBe(200);
      expect(getPreferencesBriefing).toHaveBeenCalledWith(USER, TENANT);
    });

    it('accepts the credential one millisecond before expiresAt (AC-09)', async () => {
      const token = seed({ expires_at: new Date(NOW.getTime() + 1) });

      expect((await getPreferences(bearer(token))).status).toBe(200);
    });
  });

  describe('AC-07: 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN outside the allowlist, no read, handler not run', () => {
    it.each([
      ['DELETE', '/api/probe/sudo'],
      ['GET', '/api/probe/plain'],
      ['POST', '/api/hook-pairings'],
      ['POST', '/api/hook-pairings/exchange'],
    ])('%s %s', async (method, path) => {
      const token = seed();
      const call = request(app.getHttpServer())[method.toLowerCase() as 'get' | 'post' | 'delete'](path).set('Authorization', bearer(token));

      const res = await (method === 'POST' ? call.send({}) : call);

      expect(res.status).toBe(403);
      expect(res.body.error).toEqual(errorOf(403, 'HOOK_CREDENTIAL_ROUTE_FORBIDDEN'));
      expect(findUnique).not.toHaveBeenCalled();
      expect(probe.handled).toBe(0);
      expect(hookPairings.start).not.toHaveBeenCalled();
      expect(hookPairings.exchange).not.toHaveBeenCalled();
      expect(hookRejections()).toEqual([]);
      expectHookOnly(token);
    });

    it('HEAD on the allowlisted GET route', async () => {
      const res = await request(app.getHttpServer()).head(PREFERENCES).set('Authorization', bearer(seed()));

      expect(res.status).toBe(403);
      expect(findUnique).not.toHaveBeenCalled();
      expect(getPreferencesBriefing).not.toHaveBeenCalled();
    });

    it('answers 401 to an alyh_ value carried only in ?token= (not an authenticating source on this route, ALY-99 AC-04)', async () => {
      const token = seed();

      const res = await request(app.getHttpServer()).get(PREFERENCES).query({ token });

      expect(res.status).toBe(401);
      expect(res.body.error.message.message).toBe('Missing Authorization header');
      expect(findUnique).not.toHaveBeenCalled();
      expect(getPreferencesBriefing).not.toHaveBeenCalled();
      expect(loggedText()).not.toContain(token);
    });
  });

  describe('AC-09: 401 HOOK_CREDENTIAL_INVALID', () => {
    it.each([
      ['two spaces after the scheme', (t: string) => `Bearer  ${t}`],
      ['a short token', (t: string) => `Bearer ${t.slice(0, -1)}`],
      ['trailing text', (t: string) => `Bearer ${t} x`],
    ])('malformed bearer (%s), refused before any read and not logged', async (_label, form) => {
      const token = seed();

      const res = await getPreferences(form(token));

      expect(res.status).toBe(401);
      expect(res.body.error).toEqual(errorOf(401, 'HOOK_CREDENTIAL_INVALID'));
      expect(findUnique).not.toHaveBeenCalled();
      expect(hookRejections()).toEqual([]);
      expectHookOnly(token);
    });

    it.each([
      ['alyh_ first', (t: string) => [bearer(t), 'Bearer header.payload.sig']],
      ['alyh_ second', (t: string) => ['Bearer header.payload.sig', bearer(t)]],
    ])('a second Authorization header (%s, raw headers)', async (_label, values) => {
      const token = seed();

      const res = await rawGet(PREFERENCES, values(token));

      expect(res.status).toBe(401);
      expect(res.body.error).toEqual(errorOf(401, 'HOOK_CREDENTIAL_INVALID'));
      expect(findUnique).not.toHaveBeenCalled();
      expect(getPreferencesBriefing).not.toHaveBeenCalled();
      expectHookOnly(token);
    });

    it.each([
      ['unknown', null, NOW, 'invalid', false],
      ['revoked', { revoked_at: new Date(NOW.getTime() - 1) }, NOW, 'revoked', true],
      ['at expiresAt', { expires_at: NOW }, NOW, 'expired', true],
      ['past expiresAt', {}, new Date(NOW.getTime() + 31 * DAY), 'expired', true],
      ['at absoluteExpiresAt', { absolute_expires_at: NOW }, NOW, 'expired', true],
      ['past absoluteExpiresAt', { expires_at: new Date(NOW.getTime() + 100 * DAY), absolute_expires_at: new Date(NOW.getTime() - 1) }, NOW, 'expired', true],
    ] as const)('%s credential: one read, refusal logged as hook_credential.rejected', async (_label, overrides, at, reason, known) => {
      const token = overrides === null ? newToken() : seed(overrides);
      now = at;

      const res = await getPreferences(bearer(token));

      expect(res.status).toBe(401);
      expect(res.body.error).toEqual(errorOf(401, 'HOOK_CREDENTIAL_INVALID'));
      expect(findUnique).toHaveBeenCalledTimes(1);
      expect(getPreferencesBriefing).not.toHaveBeenCalled();
      expect(hookRejections().map(([, ctx]) => ctx.data)).toEqual([
        {
          event: 'hook_credential.rejected',
          reason,
          ...(known && { credentialId: 'cred-1' }),
          route: 'GET /api/memories/preferences',
        },
      ]);
      expectHookOnly(token);
    });
  });

  describe('AC-10: live identity on every request, no cache in between', () => {
    it.each([
      ['user inactive', { owner: { status: 'inactive', tenant_users: [{ tenant_id: TENANT, status: 'active' }] } }, 'USER_INACTIVE', 'user_inactive'],
      ['user suspended', { owner: { status: 'suspended', tenant_users: [{ tenant_id: TENANT, status: 'active' }] } }, 'USER_INACTIVE', 'user_inactive'],
      ['membership inactive while active in tenant B', { owner: { status: 'active', tenant_users: [{ tenant_id: TENANT, status: 'inactive' }, { tenant_id: TENANT_B, status: 'active' }] } }, 'MEMBERSHIP_INACTIVE', 'membership_inactive'],
      ['membership missing while active in tenant B', { owner: { status: 'active', tenant_users: [{ tenant_id: TENANT_B, status: 'active' }] } }, 'MEMBERSHIP_INACTIVE', 'membership_inactive'],
      ['tenant inactive', { tenant: { status: 'inactive' } }, 'TENANT_INACTIVE', 'tenant_inactive'],
      ['tenant suspended', { tenant: { status: 'suspended' } }, 'TENANT_INACTIVE', 'tenant_inactive'],
      ['tenant cancelled', { tenant: { status: 'cancelled' } }, 'TENANT_INACTIVE', 'tenant_inactive'],
      ['tenant status missing', { tenant: { status: null } }, 'TENANT_INACTIVE', 'tenant_inactive'],
    ] as const)('%s → 401, then served again after reactivation', async (_label, overrides, code, reason) => {
      const token = seed();
      const hash = sha256Hex(token);

      expect((await getPreferences(bearer(token))).status).toBe(200);

      store.set(hash, credentialRow(overrides as Partial<StoredCredential>));
      const refused = await getPreferences(bearer(token));
      expect(refused.status).toBe(401);
      expect(refused.body.error).toEqual(errorOf(401, code));
      expect(hookRejections().map(([, ctx]) => ctx.data.reason)).toEqual([reason]);

      store.set(hash, credentialRow());
      expect((await getPreferences(bearer(token))).status).toBe(200);

      expect(findUnique).toHaveBeenCalledTimes(3);
      expect(getPreferencesBriefing).toHaveBeenCalledTimes(2);
      for (const call of getPreferencesBriefing.mock.calls as unknown[][]) expect(call).toEqual([USER, TENANT]);
      expectHookOnly(token);
    });
  });

  describe('AC-12: renewal on use (BR-06, D-11)', () => {
    it('a served request sets lastUsedAt to the request time and expiresAt to the clamped value (day 70 → day 90)', async () => {
      const paired = new Date(NOW.getTime() - 70 * DAY);
      const day90 = new Date(paired.getTime() + 90 * DAY);
      const token = seed({ expires_at: new Date(paired.getTime() + 75 * DAY), absolute_expires_at: day90 });

      expect((await getPreferences(bearer(token))).status).toBe(200);

      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(store.get(sha256Hex(token))).toMatchObject({ last_used_at: NOW, expires_at: day90 });
      expectHookOnly(token);
    });

    it('a credential revoked between the read and the write gets 401 HOOK_CREDENTIAL_INVALID, nothing is written, the handler never runs', async () => {
      const token = seed();
      const row = store.get(sha256Hex(token))!;
      const expiresBefore = row.expires_at;
      beforeRenewal = () => { row.revoked_at = new Date(NOW); };

      const res = await getPreferences(bearer(token));

      expect(res.status).toBe(401);
      expect(res.body.error).toEqual(errorOf(401, 'HOOK_CREDENTIAL_INVALID'));
      expect(row).toMatchObject({ last_used_at: null, expires_at: expiresBefore });
      expect(getPreferencesBriefing).not.toHaveBeenCalled();
      expect(hookRejections().map(([, ctx]) => ctx.data)).toEqual([
        { event: 'hook_credential.rejected', reason: 'invalid', credentialId: 'cred-1', route: 'GET /api/memories/preferences' },
      ]);
      expectHookOnly(token);
    });

    it('a refused credential is never renewed', async () => {
      const token = seed({ revoked_at: new Date(NOW.getTime() - 1) });

      expect((await getPreferences(bearer(token))).status).toBe(401);
      expect(updateMany).not.toHaveBeenCalled();
    });
  });

  describe('AC-11: 403 HOOK_CREDENTIAL_TENANT_FIXED', () => {
    it.each([
      ['X-Tenant-Id', (r: request.Test) => r.set('X-Tenant-Id', TENANT_B)],
      ['X-User-Id', (r: request.Test) => r.set('X-User-Id', USER)],
      ['tenantId query', (r: request.Test) => r.query({ tenantId: TENANT_B })],
    ])('%s, refused before any read and not logged', async (_label, decorate) => {
      const token = seed();

      const res = await decorate(getPreferences(bearer(token)));

      expect(res.status).toBe(403);
      expect(res.body.error).toEqual(errorOf(403, 'HOOK_CREDENTIAL_TENANT_FIXED'));
      expect(findUnique).not.toHaveBeenCalled();
      expect(getPreferencesBriefing).not.toHaveBeenCalled();
      expect(hookRejections()).toEqual([]);
      expectHookOnly(token);
    });
  });
});

describe('Failing hook bearers are rate limited by IP (D-10, NFR-02)', () => {
  let limited: INestApplication;

  beforeAll(async () => {
    limited = (await buildApp(3)).app;
  });

  afterAll(async () => {
    await limited.close();
  });

  it('answers 429 once the IP passes the limit; the 429 log carries the key kind only', async () => {
    const tokens = [newToken(), newToken(), newToken(), newToken()];
    const statuses: number[] = [];
    for (const token of tokens) {
      statuses.push((await request(limited.getHttpServer()).get(PREFERENCES).set('Authorization', bearer(token))).status);
    }

    expect(statuses).toEqual([401, 401, 401, 429]);
    const limitLogs = (logSpies[0].mock.calls as Array<[string, { data: Record<string, unknown> }]>).filter(([event]) => event === 'rate_limit.exceeded');
    expect(limitLogs.map(([, ctx]) => ctx.data)).toEqual([{ event: 'rate_limit.exceeded', keyKind: 'ip' }]);
    const text = loggedText();
    for (const token of tokens) {
      expect(text).not.toContain(token);
      expect(text).not.toContain(sha256Hex(token));
    }
    expect(text).not.toContain('127.0.0.1');
  });
});

describe('AC-19: failing hook bearers count in the IP bucket before AuthGuard; accepted ones in their user bucket (BR-10, D-23)', () => {
  const LIMIT = 3;
  const OTHER_USER = '55555555-5555-4555-8555-555555555555';
  let throttled: INestApplication;
  let verifyBearer: jest.SpyInstance;
  let authGuardRuns: jest.SpyInstance;

  beforeAll(async () => {
    const built = await buildApp(LIMIT);
    throttled = built.app;
    verifyBearer = jest.spyOn(built.moduleRef.get(JwtService), 'verifyBearer');
  });

  beforeEach(() => {
    authGuardRuns = jest.spyOn(AuthGuard.prototype, 'canActivate');
  });

  afterEach(() => authGuardRuns.mockRestore());

  afterAll(async () => {
    await throttled.close();
  });

  const limitLogs = () =>
    (logSpies[0].mock.calls as Array<[string, { data: Record<string, unknown> }]>).filter(([event]) => event === 'rate_limit.exceeded');

  it('answers 429 to failing alyh_ requests over the per-IP limit without AuthGuard or a rejection log, and still serves another user from that IP', async () => {
    const failing = Array.from({ length: LIMIT + 2 }, () => newToken());
    const statuses: number[] = [];
    for (const token of failing) {
      statuses.push((await request(throttled.getHttpServer()).get(PREFERENCES).set('Authorization', bearer(token))).status);
    }

    expect(statuses).toEqual([401, 401, 401, 429, 429]);
    expect(authGuardRuns).toHaveBeenCalledTimes(LIMIT);
    expect(hookRejections()).toHaveLength(LIMIT);
    expect(limitLogs().map(([, ctx]) => ctx.data)).toEqual([
      { event: 'rate_limit.exceeded', keyKind: 'ip' },
      { event: 'rate_limit.exceeded', keyKind: 'ip' },
    ]);

    // Same client IP, whose bucket is exhausted: an accepted credential of another user is counted in that user's bucket.
    const accepted = seed({ id: 'cred-other', user_id: OTHER_USER, owner: { status: 'active', tenant_users: [{ tenant_id: TENANT, status: 'active' }] } });
    const served: number[] = [];
    for (let i = 0; i <= LIMIT; i += 1) {
      served.push((await request(throttled.getHttpServer()).get(PREFERENCES).set('Authorization', bearer(accepted))).status);
    }

    expect(served).toEqual([200, 200, 200, 429]);
    expect(getPreferencesBriefing).toHaveBeenCalledTimes(LIMIT);
    for (const call of getPreferencesBriefing.mock.calls as unknown[][]) expect(call).toEqual([OTHER_USER, TENANT]);
    expect(limitLogs().map(([, ctx]) => ctx.data.keyKind)).toEqual(['ip', 'ip', 'user']);
    expect(verifyBearer).not.toHaveBeenCalled();

    // NFR-02: the 429 and rejection logs carry no token, hash, user id or IP.
    const text = loggedText();
    for (const token of [...failing, accepted]) {
      expect(text).not.toContain(token);
      expect(text).not.toContain(sha256Hex(token));
    }
    expect(text).not.toContain('127.0.0.1');
    expect(JSON.stringify(limitLogs())).not.toContain(OTHER_USER);
  });
});
