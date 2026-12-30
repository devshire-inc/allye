/**
 * ALY-193.4 HookCredentialGuard (BR-04, BR-05, AC-07, AC-09, AC-10, AC-11, AC-24, D-10, D-13, D-18, NFR-01) and
 * ALY-193.5 renewal on use (BR-06, AC-12, D-11). The real guard, the real HookCredentialAuthService and the real
 * HookCredentialAuthRepository over a Prisma double that answers only `hookCredential.findUnique` honouring
 * `where.token_hash` and the renewal's conditional `hookCredential.updateMany` honouring its `where`, and
 * throws on any other access, so "no database read" is proven by the double itself. Contexts point at the real MemoriesController
 * handlers (GET /api/memories/preferences is the only allowlisted route). Tokens are generated throwaway values.
 */
import { ExecutionContext, HttpException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { HookCredentialAuthService } from '../../../../../access/hook-credentials/hook-credential-auth.service.js';
import { HookCredentialAuthRepository } from '../../../../../access/hook-credentials/infrastructure/hook-credential-auth.repository.js';
import { sha256Hex } from '../../../../../access/hook-credentials/hook-token.js';
import { HookCredentialGuard, type HookRequest } from '../../../../../access/permissions/guards/hook-credential.guard.js';
import { LoggerService } from '../../../../../common/logging/logger.service.js';
import { PrismaService } from '../../../../../database/prisma.service.js';
import { MemoriesController } from '../../../../../modules/memories/memories.controller.js';

const USER = '11111111-1111-4111-8111-111111111111';
const TENANT = '22222222-2222-4222-8222-222222222222';
const TENANT_B = '33333333-3333-4333-8333-333333333333';
const NOW = new Date('2026-10-22T12:00:00.000Z');
const DAY = 86_400_000;

const newToken = () => `alyh_${randomBytes(32).toString('base64url')}`;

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
  tenant: { status: string | null } | null;
}

function credentialRow(overrides: Partial<StoredCredential> = {}): StoredCredential {
  return {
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
    owner: { status: 'active', tenant_users: [{ tenant_id: TENANT, status: 'active' }] },
    tenant: { status: 'active' },
    ...overrides,
  };
}

interface RenewArgs {
  where: { id: string; revoked_at: null; expires_at: { gt: Date }; absolute_expires_at: { gt: Date } };
  data: { last_used_at: Date; expires_at: Date };
}

/**
 * Prisma double: one store keyed by token hash; any other model, method or argument shape throws. The read
 * returns a snapshot (as a database would); `beforeWrite` lets a test change the stored row between the read
 * and the renewal's conditional write (the race of AC-12), which the double evaluates on the stored row.
 */
