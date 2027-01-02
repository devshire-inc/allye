/**
 * ALY-192 (SEC-PAT) regression: PAT, JWT and refresh principals resolve through one status-checked
 * identity loader; the PAT path never touches the user-context cache, a JWT cache entry is used only with its
 * MFA facts and after a status read, and inactive users, memberships and tenants are refused on the next request.
 *
 * Harness: the real AuthGuard, PatService and AuthenticationService.refreshToken; the Prisma double honours the
 * `tenant_users.where` it receives (status, tenant_id), and counts every operation; the Supabase double counts
 * factor lookups. Ported from two earlier test blocks.
 */
import { ExecutionContext, HttpException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { I18nService } from 'nestjs-i18n';
import { AuthenticationService } from '../../../../access/auth/authentication.service.js';
import { JwtService } from '../../../../access/jwt/jwt.service.js';
import { PatService } from '../../../../access/pat/pat.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { PasskeyNoticeService } from '../../../../access/passkeys/passkey-notice.service.js';
import { MfaTicketService } from '../../../../access/auth-bridge/mfa-ticket.service.js';
import { ConfigService } from '@nestjs/config';
import { AccountFailureLimiter } from '../../../../common/security/account-failure-limiter.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import * as userContextCache from '../../../../common/cache/user-context.cache.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { PlanLimitsService } from '../../../../common/plan-limits/plan-limits.service.js';
import { createMockI18nService } from '../../../mocks.js';

const USER = '11111111-1111-4111-8111-111111111111';
const TENANT_A = '22222222-2222-4222-8222-222222222222';
const TENANT_B = '33333333-3333-4333-8333-333333333333';
const TENANT_C = '55555555-5555-4555-8555-555555555555';
const TEAM_A = '44444444-4444-4444-8444-444444444444';
const TEAM_B = '66666666-6666-4666-8666-666666666666';
const TEAM_C = '77777777-7777-4777-8777-777777777777';
const PAT_BEARER = 'Bearer fnx_aaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const JWT_BEARER = 'Bearer header.payload.signature';
const NOW_MS = 1_800_000_000_000;
const CLIENT_IP = '203.0.113.7';
const FIVE_MIN = 5 * 60 * 1000;
const EXP = NOW_MS / 1000 + 900;

const USER_INACTIVE = {
  code: 'USER_INACTIVE',
  message: 'Your account is not active. Contact your organization administrator.',
};
const TENANT_INACTIVE = { code: 'TENANT_INACTIVE', message: 'Your organization is not active. Contact support.' };
const NO_LONGER_A_MEMBER = { message: 'You are no longer a member of this organization. Ask an admin of it to invite you again.' };
const MFA_ENROLLMENT_REQUIRED = { code: 'MFA_ENROLLMENT_REQUIRED' };

type Membership = {
  id: string;
  tenant_id: string;
  status?: string | null;
  tenant: { id: string; name: string; type: string; plan: null; status?: string | null; mfa_required: boolean };
};
type UserRow = {
  id: string;
  email: string;
  name: string;
  status?: string | null;
  tenant_users: Membership[];
  team_members: Array<{ team_id: string; role: string; team: { id: string; name: string; prefix: string; tenant_id: string } }>;
};

function membership(tenantId: string, overrides: { status?: string | null; tenantStatus?: string | null; mfa?: boolean } = {}): Membership {
  return {
    id: `membership-${tenantId}`,
    tenant_id: tenantId,
    status: 'status' in overrides ? overrides.status : 'active',
    tenant: {
      id: tenantId,
      name: `Tenant ${tenantId.slice(0, 4)}`,
      type: 'organization',
      plan: null,
      status: 'tenantStatus' in overrides ? overrides.tenantStatus : 'active',
      mfa_required: overrides.mfa ?? false,
    },
  };
}

function userRow(overrides: Partial<UserRow> = {}): UserRow {
  return {
    id: USER,
    email: 'u@x.test',
    name: 'U',
    status: 'active',
    tenant_users: [membership(TENANT_A)],
    team_members: [
      { team_id: TEAM_A, role: 'member', team: { id: TEAM_A, name: 'Team A', prefix: 'TA', tenant_id: TENANT_A } },
      { team_id: TEAM_B, role: 'member', team: { id: TEAM_B, name: 'Team B', prefix: 'TB', tenant_id: TENANT_B } },
    ],
    ...overrides,
  };
}

/** A user lookup that applies the `tenant_users.where` (status, tenant_id) it receives, like PostgreSQL would. */
function honouringUserLookup(current: () => UserRow | null) {
  return jest.fn(async (args: any) => {
    const row = current();
    if (!row) return null;
    const where = args?.select?.tenant_users?.where ?? args?.include?.tenant_users?.where;
    const tenant_users = row.tenant_users.filter(
      (tu) =>
        !where ||
        ((where.status === undefined || tu.status === where.status) &&
          (where.tenant_id === undefined || tu.tenant_id === where.tenant_id)),
    );
    return { ...row, tenant_users };
  });
}

function ctx(headers: Record<string, string>) {
  const req: any = { headers, query: {}, method: 'GET', originalUrl: '/api/x', ip: CLIENT_IP };
  const context = {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => ({}),
    getClass: () => AuthGuard,
  } as unknown as ExecutionContext;
  return { req, context };
}

async function expectRefusal(pending: Promise<unknown>, body: unknown) {
  const error = await pending.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(UnauthorizedException);
  expect((error as HttpException).getStatus()).toBe(401);
  expect((error as HttpException).getResponse()).toMatchObject(body as object);
}

// These tests isolate the rule under test from the PAT scope rule, which has its own spec.
const savedPatScopeMode = process.env.PAT_SCOPE_MODE;
beforeAll(() => { process.env.PAT_SCOPE_MODE = 'log'; });
afterAll(() => {
  if (savedPatScopeMode === undefined) delete process.env.PAT_SCOPE_MODE;
  else process.env.PAT_SCOPE_MODE = savedPatScopeMode;
});

describe('ALY-192 identity loader and user-context cache', () => {
  let now: number;
  let row: UserRow | null;
  let prisma: {
    authPat: { findFirst: jest.Mock; update: jest.Mock };
    user: { findFirst: jest.Mock; findUnique: jest.Mock; update: jest.Mock };
  };
  let listMfaFactors: jest.Mock;
  let jwt: { verifySkillDistributionExecutionBearer: jest.Mock; verifyBearer: jest.Mock; verifyToken: jest.Mock; sign: jest.Mock; signRefreshToken: jest.Mock };
  let guard: AuthGuard;
  let auth: AuthenticationService;

  const prismaOps = () =>
    prisma.authPat.findFirst.mock.calls.length + prisma.authPat.update.mock.calls.length + prisma.user.findFirst.mock.calls.length + prisma.user.findUnique.mock.calls.length;
  const resetCounts = () => {
    for (const mock of [prisma.authPat.findFirst, prisma.authPat.update, prisma.user.findFirst, prisma.user.findUnique, listMfaFactors]) mock.mockClear();
  };
  const pat = (headers: Record<string, string> = {}) => {
    const r = ctx({ authorization: PAT_BEARER, ...headers });
    return { req: r.req, pending: guard.canActivate(r.context) };
  };
  /** The next session and refresh token belong to this organization (TENANT_A by default). */
  const sessionOf = (tenantId: string) => {
    jwt.verifyBearer.mockResolvedValue({ userId: USER, tenantId, email: 'u@x.test', name: 'U', exp: EXP });
    jwt.verifyToken.mockResolvedValue({ userId: USER, tenantId, authTime: NOW_MS / 1000 - 60 });
  };
  const jwtCall = (headers: Record<string, string> = {}) => {
    const r = ctx({ authorization: JWT_BEARER, ...headers });
    return { req: r.req, pending: guard.canActivate(r.context) };
  };

  beforeAll(() => {
    for (const method of ['logInfo', 'logDebug', 'logWarn', 'logError', 'logOperationStart', 'logOperationEnd'] as const) {
      jest.spyOn(LoggerService, method).mockImplementation(() => undefined);
    }
  });

  afterAll(() => jest.restoreAllMocks());

  beforeEach(async () => {
    userContextCache.clearAllUserContext();
    now = NOW_MS;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    row = userRow();
    prisma = {
      authPat: {
        findFirst: jest.fn().mockResolvedValue({ id: 'pat-1', user_id: USER, tenant_id: TENANT_A }),
        update: jest.fn().mockResolvedValue({}),
      },
      user: {
        findFirst: honouringUserLookup(() => row),
        findUnique: honouringUserLookup(() => row),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    listMfaFactors = jest.fn().mockResolvedValue({ factors: [] });
    jwt = {
      verifySkillDistributionExecutionBearer: jest.fn().mockResolvedValue(null),
      verifyBearer: jest.fn().mockResolvedValue({ userId: USER, tenantId: TENANT_A, email: 'u@x.test', name: 'U', exp: EXP }),
      verifyToken: jest.fn().mockResolvedValue({ userId: USER, tenantId: TENANT_A, authTime: NOW_MS / 1000 - 60 }),
      sign: jest.fn().mockResolvedValue('new-access'),
      signRefreshToken: jest.fn().mockResolvedValue('new-refresh'),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        AuthGuard,
        PatService,
        { provide: PlanLimitsService, useValue: { assertWithinLimit: jest.fn(), assertNotOver: jest.fn() } },
        AuthenticationService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: jwt },
        { provide: SupabaseService, useValue: { listMfaFactors } },
        { provide: Reflector, useValue: { getAllAndOverride: jest.fn() } },
        { provide: PermissionsService, useValue: { getPermissionsAsStrings: jest.fn().mockResolvedValue([]) } },
        { provide: MfaTicketService, useValue: {} },
        { provide: PasskeyNoticeService, useValue: { tell: jest.fn() } },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: AccountFailureLimiter, useValue: { isBlocked: () => false, recordFailure: jest.fn(), clear: jest.fn(), keyFor: () => 'acct:test' } },
        { provide: I18nService, useValue: createMockI18nService() },
      ],
    }).compile();
    guard = moduleRef.get(AuthGuard);
    auth = moduleRef.get(AuthenticationService);
  });

  afterEach(() => {
    (Date.now as unknown as jest.SpyInstance).mockRestore();
  });

  describe('a PAT request never feeds the JWT path (AC-05, AC-06, AC-07, BR-03)', () => {
    beforeEach(() => {
      row = userRow({ tenant_users: [membership(TENANT_A, { mfa: true })] });
    });

    it('CONTROL: a JWT alone is blocked with MFA_ENROLLMENT_REQUIRED', async () => {
      await expectRefusal(jwtCall().pending, MFA_ENROLLMENT_REQUIRED);
    });

    it('AC-05: a JWT right after a PAT request is still blocked, with one factor lookup', async () => {
      await expect(pat().pending).resolves.toBe(true);

      await expectRefusal(jwtCall().pending, MFA_ENROLLMENT_REQUIRED);
      expect(listMfaFactors).toHaveBeenCalledTimes(1);
    });

    it('AC-05: the JWT request after a PAT carries tenantMfaRequired=true (feeds sudo)', async () => {
      listMfaFactors.mockResolvedValue({ factors: [{ factor_type: 'totp', status: 'verified' }] });
      jwt.verifyBearer.mockResolvedValue({ userId: USER, tenantId: TENANT_A, email: 'u@x.test', name: 'U', exp: EXP, mfaVerifiedAt: new Date(NOW_MS - 60_000).toISOString() });
      await pat().pending;

      const j = jwtCall();
      await expect(j.pending).resolves.toBe(true);
      expect({ tenantMfaRequired: j.req.user.tenantMfaRequired, mfaChecks: listMfaFactors.mock.calls.length }).toEqual({
        tenantMfaRequired: true,
        mfaChecks: 1,
      });
    });

    it('CONTROL: after the TTL expires a JWT-first request reloads MFA fields and is blocked', async () => {
      await pat().pending;
      now += FIVE_MIN + 1;
      await expectRefusal(jwtCall().pending, MFA_ENROLLMENT_REQUIRED);
    });

    it('AC-06: steady PAT traffic cannot keep the JWT path open across 6 TTL windows (30 min)', async () => {
      let jwtPassed = 0;
      for (let window = 0; window < 6; window++) {
        now += FIVE_MIN + 1;
        await pat().pending; // the heartbeat lands first
        now += 1000;
        const ok = await jwtCall().pending.catch(() => false);
        if (ok === true) jwtPassed++;
      }
      expect({ jwtPassed, mfaChecks: listMfaFactors.mock.calls.length }).toEqual({ jwtPassed: 0, mfaChecks: 6 });
    });

    it('AC-07: no PAT request calls the cache read or write functions, and it leaves the cache empty', async () => {
      const get = jest.spyOn(userContextCache, 'getUserContext');
      const set = jest.spyOn(userContextCache, 'setUserContext');
      try {
        await expect(pat().pending).resolves.toBe(true);
        expect(get).not.toHaveBeenCalled();
        expect(set).not.toHaveBeenCalled();
        expect(userContextCache.getCacheStats().size).toBe(0);
      } finally {
        get.mockRestore();
        set.mockRestore();
      }
    });

    it.each<[string, Partial<userContextCache.UserContext>]>([
      ['without tenantMfaRequired', {}],
      ['with tenantMfaRequired=true and no hasMfaEnrolled (a failed lookup)', { tenantMfaRequired: true }],
      ['without anyTenantMfaRequired (step-up fact)', { tenantMfaRequired: true, hasMfaEnrolled: false }],
    ])('AC-07: a cached entry %s is ignored and the context is reloaded from the database', async (_label, facts) => {
      userContextCache.setUserContext(USER, { userId: USER, tenantId: TENANT_A, teamIds: [TEAM_A], ...facts });

      await expectRefusal(jwtCall().pending, MFA_ENROLLMENT_REQUIRED);
      expect(listMfaFactors).toHaveBeenCalledTimes(1);
      expect(prisma.user.findFirst.mock.calls[0][0].select.tenant_users.where).toEqual({ status: 'active' });
    });

    it('BR-03: a failed factor lookup refuses with 503 and is never cached as usable', async () => {
      listMfaFactors.mockRejectedValue(new Error('upstream'));

      await expect(jwtCall().pending).rejects.toMatchObject({ status: 503 });
      await expect(jwtCall().pending).rejects.toMatchObject({ status: 503 });

      expect(listMfaFactors).toHaveBeenCalledTimes(2);
    });
  });

  describe('PAT path: active memberships of allowed tenants only (AC-08, AC-09, AC-10, AC-19, AC-23, BR-04)', () => {
    const twoMemberships = () =>
      userRow({ tenant_users: [membership(TENANT_B, { status: 'invited' }), membership(TENANT_A)] });

    it('AC-08: the PAT loader asks the DB for active memberships only', async () => {
      row = twoMemberships();
      await pat().pending;
      expect(prisma.user.findFirst).toHaveBeenCalledTimes(1);
      expect(prisma.user.findFirst.mock.calls[0][0].select.tenant_users.where).toEqual({ status: 'active' });
    });

    it.each(['invited', 'inactive', 'suspended'])('AC-08: a PAT never resolves to a %s membership', async (status) => {
      row = userRow({ tenant_users: [membership(TENANT_B, { status }), membership(TENANT_A)] });
      const r = pat();
      await expect(r.pending).resolves.toBe(true);
      expect(r.req.user).toMatchObject({ tenantId: TENANT_A, teamIds: [TEAM_A], teamId: TEAM_A, isPat: true });
    });

    it('AC-08: the JWT path resolves the same active tenant after a PAT request', async () => {
      row = twoMemberships();
      await pat().pending;
      const j = jwtCall();
      await expect(j.pending).resolves.toBe(true);
      expect(j.req.user.tenantId).toBe(TENANT_A);
    });

    it('AC-09: a PAT user with no active membership gets 401', async () => {
      row = userRow({ tenant_users: [membership(TENANT_B, { status: 'invited' })] });
      await expectRefusal(pat().pending, NO_LONGER_A_MEMBER);
    });

    it.each(['suspended', 'inactive', 'deleted', 'invited'])('AC-10: a %s user cannot authenticate with a PAT (401 USER_INACTIVE)', async (status) => {
      row = userRow({ status });
      await expectRefusal(pat().pending, USER_INACTIVE);
    });

    it('AC-10: a suspended user is refused with a JWT, including on a cache hit', async () => {
      await expect(jwtCall().pending).resolves.toBe(true);
      expect(userContextCache.getCacheStats().size).toBe(1);
      row = userRow({ status: 'suspended' });

      await expectRefusal(jwtCall().pending, USER_INACTIVE);
    });

    it.each<[string, Partial<UserRow>, unknown]>([
      ['a null user status', { status: null }, USER_INACTIVE],
      ['a missing user status', { status: undefined }, USER_INACTIVE],
    ])('AC-23: %s is not active on the PAT and JWT paths', async (_label, overrides, body) => {
      row = userRow(overrides);
      await expectRefusal(pat().pending, body);
      await expectRefusal(jwtCall().pending, body);
    });

    it.each<[string, string | null | undefined]>([
      ['null', null],
      ['missing', undefined],
    ])('AC-23: a %s membership status is not active even when the database returns the row', async (_label, status) => {
      row = userRow({ tenant_users: [membership(TENANT_A, { status })] });
      prisma.user.findFirst.mockImplementation(async () => row); // ignores the where: the JS check must refuse
      await expectRefusal(pat().pending, NO_LONGER_A_MEMBER);
      await expectRefusal(jwtCall().pending, NO_LONGER_A_MEMBER);
    });

    it.each(['inactive', 'suspended', 'cancelled', null, undefined])(
      'AC-19: a tenant with status %s is denied with 401 TENANT_INACTIVE on the PAT and JWT paths',
      async (tenantStatus) => {
        row = userRow({ tenant_users: [membership(TENANT_A, { tenantStatus })] });
        await expectRefusal(pat().pending, TENANT_INACTIVE);
        await expectRefusal(jwtCall().pending, TENANT_INACTIVE);
      },
    );

    it.each(['trial', 'expired'])('AC-19, D-06: a %s tenant is still served', async (tenantStatus) => {
      row = userRow({ tenant_users: [membership(TENANT_A, { tenantStatus })] });
      await expect(pat().pending).resolves.toBe(true);
      await expect(jwtCall().pending).resolves.toBe(true);
    });

    it('ALY-331 BR-02: a credential of a denied tenant is refused and never moves to the next allowed membership', async () => {
      row = userRow({ tenant_users: [membership(TENANT_A, { tenantStatus: 'suspended' }), membership(TENANT_B)] });
      await expectRefusal(pat().pending, TENANT_INACTIVE);
      await expectRefusal(jwtCall().pending, TENANT_INACTIVE);
    });

    it('ALY-214 AC-06: a partially removed user (inactive A, active B) is refused with a session of A and served with one of B', async () => {
      row = userRow({ tenant_users: [membership(TENANT_A, { status: 'inactive' }), membership(TENANT_B)] });
      await expectRefusal(jwtCall().pending, NO_LONGER_A_MEMBER);
      sessionOf(TENANT_B);
      const j = jwtCall();
      await expect(j.pending).resolves.toBe(true);
      expect(j.req.user).toMatchObject({ tenantId: TENANT_B, teamIds: [TEAM_B] });
    });

    it('ALY-331 D-07: a token or session that names no organization is refused before any person is read', async () => {
      prisma.authPat.findFirst.mockResolvedValue({ id: 'pat-1', user_id: USER, tenant_id: null });
      sessionOf(undefined as unknown as string);
      await expectRefusal(pat().pending, { message: 'User not associated with any tenant' });
      await expectRefusal(jwtCall().pending, { message: 'User not associated with any tenant' });
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('JWT cache hits re-read statuses (AC-11, AC-19, D-04)', () => {
    it('ALY-331 AC-06: refuses when the cached membership is no longer active, and never serves another one', async () => {
      row = userRow({ tenant_users: [membership(TENANT_A), membership(TENANT_B)] });
      const first = jwtCall();
      await first.pending;
      expect(first.req.user.tenantId).toBe(TENANT_A);

      row = userRow({ tenant_users: [membership(TENANT_A, { status: 'inactive' }), membership(TENANT_B)] });
      await expectRefusal(jwtCall().pending, NO_LONGER_A_MEMBER);
      await expectRefusal(jwtCall().pending, NO_LONGER_A_MEMBER);
    });

    it('ALY-331 D-09: the entry counts only for its organization, and each request still makes one query', async () => {
      row = userRow({ tenant_users: [membership(TENANT_A), membership(TENANT_B, { mfa: true })] });
      await jwtCall().pending;
      resetCounts();

      sessionOf(TENANT_B);
      await expectRefusal(jwtCall().pending, MFA_ENROLLMENT_REQUIRED);
      expect(prismaOps()).toBe(1);

      sessionOf(TENANT_A);
      resetCounts();
      const back = jwtCall();
      await expect(back.pending).resolves.toBe(true);
      expect(back.req.user).toMatchObject({ tenantId: TENANT_A, teamIds: [TEAM_A], anyTenantMfaRequired: true });
      expect(prismaOps()).toBe(1);
    });

    it('answers 401 when the cached membership is gone and no other active membership exists', async () => {
      await jwtCall().pending;
      row = userRow({ tenant_users: [membership(TENANT_A, { status: 'suspended' })] });
      await expectRefusal(jwtCall().pending, NO_LONGER_A_MEMBER);
    });

    it('answers 401 TENANT_INACTIVE when the cached tenant is suspended and there is no other', async () => {
      await jwtCall().pending;
      row = userRow({ tenant_users: [membership(TENANT_A, { tenantStatus: 'suspended' })] });
      await expectRefusal(jwtCall().pending, TENANT_INACTIVE);
    });

    it('AC-01, D-04: a team removal done on another replica shows on the next cache-hit request', async () => {
      row = userRow({
        team_members: [
          { team_id: TEAM_A, role: 'member', team: { id: TEAM_A, name: 'Team A', prefix: 'TA', tenant_id: TENANT_A } },
          { team_id: TEAM_C, role: 'member', team: { id: TEAM_C, name: 'Team C', prefix: 'TC', tenant_id: TENANT_A } },
        ],
      });
      const first = jwtCall();
      await first.pending;
      expect(first.req.user.teamIds).toEqual([TEAM_A, TEAM_C]);

      // Another replica removed the membership: this replica's cache is not invalidated.
      row = userRow({
        team_members: [
          { team_id: TEAM_C, role: 'member', team: { id: TEAM_C, name: 'Team C', prefix: 'TC', tenant_id: TENANT_A } },
        ],
      });
      const second = jwtCall();
      await expect(second.pending).resolves.toBe(true);
      expect(second.req.user.teamIds).toEqual([TEAM_C]);
    });

    it('AC-01, D-04: a team that is no longer a membership is not selectable by X-Team-Id on a cache hit', async () => {
      await jwtCall().pending;
      row = userRow({ team_members: [] });

      const second = jwtCall({ 'x-team-id': TEAM_A });
      await second.pending.catch(() => undefined);
      expect(second.req.user?.teamIds ?? []).toEqual([]);
      expect(second.req.user?.teamId).not.toBe(TEAM_A);
    });

    it('AC-01, D-04: teams of another tenant do not count on a cache hit, like the cache-miss load', async () => {
      await jwtCall().pending;
      row = userRow({
        team_members: [
          { team_id: TEAM_B, role: 'member', team: { id: TEAM_B, name: 'Team B', prefix: 'TB', tenant_id: TENANT_B } },
        ],
      });

      const second = jwtCall();
      await expect(second.pending).resolves.toBe(true);
      expect(second.req.user.teamIds).toEqual([]);
    });

    it('AC-01, D-04: the cache-hit read is one query that also selects team_members', async () => {
      await jwtCall().pending;
      resetCounts();

      await expect(jwtCall().pending).resolves.toBe(true);
      expect(prismaOps()).toBe(1);
      expect(prisma.user.findFirst.mock.calls[0][0].select.team_members).toEqual({
        where: { team: { deleted_at: null } },
        select: { team_id: true, team: { select: { tenant_id: true } } },
      });
    });

    it('carries exp (seconds) on req.user for the JWT principal', async () => {
      const j = jwtCall();
      await j.pending;
      expect(j.req.user.exp).toBe(EXP);
    });
  });

  describe('NFR-01: Prisma and Supabase operation counts', () => {
    it('a JWT cache miss makes one Prisma operation and no Supabase call outside an MFA tenant', async () => {
      await jwtCall().pending;
      expect({ prisma: prismaOps(), supabase: listMfaFactors.mock.calls.length }).toEqual({ prisma: 1, supabase: 0 });
    });

    it('a JWT cache hit makes exactly one Prisma operation (the status read) and no Supabase call', async () => {
      row = userRow({ tenant_users: [membership(TENANT_A, { mfa: true })] });
      listMfaFactors.mockResolvedValue({ factors: [{ factor_type: 'totp', status: 'verified' }] });
      jwt.verifyBearer.mockResolvedValue({ userId: USER, tenantId: TENANT_A, email: 'u@x.test', name: 'U', exp: EXP, mfaVerifiedAt: new Date(NOW_MS - 60_000).toISOString() });
      await jwtCall().pending;
      resetCounts();

      await expect(jwtCall().pending).resolves.toBe(true);
      expect({ prisma: prismaOps(), supabase: listMfaFactors.mock.calls.length }).toEqual({ prisma: 1, supabase: 0 });
      expect(prisma.user.findFirst.mock.calls[0][0].select.tenant_users.where).toEqual({ tenant_id: TENANT_A, status: 'active' });
    });

    it.each([false, true])('a PAT request (MFA tenant: %s) makes three Prisma operations and no Supabase call', async (mfa) => {
      row = userRow({ tenant_users: [membership(TENANT_A, { mfa })] });
      await expect(pat().pending).resolves.toBe(true);
      expect({ prisma: prismaOps(), supabase: listMfaFactors.mock.calls.length }).toEqual({ prisma: 3, supabase: 0 });
    });
  });

  describe('BR-08, AC-20: refresh resolves through the same loader as the guard', () => {
    const refresh = () => auth.refreshToken({ refreshToken: 'refresh-token' }, { correlationId: 'corr-1' });

    it.each<[string, () => UserRow, unknown]>([
      ['an inactive user', () => userRow({ status: 'suspended' }), USER_INACTIVE],
      ['a user with a null status', () => userRow({ status: null }), USER_INACTIVE],
      ['no active membership', () => userRow({ tenant_users: [membership(TENANT_A, { status: 'invited' })] }), NO_LONGER_A_MEMBER],
      ['every tenant denied', () => userRow({ tenant_users: [membership(TENANT_A, { tenantStatus: 'suspended' })] }), TENANT_INACTIVE],
    ])('answers 401 and issues nothing for %s, like the guard', async (_label, build, body) => {
      row = build();
      await expectRefusal(jwtCall().pending, body);

      await expectRefusal(refresh(), body);
      expect(jwt.sign).not.toHaveBeenCalled();
      expect(jwt.signRefreshToken).not.toHaveBeenCalled();
    });

    it('keeps the organization of the refresh token, with its teams, like the guard, not the first one (ALY-331 AC-05)', async () => {
      row = userRow({
        tenant_users: [
          membership(TENANT_C, { status: 'invited' }),
          membership(TENANT_A),
          membership(TENANT_B),
        ],
      });
      sessionOf(TENANT_B);
      const j = jwtCall();
      await expect(j.pending).resolves.toBe(true);

      const result = await refresh();

      expect(j.req.user.tenantId).toBe(TENANT_B);
      expect(result.tenant.id).toBe(TENANT_B);
      expect(result.user.tenantId).toBe(TENANT_B);
      expect(result.teams.map((team: { id: string }) => team.id)).toEqual([TEAM_B]);
      expect(jwt.sign).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_B }));
      expect(jwt.signRefreshToken).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_B }));
    });
  });

  describe('Observability: identity refusals log auth.rejected with reason, principal, route and user id', () => {
    let logWarn: jest.Mock;

    beforeEach(() => {
      logWarn = LoggerService.logWarn as unknown as jest.Mock;
      logWarn.mockClear();
    });

    function expectIdentityRejectionLogged(reason: string, principal: 'pat' | 'jwt') {
      const rejections = logWarn.mock.calls.filter(([event]) => event === 'auth.rejected');
      expect(rejections).toEqual([
        [
          'auth.rejected',
          {
            service: 'AuthGuard',
            method: 'canActivate',
            user: { id: USER },
            data: { event: 'auth.rejected', reason, principal, route: 'GET /api/x' },
          },
        ],
      ]);
      const logged = JSON.stringify(logWarn.mock.calls);
      for (const secret of [PAT_BEARER.slice(7), JWT_BEARER.slice(7), CLIENT_IP]) expect(logged).not.toContain(secret);
    }

    const refusals: Array<[string, () => UserRow, unknown]> = [
      ['user_inactive', () => userRow({ status: 'suspended' }), USER_INACTIVE],
      ['membership_inactive', () => userRow({ tenant_users: [membership(TENANT_A, { status: 'invited' })] }), NO_LONGER_A_MEMBER],
      ['tenant_inactive', () => userRow({ tenant_users: [membership(TENANT_A, { tenantStatus: 'suspended' })] }), TENANT_INACTIVE],
    ];

    it.each(refusals)('PAT path: logs %s and keeps the 401 body', async (reason, build, body) => {
      row = build();
      await expectRefusal(pat().pending, body);
      expectIdentityRejectionLogged(reason, 'pat');
    });

    it.each(refusals)('JWT cache miss: logs %s and keeps the 401 body', async (reason, build, body) => {
      row = build();
      await expectRefusal(jwtCall().pending, body);
      expectIdentityRejectionLogged(reason, 'jwt');
    });

    it.each(refusals)('JWT cache hit: logs %s and keeps the 401 body', async (reason, build, body) => {
      await expect(jwtCall().pending).resolves.toBe(true);
      expect(userContextCache.getCacheStats().size).toBe(1);
      logWarn.mockClear();
      row = build();

      await expectRefusal(jwtCall().pending, body);
      expectIdentityRejectionLogged(reason, 'jwt');
    });

    it.each<[string, () => UserRow, unknown]>([
      ['membership_inactive', () => userRow({ tenant_users: [membership(TENANT_A), membership(TENANT_B, { status: 'suspended' })] }), NO_LONGER_A_MEMBER],
      ['tenant_inactive', () => userRow({ tenant_users: [membership(TENANT_A), membership(TENANT_B, { tenantStatus: 'cancelled' })] }), TENANT_INACTIVE],
      ['user_inactive', () => userRow({ status: 'inactive' }), USER_INACTIVE],
    ])('a session of the second organization: logs %s and keeps the 401 body', async (reason, build, body) => {
      row = build();
      sessionOf(TENANT_B);
      await expectRefusal(jwtCall().pending, body);
      expectIdentityRejectionLogged(reason, 'jwt');
    });
  });
});
