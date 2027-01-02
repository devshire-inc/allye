/**
 * ALY-191 regression: POST /api/auth/mfa/admin-reset only resets the MFA of a member of the
 * caller's tenant (BR-01, AC-01, AC-02, D-01).
 *
 * Real AuthController, AuthService and AuthenticationService over HTTP; Prisma and Supabase are
 * mocked. `tenantUser.findFirst` emulates Prisma's filter semantics, including dropping filters whose
 * value is undefined, so a query that loses the tenant scope would match another tenant's row.
 */
import { ExecutionContext, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { TenantUserStatus } from '@prisma/client';
import { I18nService } from 'nestjs-i18n';
import request from 'supertest';
import { AuthController } from '../../../../access/auth/auth.controller.js';
import { AuthService } from '../../../../access/auth/auth.service.js';
import { AuthenticationService } from '../../../../access/auth/authentication.service.js';
import { InviteService } from '../../../../access/auth/invite.service.js';
import { PasswordService } from '../../../../access/auth/password.service.js';
import { ProfileService } from '../../../../access/auth/profile.service.js';
import { SignupService } from '../../../../access/auth/signup.service.js';
import { JwtService } from '../../../../access/jwt/jwt.service.js';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsGuard } from '../../../../access/permissions/guards/permissions.guard.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import { MfaTicketService } from '../../../../access/auth-bridge/mfa-ticket.service.js';
import { ConfigService } from '@nestjs/config';
import { AccountFailureLimiter } from '../../../../common/security/account-failure-limiter.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { ResponseEnvelopeInterceptor } from '../../../../common/http/response.interceptor.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PUSH_SUBSCRIPTION_CLEANER } from '../../../../modules/live/push/push-subscription-cleaner.port.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { UsersService } from '../../../../modules/users/users.service.js';
import { PasskeyNoticeService } from '../../../../access/passkeys/passkey-notice.service.js';
import { PasskeyTable, turnPasskeysOn } from '../../../support/passkey-table.js';
import { createMockI18nService } from '../../../mocks.js';

const ROUTE = '/api/auth/mfa/admin-reset';
const ADMIN_A = 'admin-A';
const TENANT_A = 'tenant-A';
const TENANT_B = 'tenant-B';
const MEMBER_A = 'member-A';
const USER_ONLY_IN_B = 'user-only-in-B';
const NOT_FOUND_BODY = { code: 'USER_NOT_FOUND', message: 'User not found in this organization.' };

interface MembershipRow {
  id: string;
  tenant_id: string;
  user_id: string;
  status: TenantUserStatus;
  /** Status of the organization; 'active' when not given. */
  organization?: 'active' | 'cancelled';
  /** Status of the account; 'active' when not given. */
  account?: 'active' | 'invited';
}