function prismaDouble(store: Map<string, StoredCredential>) {
  const calls: unknown[] = [];
  const hooks: { beforeWrite?: () => void } = {};
  const findUnique = jest.fn(async (args: { where: { token_hash?: string } }) => {
    calls.push(args);
    const hash = args?.where?.token_hash;
    if (typeof hash !== 'string' || Object.keys(args.where).length !== 1) throw new Error('unexpected where');
    const row = store.get(hash);
    return row ? { ...row } : null;
  });
  const updateMany = jest.fn(async (args: RenewArgs) => {
    const { where, data } = args ?? ({} as RenewArgs);
    if (
      Object.keys(where ?? {}).sort().join() !== 'absolute_expires_at,expires_at,id,revoked_at' ||
      where.revoked_at !== null ||
      !(where.expires_at?.gt instanceof Date) ||
      !(where.absolute_expires_at?.gt instanceof Date) ||
      Object.keys(data ?? {}).sort().join() !== 'expires_at,last_used_at'
    ) {
      throw new Error('unexpected renewal shape');
    }
    hooks.beforeWrite?.();
    let count = 0;
    for (const row of store.values()) {
      if (
        row.id === where.id &&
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
  const hookCredential = new Proxy({ findUnique, updateMany }, {
    get(target, prop) {
      if (prop === 'findUnique') return target.findUnique;
      if (prop === 'updateMany') return target.updateMany;
      if (prop === 'then') return undefined;
      throw new Error(`unexpected prisma.hookCredential.${String(prop)}`);
    },
  });
  const prisma = new Proxy({}, {
    get(_target, prop) {
      if (prop === 'hookCredential') return hookCredential;
      if (prop === 'then') return undefined;
      throw new Error(`unexpected prisma.${String(prop)}`);
    },
  });
  return { prisma: prisma as unknown as PrismaService, findUnique, updateMany, calls, hooks };
}

const preferencesHandler = MemoriesController.prototype.getPreferences;
const statsHandler = MemoriesController.prototype.getStats;
const removeHandler = MemoriesController.prototype.remove;

function contextFor(options: {
  handler?: Function;
  method?: string;
  headers?: Record<string, string>;
  rawHeaders?: string[];
  query?: Record<string, unknown>;
}): { context: ExecutionContext; req: HookRequest } {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(options.headers ?? {})) headers[name.toLowerCase()] = value;
  const rawHeaders = options.rawHeaders ?? Object.entries(options.headers ?? {}).flat();
  const req = { method: options.method ?? 'GET', headers, rawHeaders, query: options.query ?? {} } as unknown as HookRequest;
  const context = {
    switchToHttp: () => ({ getRequest: () => req }),
    getClass: () => MemoriesController,
    getHandler: () => options.handler ?? preferencesHandler,
  } as unknown as ExecutionContext;
  return { context, req };
}

async function errorCode(promise: Promise<unknown>): Promise<{ status: number; code: string } | 'resolved'> {
  try {
    await promise;
    return 'resolved';
  } catch (error) {
    if (!(error instanceof HttpException)) throw error;
    return { status: error.getStatus(), code: (error.getResponse() as { code: string }).code };
  }
}

const codeOfRefusal = (req: HookRequest) => {
  const error = req.hookRefusal?.error;
  return error ? { status: error.getStatus(), code: (error.getResponse() as { code: string }).code } : undefined;
};

describe('HookCredentialGuard (ALY-193.4)', () => {
  let store: Map<string, StoredCredential>;
  let double: ReturnType<typeof prismaDouble>;
  let guard: HookCredentialGuard;
  let now: Date;
  let logSpies: jest.SpyInstance[];

  beforeEach(() => {
    store = new Map();
    double = prismaDouble(store);
    now = new Date(NOW);
    const service = new HookCredentialAuthService(new HookCredentialAuthRepository(double.prisma), { now: () => new Date(now) });
    guard = new HookCredentialGuard(service);
    logSpies = (['logWarn', 'logInfo', 'logError', 'logDebug'] as const).map((name) =>
      jest.spyOn(LoggerService, name).mockImplementation(() => undefined),
    );
  });

  afterEach(() => jest.restoreAllMocks());

  const expectNoLog = () => {
    for (const spy of logSpies) expect(spy).not.toHaveBeenCalled();
  };

  function seed(overrides: Partial<StoredCredential> = {}): string {
    const token = newToken();
    store.set(sha256Hex(token), credentialRow(overrides));
    return token;
  }

  describe('ownership (BR-04, NFR-01)', () => {
    it.each([
      ['no Authorization header', {}],
      ['a PAT bearer', { authorization: 'Bearer fnx_abcdef012345.throwaway-pat-secret' }],
      ['an API access token', { authorization: 'Bearer header.payload.sig' }],
      ['an alyh_ value without the bearer scheme', { authorization: `Basic ${newToken()}` }],
    ])('passes %s through with no database read and no state', async (_label, headers) => {
      const { context, req } = contextFor({ handler: statsHandler, headers });

      await expect(guard.canActivate(context)).resolves.toBe(true);

      expect(double.findUnique).not.toHaveBeenCalled();
      expect(req.hookPrincipal).toBeUndefined();
      expect(req.hookRefusal).toBeUndefined();
      expectNoLog();
    });

    it('passes an alyh_ value carried only in ?token= (it never enters the hook branch)', async () => {
      const { context, req } = contextFor({ query: { token: newToken() } });

      await expect(guard.canActivate(context)).resolves.toBe(true);

      expect(double.findUnique).not.toHaveBeenCalled();
      expect(req.hookPrincipal).toBeUndefined();
    });

    it('owns a request whose second raw Authorization header carries the alyh_ bearer', async () => {
      const token = seed();
      const { context } = contextFor({
        headers: { authorization: 'Bearer fnx_abcdef012345.throwaway-pat-secret' },
        rawHeaders: ['Authorization', 'Bearer fnx_abcdef012345.throwaway-pat-secret', 'Authorization', `Bearer ${token}`],
      });

      expect(await errorCode(guard.canActivate(context))).toEqual({ status: 401, code: 'HOOK_CREDENTIAL_INVALID' });
      expect(double.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('refusals before any read (AC-07, AC-09, AC-11, NFR-01): route, then bearer form, then tenant', () => {
    it.each([
      ['GET /api/memories/stats', statsHandler, 'GET'],
      ['DELETE /api/memories/:id (a @RequireSudo route)', removeHandler, 'DELETE'],
      ['HEAD on the allowlisted GET /api/memories/preferences', preferencesHandler, 'HEAD'],
      ['POST on the allowlisted GET handler', preferencesHandler, 'POST'],
    ])('answers 403 HOOK_CREDENTIAL_ROUTE_FORBIDDEN on %s', async (_label, handler, method) => {
      const { context } = contextFor({ handler, method, headers: { authorization: `Bearer ${seed()}` } });

      expect(await errorCode(guard.canActivate(context))).toEqual({ status: 403, code: 'HOOK_CREDENTIAL_ROUTE_FORBIDDEN' });
      expect(double.findUnique).not.toHaveBeenCalled();
      expectNoLog();
    });

    it.each([
      ['two spaces', (t: string) => `Bearer  ${t}`],
      ['a trailing space', (t: string) => `Bearer ${t} `],
      ['a tenant header too', (t: string) => `Bearer ${t}`],
    ])('decides route forbidden before the bearer form and tenant checks (%s)', async (label, form) => {
      const headers: Record<string, string> = { authorization: form(newToken()) };
      if (label === 'a tenant header too') headers['x-tenant-id'] = TENANT_B;
      const { context } = contextFor({ handler: statsHandler, headers });

      expect(await errorCode(guard.canActivate(context))).toEqual({ status: 403, code: 'HOOK_CREDENTIAL_ROUTE_FORBIDDEN' });
      expect(double.findUnique).not.toHaveBeenCalled();
    });

    it.each([
      ['two spaces after the scheme', (t: string) => `Bearer  ${t}`],
      ['a trailing space', (t: string) => `Bearer ${t} `],
      ['a leading space', (t: string) => ` Bearer ${t}`],
      ['a tab instead of the space', (t: string) => `Bearer\t${t}`],
      ['a short token', (t: string) => `Bearer ${t.slice(0, -1)}`],
      ['a long token', (t: string) => `Bearer ${t}A`],
      ['a character outside base64url', (t: string) => `Bearer ${t.slice(0, -1)}+`],
      ['trailing text', (t: string) => `Bearer ${t} extra`],
    ])('answers 401 HOOK_CREDENTIAL_INVALID for a malformed bearer: %s', async (_label, form) => {
      const token = seed();
      const { context } = contextFor({ headers: { authorization: form(token) } });

      expect(await errorCode(guard.canActivate(context))).toEqual({ status: 401, code: 'HOOK_CREDENTIAL_INVALID' });
      expect(double.findUnique).not.toHaveBeenCalled();
      expectNoLog();
    });

    it.each([
      ['alyh_ first', (t: string) => [`Bearer ${t}`, 'Bearer header.payload.sig']],
      ['alyh_ second', (t: string) => ['Bearer header.payload.sig', `Bearer ${t}`]],
      ['the same alyh_ twice', (t: string) => [`Bearer ${t}`, `Bearer ${t}`]],
    ])('answers 401 HOOK_CREDENTIAL_INVALID for two Authorization headers (%s)', async (_label, values) => {
      const [first, second] = values(seed());
      const { context } = contextFor({
        headers: { authorization: first },
        rawHeaders: ['Authorization', first, 'authorization', second],
      });

      expect(await errorCode(guard.canActivate(context))).toEqual({ status: 401, code: 'HOOK_CREDENTIAL_INVALID' });
      expect(double.findUnique).not.toHaveBeenCalled();
    });

    it('accepts the scheme in any case', async () => {
      const { context, req } = contextFor({ headers: { authorization: `bEaReR ${seed()}` } });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(req.hookPrincipal?.credentialId).toBe('cred-1');
    });

    it.each([
      ['X-Tenant-Id', { 'x-tenant-id': TENANT }, {}],
      ['X-User-Id', { 'x-user-id': USER }, {}],
      ['a tenantId query parameter', {}, { tenantId: TENANT }],
      ['an empty tenantId query parameter', {}, { tenantId: '' }],
    ])('answers 403 HOOK_CREDENTIAL_TENANT_FIXED for %s', async (_label, extra, query) => {
      const { context } = contextFor({ headers: { authorization: `Bearer ${seed()}`, ...extra }, query });

      expect(await errorCode(guard.canActivate(context))).toEqual({ status: 403, code: 'HOOK_CREDENTIAL_TENANT_FIXED' });
      expect(double.findUnique).not.toHaveBeenCalled();
      expectNoLog();
    });

    it('checks the bearer form before the tenant headers', async () => {
      const { context } = contextFor({ headers: { authorization: `Bearer  ${seed()}`, 'x-tenant-id': TENANT } });

      expect(await errorCode(guard.canActivate(context))).toEqual({ status: 401, code: 'HOOK_CREDENTIAL_INVALID' });
    });

    it('ignores X-Team-Id: the principal carries no team (AC-11, D-18)', async () => {
      const { context, req } = contextFor({ headers: { authorization: `Bearer ${seed()}`, 'x-team-id': 'team-1' } });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(req.user).toMatchObject({ teamId: undefined, teamIds: [] });
    });
  });

  describe('accepted credential (BR-05, D-13, D-18)', () => {
    it('reads the credential once by token hash and sets hookPrincipal and req.user', async () => {
      const token = seed();
      const { context, req } = contextFor({ headers: { authorization: `Bearer ${token}` } });

      await expect(guard.canActivate(context)).resolves.toBe(true);

      expect(double.findUnique).toHaveBeenCalledTimes(1);
      expect((double.calls[0] as { where: unknown }).where).toEqual({ token_hash: sha256Hex(token) });
      expect(req.hookRefusal).toBeUndefined();
      expect(req.hookPrincipal).toEqual({
        credentialId: 'cred-1',
        userId: USER,
        tenantId: TENANT,
        grantId: 'grant-1',
        clientId: 'client-1',
        scopes: ['memories:preferences:read', 'agent_runs:write'],
        expiresAt: new Date(NOW.getTime() + 30 * DAY),
        absoluteExpiresAt: new Date(NOW.getTime() + 90 * DAY),
      });
      expect(req.user).toEqual({
        userId: USER,
        tenantId: TENANT,
        teamId: undefined,
        teamIds: [],
        hookCredentialId: 'cred-1',
        scopes: ['memories:preferences:read', 'agent_runs:write'],
        isHookCredential: true,
        principal: 'hook',
      });
      expectNoLog();
    });

    it('accepts one millisecond before expiresAt and before absoluteExpiresAt (AC-09)', async () => {
      const token = seed({ expires_at: new Date(NOW.getTime() + 1), absolute_expires_at: new Date(NOW.getTime() + 1) });
      const { context, req } = contextFor({ headers: { authorization: `Bearer ${token}` } });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(req.hookPrincipal?.credentialId).toBe('cred-1');
    });

    it.each(['trial', 'expired'])('accepts a tenant whose status is %s (AC-24)', async (status) => {
      const { context, req } = contextFor({ headers: { authorization: `Bearer ${seed({ tenant: { status } })}` } });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(req.hookPrincipal?.tenantId).toBe(TENANT);
    });

    it('accepts when any membership row of the user in the credential tenant is active', async () => {
      const token = seed({
        owner: { status: 'active', tenant_users: [{ tenant_id: TENANT, status: 'inactive' }, { tenant_id: TENANT, status: 'active' }] },
      });
      const { context, req } = contextFor({ headers: { authorization: `Bearer ${token}` } });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(req.hookPrincipal?.userId).toBe(USER);
    });
  });

  describe('refusals after the read are recorded, never thrown (D-10)', () => {
    async function refusalFor(overrides: Partial<StoredCredential> | null, at: Date = NOW) {
      const token = overrides === null ? newToken() : seed(overrides);
      now = at;
      const { context, req } = contextFor({ headers: { authorization: `Bearer ${token}` } });
      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(req.hookPrincipal).toBeUndefined();
      expect(req.user).toBeUndefined();
      expect(double.findUnique).toHaveBeenCalledTimes(1);
      expect(double.updateMany).not.toHaveBeenCalled();
      expectNoLog();
      return { ...codeOfRefusal(req), reason: req.hookRefusal?.reason, credentialId: req.hookRefusal?.credentialId };
    }

    it('records an unknown credential as invalid, without a credential id', async () => {
      expect(await refusalFor(null)).toEqual({ status: 401, code: 'HOOK_CREDENTIAL_INVALID', reason: 'invalid', credentialId: undefined });
    });

    it('records a revoked credential', async () => {
      expect(await refusalFor({ revoked_at: new Date(NOW.getTime() - 1) })).toEqual({
        status: 401, code: 'HOOK_CREDENTIAL_INVALID', reason: 'revoked', credentialId: 'cred-1',
      });
    });

    it.each([
      ['at expiresAt', { expires_at: NOW }],
      ['past expiresAt', { expires_at: new Date(NOW.getTime() - 1) }],
      ['at absoluteExpiresAt', { absolute_expires_at: NOW }],
      ['past absoluteExpiresAt', { absolute_expires_at: new Date(NOW.getTime() - 1) }],
    ])('records a credential %s as expired', async (_label, overrides) => {
      expect(await refusalFor(overrides)).toEqual({ status: 401, code: 'HOOK_CREDENTIAL_INVALID', reason: 'expired', credentialId: 'cred-1' });
    });

    it('records a credential without the route scope as scope (403 route forbidden)', async () => {
      expect(await refusalFor({ scopes: ['agent_runs:write'] })).toEqual({
        status: 403, code: 'HOOK_CREDENTIAL_ROUTE_FORBIDDEN', reason: 'scope', credentialId: 'cred-1',
      });
    });

    it.each(['inactive', 'suspended', 'invited', 'deleted', null])('records a user whose status is %s as user_inactive (AC-10)', async (status) => {
      expect(await refusalFor({ owner: { status, tenant_users: [{ tenant_id: TENANT, status: 'active' }] } })).toEqual({
        status: 401, code: 'USER_INACTIVE', reason: 'user_inactive', credentialId: 'cred-1',
      });
    });

    it('records a missing user as user_inactive', async () => {
      expect(await refusalFor({ owner: null })).toMatchObject({ code: 'USER_INACTIVE', reason: 'user_inactive' });
    });

    it.each([
      ['inactive', [{ tenant_id: TENANT, status: 'inactive' }]],
      ['suspended', [{ tenant_id: TENANT, status: 'suspended' }]],
      ['invited', [{ tenant_id: TENANT, status: 'invited' }]],
      ['without status', [{ tenant_id: TENANT, status: null }]],
      ['missing', []],
      ['missing, while active in another tenant', [{ tenant_id: TENANT_B, status: 'active' }]],
      ['inactive, while active in another tenant', [{ tenant_id: TENANT, status: 'inactive' }, { tenant_id: TENANT_B, status: 'active' }]],
    ])('records a membership %s as membership_inactive (AC-10, D-13)', async (_label, tenantUsers) => {
      expect(await refusalFor({ owner: { status: 'active', tenant_users: tenantUsers } })).toEqual({
        status: 401, code: 'MEMBERSHIP_INACTIVE', reason: 'membership_inactive', credentialId: 'cred-1',
      });
    });

    it.each(['inactive', 'suspended', 'cancelled', null])('records a tenant whose status is %s as tenant_inactive (AC-10)', async (status) => {
      expect(await refusalFor({ tenant: { status } })).toEqual({
        status: 401, code: 'TENANT_INACTIVE', reason: 'tenant_inactive', credentialId: 'cred-1',
      });
    });

    it('records a missing tenant as tenant_inactive', async () => {
      expect(await refusalFor({ tenant: null })).toMatchObject({ code: 'TENANT_INACTIVE', reason: 'tenant_inactive' });
    });

    it('reads the live facts on every request: a deactivation refuses the next call, a reactivation serves it (AC-10)', async () => {
      const token = seed();
      const hash = sha256Hex(token);
      const call = async () => {
        const { context, req } = contextFor({ headers: { authorization: `Bearer ${token}` } });
        await guard.canActivate(context);
        return req.hookPrincipal ? 'served' : codeOfRefusal(req)?.code;
      };

      expect(await call()).toBe('served');
      store.set(hash, credentialRow({ owner: { status: 'active', tenant_users: [{ tenant_id: TENANT, status: 'inactive' }] } }));
      expect(await call()).toBe('MEMBERSHIP_INACTIVE');
      store.set(hash, credentialRow({ tenant: { status: 'suspended' } }));
      expect(await call()).toBe('TENANT_INACTIVE');
      store.set(hash, credentialRow());
      expect(await call()).toBe('served');
      expect(double.findUnique).toHaveBeenCalledTimes(4);
    });
  });

  describe('renewal on use (ALY-193.5: BR-06, AC-12, D-11)', () => {
    const stored = (token: string) => store.get(sha256Hex(token))!;
    const call = async (token: string) => {
      const { context, req } = contextFor({ headers: { authorization: `Bearer ${token}` } });
      await expect(guard.canActivate(context)).resolves.toBe(true);
      return req;
    };

    it('renews an accepted credential in one conditional write with the application clock', async () => {
      const token = seed({ expires_at: new Date(NOW.getTime() + 5 * DAY) });

      const req = await call(token);

      expect(double.updateMany).toHaveBeenCalledTimes(1);
      expect(double.updateMany).toHaveBeenCalledWith({
        where: { id: 'cred-1', revoked_at: null, expires_at: { gt: NOW }, absolute_expires_at: { gt: NOW } },
        data: { last_used_at: NOW, expires_at: new Date(NOW.getTime() + 30 * DAY) },
      });
      expect(stored(token).last_used_at).toEqual(NOW);
      expect(stored(token).expires_at).toEqual(new Date(NOW.getTime() + 30 * DAY));
      expect(req.hookPrincipal?.expiresAt).toEqual(new Date(NOW.getTime() + 30 * DAY));
      expectNoLog();
    });

    it('clamps expiresAt to absoluteExpiresAt: a use on day 70 gets day 90', async () => {
      const paired = new Date(NOW.getTime() - 70 * DAY);
      const day90 = new Date(paired.getTime() + 90 * DAY);
      const token = seed({ expires_at: new Date(paired.getTime() + 75 * DAY), absolute_expires_at: day90 });

      const req = await call(token);

      expect(stored(token).expires_at).toEqual(day90);
      expect(stored(token).last_used_at).toEqual(NOW);
      expect(req.hookPrincipal).toMatchObject({ expiresAt: day90, absoluteExpiresAt: day90 });
    });

    it('renews a credential used one millisecond before expiresAt', async () => {
      const token = seed({ expires_at: new Date(NOW.getTime() + 1) });

      const req = await call(token);

      expect(req.hookPrincipal?.credentialId).toBe('cred-1');
      expect(stored(token).expires_at).toEqual(new Date(NOW.getTime() + 30 * DAY));
    });

    it('slides the expiry on every use with the request time', async () => {
      const token = seed();
      await call(token);
      now = new Date(NOW.getTime() + 20 * DAY);
      await call(token);

      expect(stored(token).last_used_at).toEqual(now);
      expect(stored(token).expires_at).toEqual(new Date(now.getTime() + 30 * DAY));
      expect(double.updateMany).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['revoked', (row: StoredCredential) => { row.revoked_at = new Date(NOW.getTime() - 1); }],
      ['expired (expiresAt reached)', (row: StoredCredential) => { row.expires_at = new Date(NOW); }],
      ['past absoluteExpiresAt', (row: StoredCredential) => { row.absolute_expires_at = new Date(NOW.getTime() - 1); }],
    ])('writes nothing and records 401 HOOK_CREDENTIAL_INVALID when the credential was %s between the read and the write', async (_label, change) => {
      const token = seed();
      const before = { ...stored(token) };
      double.hooks.beforeWrite = () => change(stored(token));

      const req = await call(token);

      expect(double.updateMany).toHaveBeenCalledTimes(1);
      expect(req.hookPrincipal).toBeUndefined();
      expect(req.user).toBeUndefined();
      expect(codeOfRefusal(req)).toEqual({ status: 401, code: 'HOOK_CREDENTIAL_INVALID' });
      expect(req.hookRefusal).toMatchObject({ reason: 'invalid', credentialId: 'cred-1' });
      expect(stored(token).last_used_at).toBeNull();
      expect(stored(token).expires_at.getTime()).toBeLessThanOrEqual(before.expires_at.getTime());
      expectNoLog();
    });

    it('fails closed when the renewal write throws (no principal, error propagates)', async () => {
      const token = seed();
      double.updateMany.mockRejectedValueOnce(new Error('db down'));
      const { context, req } = contextFor({ headers: { authorization: `Bearer ${token}` } });

      await expect(guard.canActivate(context)).rejects.toThrow('db down');
      expect(req.hookPrincipal).toBeUndefined();
    });
  });

  it('fails closed when the read throws (no principal, error propagates)', async () => {
    const token = seed();
    double.findUnique.mockRejectedValueOnce(new Error('db down'));
    const { context, req } = contextFor({ headers: { authorization: `Bearer ${token}` } });

    await expect(guard.canActivate(context)).rejects.toThrow('db down');
    expect(req.hookPrincipal).toBeUndefined();
  });
});