describe('ALY-191 POST /api/auth/mfa/admin-reset is scoped to the caller tenant', () => {
  let app: INestApplication;
  let principal: Record<string, unknown>;
  let memberships: MembershipRow[];
  let findFirst: jest.Mock;
  let count: jest.Mock;
  let cleaner: { deleteAllForUser: jest.Mock };
  let supabase: { listMfaFactors: jest.Mock; deleteMfaFactor: jest.Mock };
  /** Organizations that require two steps. */
  let requiring: string[];
  const passkey = new PasskeyTable();
  const tell = jest.fn();
  const createMany = jest.fn();
  const database = {
    tenantUser: {} as { findFirst: jest.Mock; count: jest.Mock },
    passkey,
    auditLog: { createMany },
    $queryRaw: jest.fn(async () => []),
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => work(database),
  };

  beforeAll(async () => {
    jest.spyOn(LoggerService, 'logInfo').mockImplementation();
    jest.spyOn(LoggerService, 'logWarn').mockImplementation();
    jest.spyOn(LoggerService, 'logError').mockImplementation();

    findFirst = jest.fn();
    count = jest.fn();
    cleaner = { deleteAllForUser: jest.fn() };
    supabase = { listMfaFactors: jest.fn(), deleteMfaFactor: jest.fn() };

    database.tenantUser = { findFirst, count };
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        AuthService,
        AuthenticationService,
        { provide: PrismaService, useValue: database },
        { provide: PasskeyNoticeService, useValue: { tell } },
        { provide: PUSH_SUBSCRIPTION_CLEANER, useValue: cleaner },
        { provide: SupabaseService, useValue: supabase },
        { provide: I18nService, useValue: createMockI18nService() },
        { provide: JwtService, useValue: {} },
        { provide: PermissionsService, useValue: {} },
        { provide: MfaTicketService, useValue: {} },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: AccountFailureLimiter, useValue: { isBlocked: () => false, recordFailure: jest.fn(), clear: jest.fn(), keyFor: () => 'acct:test' } },
        { provide: UsersService, useValue: {} },
        { provide: SignupService, useValue: {} },
        { provide: PasswordService, useValue: {} },
        { provide: ProfileService, useValue: {} },
        { provide: InviteService, useValue: {} },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate: (c: ExecutionContext) => {
          c.switchToHttp().getRequest().user = { ...principal };
          return true;
        },
      })
      .overrideGuard(PermissionsGuard)
      .useValue({ canActivate: () => true })
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    principal = { userId: ADMIN_A, tenantId: TENANT_A };
    requiring = [];
    passkey.rows.length = 0;
    passkey.isDown = false;
    tell.mockReset();
    createMany.mockReset();
    memberships = [
      { id: 'tu-b', tenant_id: TENANT_B, user_id: USER_ONLY_IN_B, status: TenantUserStatus.active },
    ];
    findFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      const holds = (m: MembershipRow, clause: Record<string, any>): boolean =>
        Object.entries(clause).every(([key, value]) => {
          if (key === 'OR') return value.some((one: Record<string, any>) => holds(m, one));
          if (key === 'user') return (m.account ?? 'active') !== value.status.not;
          return value === undefined || m[key as keyof MembershipRow] === value;
        });
      const row = memberships.find((m) => holds(m, where));
      return row ? { id: row.id } : null;
    });
    // emulates the filter of "belongs elsewhere"
    count.mockReset().mockImplementation(async ({ where }: { where: any }) =>
      memberships.filter(
        (m) =>
          m.user_id === where.user_id &&
          (where.tenant.mfa_required ? m.status === where.status && requiring.includes(m.tenant_id) : m.tenant_id !== where.tenant_id.not) &&
          (where.status.in ?? [where.status]).includes(m.status) &&
          (m.organization ?? 'active') !== where.tenant.status?.not,
      ).length,
    );
    supabase.listMfaFactors.mockReset();
    supabase.deleteMfaFactor.mockReset();
    cleaner.deleteAllForUser.mockReset();
    supabase.listMfaFactors.mockResolvedValue({ factors: [{ id: 'f1' }, { id: 'f2' }] });
    supabase.deleteMfaFactor.mockResolvedValue(undefined);
  });

  const reset = (body: unknown) => request(app.getHttpServer()).post(ROUTE).send(body as object);

  function expectNotFoundWithoutSupabase(res: request.Response) {
    expect(res.status).toBe(404);
    expect(res.body.error).toEqual({ statusCode: 404, message: NOT_FOUND_BODY });
    expect(supabase.listMfaFactors).not.toHaveBeenCalled();
    expect(supabase.deleteMfaFactor).not.toHaveBeenCalled();
  }

  describe('AC-01: target without a membership in the caller tenant', () => {
    it('answers 404 USER_NOT_FOUND for a user who belongs only to another tenant and never calls Supabase', async () => {
      const res = await reset({ userId: USER_ONLY_IN_B });

      expectNotFoundWithoutSupabase(res);
      expect(findFirst).toHaveBeenCalledTimes(1);
      expect(findFirst).toHaveBeenCalledWith({
        where: {
          tenant_id: TENANT_A,
          user_id: USER_ONLY_IN_B,
          OR: [{ status: 'suspended' }, { status: 'active', user: { status: { not: 'invited' } } }],
        },
        select: { id: true },
      });
    });

    it('answers the same 404 USER_NOT_FOUND for an unknown user id (no cross-tenant existence oracle)', async () => {
      const res = await reset({ userId: 'nobody' });

      expectNotFoundWithoutSupabase(res);
    });
  });

  describe('AC-01 hardening: malformed input never reaches Prisma or Supabase', () => {
    it.each<[string, unknown]>([
      ['missing userId', {}],
      ['empty userId', { userId: '' }],
      ['numeric userId', { userId: 42 }],
      ['object filter as userId', { userId: { not: 'nobody' } }],
    ])('answers 404 USER_NOT_FOUND for %s', async (_label, body) => {
      const res = await reset(body);

      expectNotFoundWithoutSupabase(res);
      expect(findFirst).not.toHaveBeenCalled();
    });

    it.each<[string, Record<string, unknown>]>([
      ['without tenantId', { userId: ADMIN_A }],
      ['with a null tenantId', { userId: ADMIN_A, tenantId: null }],
    ])('answers 404 USER_NOT_FOUND when req.user is %s', async (_label, user) => {
      principal = user;

      const res = await reset({ userId: USER_ONLY_IN_B });

      expectNotFoundWithoutSupabase(res);
      expect(findFirst).not.toHaveBeenCalled();
    });
  });

  describe('AC-02: target who is still a member of the caller tenant', () => {
    it.each([
      TenantUserStatus.active,
      TenantUserStatus.suspended,
    ])('deletes every factor and answers 200 for a %s member', async (status) => {
      memberships.push({ id: 'tu-a', tenant_id: TENANT_A, user_id: MEMBER_A, status });

      const res = await reset({ userId: MEMBER_A });

      expect(res.status).toBe(200);
      expect(res.body.error).toBeUndefined();
      expect(res.body.data).toEqual({ message: 'MFA reset successfully' });
      expect(supabase.listMfaFactors).toHaveBeenCalledWith(MEMBER_A);
      expect(supabase.deleteMfaFactor).toHaveBeenCalledTimes(2);
      expect(supabase.deleteMfaFactor).toHaveBeenCalledWith(MEMBER_A, 'f1');
      expect(supabase.deleteMfaFactor).toHaveBeenCalledWith(MEMBER_A, 'f2');
    });

    // ALY-332 AC-23, D-09: the same 404 for every pending person, before anything tells whether they have an account
    it.each<[string, TenantUserStatus, 'active' | 'invited', TenantUserStatus | undefined]>([
      ['a working account', TenantUserStatus.invited, 'active', undefined],
      ['a working account of another organization', TenantUserStatus.invited, 'active', TenantUserStatus.active],
      ['a new account', TenantUserStatus.invited, 'invited', undefined],
      ['a new account invited before that release', TenantUserStatus.active, 'invited', undefined],
    ])('a pending person with %s is 404 and keeps every factor', async (_label, status, account, elsewhere) => {
      memberships.push({ id: 'tu-a', tenant_id: TENANT_A, user_id: MEMBER_A, status, account });
      if (elsewhere) memberships.push({ id: 'tu-b2', tenant_id: TENANT_B, user_id: MEMBER_A, status: elsewhere, account });

      expectNotFoundWithoutSupabase(await reset({ userId: MEMBER_A }));
    });

    it.each<[string, TenantUserStatus | undefined]>([
      ['nowhere else', undefined],
      ['active in another organization', TenantUserStatus.active],
    ])('ALY-309 AC-05: a removed person who is %s is 404 and keeps every factor', async (_label, elsewhere) => {
      memberships.push({ id: 'tu-a', tenant_id: TENANT_A, user_id: MEMBER_A, status: TenantUserStatus.inactive });
      if (elsewhere) memberships.push({ id: 'tu-b2', tenant_id: TENANT_B, user_id: MEMBER_A, status: elsewhere });

      expectNotFoundWithoutSupabase(await reset({ userId: MEMBER_A }));
    });

    it('answers 200 when the member has no factors', async () => {
      memberships.push({ id: 'tu-a', tenant_id: TENANT_A, user_id: MEMBER_A, status: TenantUserStatus.active });
      supabase.listMfaFactors.mockResolvedValue({ factors: [] });

      const res = await reset({ userId: MEMBER_A });

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ message: 'MFA reset successfully' });
      expect(supabase.deleteMfaFactor).not.toHaveBeenCalled();
    });

    it('answers 503 when the provider fails after the membership is found, so it can be repeated (ALY-404 AC-16)', async () => {
      memberships.push({ id: 'tu-a', tenant_id: TENANT_A, user_id: MEMBER_A, status: TenantUserStatus.active });
      supabase.listMfaFactors.mockRejectedValue(new Error('supabase down'));

      const res = await reset({ userId: MEMBER_A });

      expect(res.status).toBe(503);
      expect(res.body.error).toEqual({
        statusCode: 503,
        message: { code: 'AUTH_UNAVAILABLE', message: 'Authentication is temporarily unavailable', retryable: true },
      });
      expect(supabase.deleteMfaFactor).not.toHaveBeenCalled();
    });
  });

  describe('admin-limit AC-01 and AC-04: a person who also belongs to another organization', () => {
    const here = () => memberships.push({ id: 'tu-a', tenant_id: TENANT_A, user_id: MEMBER_A, status: TenantUserStatus.active });
    const elsewhere = (status: TenantUserStatus, organization?: 'cancelled') =>
      memberships.push({ id: 'tu-b2', tenant_id: TENANT_B, user_id: MEMBER_A, status, organization });

    it.each([TenantUserStatus.active, TenantUserStatus.suspended])(
      'with a %s membership there: 403, and no factor or push subscription is removed',
      async (status) => {
        here();
        elsewhere(status);

        const res = await reset({ userId: MEMBER_A });

        expect(res.status).toBe(403);
        expect(res.body.error.message).toEqual({ code: 'MFA_RESET_NOT_ALLOWED', message: 'Only the person or Allye support can do this.' });
        expect(supabase.listMfaFactors).not.toHaveBeenCalled();
        expect(supabase.deleteMfaFactor).not.toHaveBeenCalled();
        expect(cleaner.deleteAllForUser).not.toHaveBeenCalled();
      },
    );

    it.each<[string, TenantUserStatus, 'cancelled' | undefined]>([
      ['a pending invite', TenantUserStatus.invited, undefined],
      ['an inactive membership', TenantUserStatus.inactive, undefined],
      ['an active membership in a cancelled organization', TenantUserStatus.active, 'cancelled'],
    ])('with %s there: the reset works as before', async (_label, status, organization) => {
      here();
      elsewhere(status, organization);

      const res = await reset({ userId: MEMBER_A });

      expect(res.status).toBe(200);
      expect(supabase.deleteMfaFactor).toHaveBeenCalledTimes(2);
      expect(cleaner.deleteAllForUser).toHaveBeenCalledWith(MEMBER_A);
    });

    it('AC-05: a person of the other organization only is still 404, before the new check', async () => {
      const res = await reset({ userId: USER_ONLY_IN_B });

      expectNotFoundWithoutSupabase(res);
      expect(count).not.toHaveBeenCalled();
    });
  });

  describe('ALY-404 BR-18, AC-16: the passkeys of the member', () => {
    let restore: () => void;
    beforeEach(() => {
      restore = turnPasskeysOn();
      memberships.push({ id: 'tu-a', tenant_id: TENANT_A, user_id: MEMBER_A, status: TenantUserStatus.active });
      passkey.add({ user_id: MEMBER_A });
      passkey.add({ user_id: MEMBER_A, rp_id: 'beta.example.test' });
      passkey.add({ user_id: ADMIN_A });
    });
    afterEach(() => restore());
    const ofMember = () => passkey.rows.filter(({ user_id }) => user_id === MEMBER_A);
    const row = { action: 'PASSKEY_REMOVED', entity: 'user', entity_id: MEMBER_A, resource: 'passkeys', user_id: ADMIN_A, tenant_id: TENANT_A };

    it('go with the factors, of every host, each with an audit row of the administrator, and one mail goes to the member', async () => {
      const res = await reset({ userId: MEMBER_A });
      expect([res.status, res.body.data]).toEqual([200, { message: 'MFA reset successfully' }]);
      expect(ofMember()).toEqual([]);
      expect(passkey.rows).toHaveLength(1);
      expect(createMany.mock.calls).toEqual([[{ data: [row, row] }]]);
      expect(supabase.deleteMfaFactor).toHaveBeenCalledTimes(2);
      expect(tell.mock.calls).toEqual([[MEMBER_A, 'reset_by_admin_with_passkeys']]);
    });

    it('go before the factors: when the provider fails it is a 503 with a mail, and a repeat removes what is left', async () => {
      supabase.listMfaFactors.mockRejectedValueOnce(new Error('down'));
      expect((await reset({ userId: MEMBER_A })).status).toBe(503);
      expect(ofMember()).toEqual([]);
      expect(tell.mock.calls).toEqual([[MEMBER_A, 'reset_by_admin_with_passkeys']]);
      expect((await reset({ userId: MEMBER_A })).status).toBe(200);
      expect(supabase.deleteMfaFactor).toHaveBeenCalledTimes(2);
    });

    it('when they cannot be removed nothing else is done: 503 and no mail', async () => {
      passkey.isDown = true;
      expect((await reset({ userId: MEMBER_A })).status).toBe(503);
      expect(supabase.listMfaFactors).not.toHaveBeenCalled();
      expect(tell).not.toHaveBeenCalled();
    });

    it('a member without passkeys gets the mail once the factors are gone, and none when nothing was there', async () => {
      passkey.rows.length = 0;
      supabase.deleteMfaFactor.mockRejectedValueOnce(new Error('down'));
      expect((await reset({ userId: MEMBER_A })).status).toBe(503);
      expect(tell).not.toHaveBeenCalled();
      expect((await reset({ userId: MEMBER_A })).status).toBe(200);
      expect(tell.mock.calls).toEqual([[MEMBER_A, 'reset_by_admin']]);
      expect(createMany).not.toHaveBeenCalled();
      supabase.listMfaFactors.mockResolvedValue({ factors: [] });
      expect((await reset({ userId: MEMBER_A })).status).toBe(200);
      expect(tell).toHaveBeenCalledTimes(1);
    });

    it('stay when the person is pending, removed, elsewhere or foreign', async () => {
      const mine = memberships.at(-1)!;
      for (const status of [TenantUserStatus.invited, TenantUserStatus.inactive]) {
        mine.status = status;
        expect((await reset({ userId: MEMBER_A })).status).toBe(404);
      }
      mine.status = TenantUserStatus.active;
      memberships.push({ id: 'tu-b2', tenant_id: TENANT_B, user_id: MEMBER_A, status: TenantUserStatus.active });
      expect((await reset({ userId: MEMBER_A })).status).toBe(403);
      expect(ofMember()).toHaveLength(2);
      expect(tell).not.toHaveBeenCalled();
    });

    describe('on the own account', () => {
      beforeEach(() => void memberships.push({ id: 'tu-admin', tenant_id: TENANT_A, user_id: ADMIN_A, status: TenantUserStatus.active }));

      it('is refused before anything is deleted while an organization requires two steps, also with an authenticator app', async () => {
        requiring = [TENANT_A];
        const res = await reset({ userId: ADMIN_A });
        expect(res.status).toBe(403);
        expect(res.body.error.message).toEqual({ code: 'MFA_RESET_NOT_ALLOWED', message: 'Your organization requires two-step verification. Another administrator can reset yours.' });
        expect(passkey.rows).toHaveLength(3);
        expect(supabase.listMfaFactors).not.toHaveBeenCalled();
        expect(tell).not.toHaveBeenCalled();
        // another member is reset there as before
        expect((await reset({ userId: MEMBER_A })).status).toBe(200);
      });

      it('works where none requires them, and where passkeys are off', async () => {
        expect((await reset({ userId: ADMIN_A })).status).toBe(200);
        requiring = [TENANT_A];
        process.env.PASSKEY_RP_ID = '';
        expect((await reset({ userId: ADMIN_A })).status).toBe(200);
      });
    });
  });
});
