import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { HttpException, HttpStatus } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PasswordService } from '../../../../access/auth/password.service.js';
import { SessionEndService } from '../../../../access/auth/session-end.service.js';
import { InviteService } from '../../../../access/auth/invite.service.js';
import { SignupService } from '../../../../access/auth/signup.service.js';
import { AuthService } from '../../../../access/auth/auth.service.js';
import { AuthController } from '../../../../access/auth/auth.controller.js';
import { assertLegacyPath } from '../../../../access/auth/legacy-token-path.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { ResetPasswordDto } from '../../../../access/auth/dto/reset-password.dto.js';
import { AcceptInviteDto } from '../../../../access/auth/dto/accept-invite.dto.js';
import { VerifyEmailDto } from '../../../../access/auth/dto/verify-email.dto.js';
import { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { LinkService } from '../../../../access/auth-bridge/link.service.js';
import { MailService } from '../../../../common/mail/mail.service.js';
import { JwtService } from '../../../../access/jwt/jwt.service.js';
import { UsersService } from '../../../../modules/users/users.service.js';
import { TenantsService } from '../../../../modules/tenants/tenants.service.js';
import { TeamsService } from '../../../../modules/teams/teams.service.js';
import { AccessGroupsService } from '../../../../access/permissions/access-groups/access-groups.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { createMockI18nService } from '../../../mocks.js';
import { OWN, matchesAccount, type Membership } from '../identity/pending-signup.fake.js';
import { TermsService } from '../../../../modules/terms/terms.service.js';
import { PRIVACY_VERSION, TERMS_VERSION } from '../../../../config/terms-versions.js';

const ACCEPT = { acceptedTerms: true, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION } as const;

jest.mock('../../../../config/environments.js', () => ({ getFrontendUrl: jest.fn().mockReturnValue('https://app.test.com') }));
const logInfo = jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => {});
const logError = jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});

const bridgeErr = (status: number, code: string) => new HttpException({ statusCode: status, code, message: code }, status);
const bodyOf = (e: unknown) => (e as HttpException).getResponse() as { code?: string; message?: string };
const caught = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as HttpException;
  }
  throw new Error('expected rejection');
};

let flagValue: string | undefined;
const config = { get: (k: string) => (k === 'AUTH_LEGACY_SUPABASE_TOKENS_ENABLED' ? flagValue : undefined) };

beforeEach(() => {
  flagValue = undefined;
  logInfo.mockClear();
  logError.mockClear();
});

describe('the three link routes take only our own link (ALY-94 AC-01, D-05)', () => {
  const pipe = createValidationPipe();
  const cases: Array<[string, new () => object, Record<string, string>]> = [
    ['reset-password', ResetPasswordDto, { newPassword: 'GoodPass1' }],
    ['accept-invite', AcceptInviteDto, { password: 'GoodPass1' }],
    ['verify-email', VerifyEmailDto, {}],
  ];
  it.each(cases)('%s answers 400 to the old token, alone or beside a link', async (_name, metatype, extra) => {
    const run = (body: object) => pipe.transform({ ...extra, ...body }, { type: 'body', metatype });
    await expect(run({ linkToken: 'L' })).resolves.toMatchObject({ linkToken: 'L' });
    for (const body of [{ token: 'T' }, { linkToken: 'L', token: 'T' }, {}, { linkToken: '' }, { linkToken: ['L'] }]) {
      await expect(run(body)).rejects.toMatchObject({ status: 400 });
    }
  });
  it('a weak password is still rejected with a linkToken', async () => {
    expect((await validate(plainToInstance(ResetPasswordDto, { linkToken: 'L', newPassword: 'short' }))).length).toBeGreaterThan(0);
    expect((await validate(plainToInstance(AcceptInviteDto, { linkToken: 'L', password: 'nodigitsss' }))).length).toBeGreaterThan(0);
  });
});

describe('assertLegacyPath (AC-19, AC-23)', () => {
  it('flag on: logs legacy_token_path_hit with the path only', () => {
    flagValue = 'true';
    assertLegacyPath('login', config);
    expect(logInfo).toHaveBeenCalledWith('legacy_token_path_hit', { data: { event: 'legacy_token_path_hit', path: 'login' } });
  });
  it.each(['false', undefined])('flag %s: 410 LEGACY_AUTH_DISABLED with the fixed message, no hit log', (value) => {
    flagValue = value;
    let thrown: HttpException | undefined;
    try {
      assertLegacyPath('social-login', config);
    } catch (e) {
      thrown = e as HttpException;
    }
    expect(thrown?.getStatus()).toBe(410);
    expect(bodyOf(thrown)).toMatchObject({ code: 'LEGACY_AUTH_DISABLED', message: 'This link is no longer valid. Request a new one.' });
    expect(logInfo).not.toHaveBeenCalled();
  });
});

describe('throttles (AC-22, D-08)', () => {
  const limit = (name: keyof AuthController) => Reflect.getMetadata('THROTTLER:LIMITdefault', AuthController.prototype[name] as object);
  it('reset-password 5, verify-email 10, accept-invite with its preview and join 10 per minute', () => {
    expect(limit('resetPassword')).toBe(5);
    expect(limit('verifyEmail')).toBe(10);
    expect([limit('acceptInvite'), limit('previewInvite'), limit('joinInvite')]).toEqual([10, 10, 10]);
    expect(Reflect.getMetadata('THROTTLER:TTLdefault', AuthController.prototype.resetPassword)).toBe(60000);
  });
});

describe('PasswordService.resetPassword with a linkToken', () => {
  let service: PasswordService;
  let supabase: Record<string, jest.Mock>;
  let links: Record<string, jest.Mock>;
  let prisma: { user: { findFirst: jest.Mock; updateMany: jest.Mock } };
  let order: string[];
  /** The account behind the link: local status, its memberships and GoTrue confirmation. */
  let account: { status: string; memberships: Membership[]; confirmed: boolean };
  const redeem = () => service.resetPassword({ linkToken: 'LT', newPassword: 'GoodPass1' });

  beforeEach(async () => {
    order = [];
    const track = (n: string, v?: unknown) => jest.fn().mockImplementation(async () => { order.push(n); return v; });
    account = { status: 'inactive', memberships: [[OWN, 'active']], confirmed: false };
    prisma = {
      user: {
        findFirst: jest.fn().mockImplementation(async ({ where }) => {
          order.push('read');
          return matchesAccount(account, 'u1', where) ? { id: 'u1' } : null;
        }),
        updateMany: jest.fn().mockImplementation(async ({ where, data }) => {
          order.push('activate');
          if (!matchesAccount(account, 'u1', where)) return { count: 0 };
          account.status = data.status;
          return { count: 1 };
        }),
      },
    };
    supabase = {
      isEmailConfirmed: jest.fn().mockImplementation(async () => { order.push('email'); return account.confirmed; }),
      updateUserPassword: track('update', true),
      // revoking confirms the GoTrue email as a side effect (D-01)
      revokeAllSessions: jest.fn().mockImplementation(async () => { order.push('revoke'); account.confirmed = true; }),
    };
    links = {
      peek: track('peek', { userId: 'u1' }),
      consume: track('consume', { userId: 'u1' }),
      revokeOthers: track('revokeOthers'),
    };
    const module = await Test.createTestingModule({
      providers: [
        PasswordService,
        // ends the provider sessions among the rest (session-end.service.spec.ts)
        { provide: SessionEndService, useValue: { endAll: (userId: string) => supabase.revokeAllSessions(userId) } },
        { provide: SupabaseService, useValue: supabase },
        { provide: PrismaService, useValue: prisma },
        { provide: LinkService, useValue: links },
        { provide: MailService, useValue: {} },
        { provide: ConfigService, useValue: config },
        { provide: I18nService, useValue: createMockI18nService() },
      ],
    }).compile();
    service = module.get(PasswordService);
  });

  it('AC-05/27: updates, revokes sessions, consumes, deletes other links; no API session', async () => {
    const result = await service.resetPassword({ linkToken: 'LT', newPassword: 'GoodPass1' });
    expect(order).toEqual(['peek', 'read', 'email', 'update', 'activate', 'revoke', 'consume', 'revokeOthers']);
    expect(links.peek).toHaveBeenCalledWith('recovery', 'LT');
    expect(links.consume).toHaveBeenCalledWith('recovery', 'LT');
    expect(supabase.updateUserPassword).toHaveBeenCalledWith('u1', 'GoodPass1');
    expect(links.revokeOthers).toHaveBeenCalledWith('u1');
    expect(Object.keys(result)).toEqual(['message']);
  });

  it('ALY-301 AC-03/BR-02: a signup that never verified its email becomes active, guarded in the write (D-03)', async () => {
    await redeem();
    expect(account.status).toBe('active');
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'u1',
        status: 'inactive',
        tenant_users: {
          some: { status: 'active', tenant: { user_id: 'u1' } },
          // an invite of somebody else, open or cancelled, blocks nothing (ALY-332 AC-21)
          every: { OR: [{ status: 'active', tenant: { user_id: 'u1' } }, { status: { in: ['invited', 'inactive'] }, tenant: { user_id: { not: 'u1' } } }] },
        },
      },
      data: expect.objectContaining({ status: 'active' }),
    });
    // the read and the write share one rule (D-05)
    expect(prisma.user.findFirst.mock.calls[0][0].where).toEqual(prisma.user.updateMany.mock.calls[0][0].where);
    expect(Object.keys(prisma.user.updateMany.mock.calls[0][0].data).sort()).toEqual(['status', 'updated_at']);
  });

  it.each<[string, Membership]>([
    ['open', ['boss', 'invited']],
    ['cancelled', ['boss', 'inactive']],
  ])('ALY-332 AC-21: an %s invite of somebody else does not stop the signup from finishing', async (_label, invite) => {
    account.memberships = [[OWN, 'active'], invite];
    await redeem();
    expect(account.status).toBe('active');
  });

  it('ALY-301 D-01: the email is read before the password update and before the sessions are revoked', async () => {
    await redeem();
    expect(order.indexOf('email')).toBeGreaterThan(-1);
    expect(order.indexOf('email')).toBeLessThan(order.indexOf('update'));
    expect(order.indexOf('email')).toBeLessThan(order.indexOf('revoke'));
    expect(order.indexOf('activate')).toBeLessThan(order.indexOf('revoke'));
  });

  it.each<[string, Membership[], boolean]>([
    ['AC-01/BR-01: confirmed and deactivated', [[OWN, 'active']], true],
    ['AC-02: deactivated before accepting the invite', [['boss', 'invited']], false],
    ['AC-02: own and somebody else\'s organization', [[OWN, 'active'], ['boss', 'active']], false],
    ['AC-02: a founder invited again to their own organization', [[OWN, 'invited']], false],
    ['AC-08: no membership at all', [], false],
  ])('ALY-301 %s stays inactive; the rest answers as today (BR-03)', async (_label, memberships, confirmed) => {
    Object.assign(account, { memberships, confirmed });
    await expect(redeem()).resolves.toEqual({ message: 'Password reset successfully. You can now login with your new password.' });
    expect(account.status).toBe('inactive');
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(supabase.updateUserPassword).toHaveBeenCalledWith('u1', 'GoodPass1');
    expect(supabase.revokeAllSessions).toHaveBeenCalledWith('u1');
    expect(links.consume).toHaveBeenCalledWith('recovery', 'LT');
    expect(links.revokeOthers).toHaveBeenCalledWith('u1');
  });

  it.each(['active', 'invited', 'suspended', 'deleted'])('ALY-301 AC-05: a %s account keeps its status, with no email lookup', async (status) => {
    account.status = status;
    await expect(redeem()).resolves.toHaveProperty('message');
    expect(account.status).toBe(status);
    expect(supabase.isEmailConfirmed).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(links.consume).toHaveBeenCalled();
  });

  it.each([
    ['account read', () => prisma.user.findFirst.mockRejectedValue(new Error('db down'))],
    ['email lookup', () => supabase.isEmailConfirmed.mockRejectedValue(new Error('auth.user_lookup_failed'))],
  ])('ALY-301 AC-04: a failing %s is retryable, changes nothing and keeps the link', async (_label, fail) => {
    fail();
    const e = await caught(redeem());
    expect(e.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(bodyOf(e).code).toBe('PASSWORD_UPDATE_FAILED');
    expect(supabase.updateUserPassword).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(supabase.revokeAllSessions).not.toHaveBeenCalled();
    expect(links.consume).not.toHaveBeenCalled();
    expect(links.revokeOthers).not.toHaveBeenCalled();
    expect(account.status).toBe('inactive');
  });

  it('ALY-301 D-01: after a failed revocation the retry finds the account active and finishes', async () => {
    supabase.revokeAllSessions.mockRejectedValueOnce(new Error('auth.session_revoke_failed'));
    await caught(redeem());
    expect(links.consume).not.toHaveBeenCalled();
    await expect(redeem()).resolves.toHaveProperty('message');
    expect(account.status).toBe('active');
    expect(links.consume).toHaveBeenCalledTimes(1);
  });

  it('ALY-301 D-01: after a failed activation the retry still finds a pending signup', async () => {
    prisma.user.updateMany.mockRejectedValueOnce(new Error('db down'));
    await caught(redeem());
    await expect(redeem()).resolves.toHaveProperty('message');
    expect(account.status).toBe('active');
  });

  it('a failing activation keeps the link and answers the retryable error', async () => {
    prisma.user.updateMany.mockRejectedValue(new Error('db down'));
    const e = await caught(service.resetPassword({ linkToken: 'LT', newPassword: 'GoodPass1' }));
    expect(bodyOf(e).code).toBe('PASSWORD_UPDATE_FAILED');
    expect(links.consume).not.toHaveBeenCalled();
    expect(supabase.revokeAllSessions).not.toHaveBeenCalled();
  });

  it.each([
    ['LINK_INVALID_TYPE', 400],
    ['LINK_EXPIRED', 410],
    ['LINK_USED', 409],
  ])('AC-06: %s from peek stops before any change', async (code, status) => {
    links.peek.mockRejectedValue(bridgeErr(status, code));
    const e = await caught(service.resetPassword({ linkToken: 'LT', newPassword: 'GoodPass1' }));
    expect(e.getStatus()).toBe(status);
    expect(bodyOf(e).code).toBe(code);
    expect(supabase.updateUserPassword).not.toHaveBeenCalled();
    expect(links.consume).not.toHaveBeenCalled();
  });

  it('AC-07: a failing GoTrue update returns a retryable error and keeps the link', async () => {
    supabase.updateUserPassword.mockRejectedValue(new Error('provider text with secret'));
    const e = await caught(service.resetPassword({ linkToken: 'LT', newPassword: 'GoodPass1' }));
    expect(e.getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(bodyOf(e).code).toBe('PASSWORD_UPDATE_FAILED');
    expect(JSON.stringify(bodyOf(e))).not.toMatch(/secret|provider/);
    expect(links.consume).not.toHaveBeenCalled();
    expect(links.revokeOthers).not.toHaveBeenCalled();
  });

  it('AC-27: a failing session revocation also keeps the link', async () => {
    supabase.revokeAllSessions.mockRejectedValue(new Error('auth.session_revoke_failed'));
    const e = await caught(service.resetPassword({ linkToken: 'LT', newPassword: 'GoodPass1' }));
    expect(bodyOf(e).code).toBe('PASSWORD_UPDATE_FAILED');
    expect(links.consume).not.toHaveBeenCalled();
  });
});

describe('SignupService.redeemSignupLink', () => {
  let service: SignupService;
  let supabase: Record<string, jest.Mock>;
  let links: Record<string, jest.Mock>;
  let prisma: { user: { update: jest.Mock } };
  let order: string[];

  beforeEach(async () => {
    order = [];
    const track = (n: string, v?: unknown) => jest.fn().mockImplementation(async () => { order.push(n); return v; });
    supabase = { updateUserPassword: track('password', true), confirmUserEmail: track('confirm', true), revokeAllSessions: track('revoke') };
    links = { peek: track('peek', { userId: 'u1', payload: { password: 'SealedPass1' } }), consume: track('consume'), revokeOthers: track('revokeOthers') };
    prisma = { user: { update: track('local') as unknown as jest.Mock } };
    const module = await Test.createTestingModule({
      providers: [
        SignupService,
        { provide: I18nService, useValue: createMockI18nService() },
        { provide: TenantsService, useValue: {} },
        { provide: UsersService, useValue: {} },
        { provide: TeamsService, useValue: {} },
        { provide: SupabaseService, useValue: supabase },
        { provide: AccessGroupsService, useValue: {} },
        { provide: PrismaService, useValue: prisma },
        { provide: LinkService, useValue: links },
        { provide: MailService, useValue: {} },
        { provide: ConfigService, useValue: config },
      ],
    }).compile();
    service = module.get(SignupService);
  });

  it('AC-24/BR-13: applies the sealed password, confirms, revokes sessions, then consumes', async () => {
    const result = await service.redeemSignupLink('LT');
    expect(order).toEqual(['peek', 'password', 'confirm', 'local', 'revoke', 'consume', 'revokeOthers']);
    expect(links.peek).toHaveBeenCalledWith('signup', 'LT');
    expect(supabase.updateUserPassword).toHaveBeenCalledWith('u1', 'SealedPass1');
    expect(links.revokeOthers).toHaveBeenCalledWith('u1');
    expect(Object.keys(result)).toEqual(['message']);
  });

  it('while passwords ended, a stored password is not applied; the rest is the same (ALY-373 BR-07)', async () => {
    process.env.AUTH_PASSWORDS_ENDED = 'true';
    try {
      await service.redeemSignupLink('LT');
    } finally {
      delete process.env.AUTH_PASSWORDS_ENDED;
    }
    expect(order).toEqual(['peek', 'confirm', 'local', 'revoke', 'consume', 'revokeOthers']);
  });

  it('a resend-issued link (no payload password) confirms but never sets a password', async () => {
    links.peek.mockResolvedValue({ userId: 'u1' });
    await service.redeemSignupLink('LT');
    expect(supabase.updateUserPassword).not.toHaveBeenCalled();
    expect(supabase.confirmUserEmail).toHaveBeenCalledWith('u1');
    expect(supabase.revokeAllSessions).toHaveBeenCalledWith('u1');
  });

  it('a type mismatch stops before any change', async () => {
    links.peek.mockRejectedValue(bridgeErr(400, 'LINK_INVALID_TYPE'));
    const e = await caught(service.redeemSignupLink('LT'));
    expect(bodyOf(e).code).toBe('LINK_INVALID_TYPE');
    expect(supabase.confirmUserEmail).not.toHaveBeenCalled();
    expect(links.consume).not.toHaveBeenCalled();
  });

  it('a failing confirmation is retryable and keeps the link', async () => {
    supabase.confirmUserEmail.mockRejectedValue(new Error('provider'));
    const e = await caught(service.redeemSignupLink('LT'));
    expect(e.getStatus()).toBe(503);
    expect(bodyOf(e).code).toBe('EMAIL_CONFIRM_FAILED');
    expect(links.consume).not.toHaveBeenCalled();
  });

  it('a failing session revocation keeps the link', async () => {
    supabase.revokeAllSessions.mockRejectedValue(new Error('auth.session_revoke_failed'));
    const e = await caught(service.redeemSignupLink('LT'));
    expect(bodyOf(e).code).toBe('EMAIL_CONFIRM_FAILED');
    expect(links.consume).not.toHaveBeenCalled();
  });
});

describe('InviteService.acceptInvite with a linkToken', () => {
  let service: InviteService;
  let supabase: Record<string, jest.Mock>;
  let links: Record<string, jest.Mock>;
  let prisma: any;
  let order: string[];
  const user = () => ({
    id: 'u1',
    name: 'J',
    email: 'j@x.com',
    status: 'invited',
    tenant_users: [
      { id: 'tu1', name: 'J', tenant_id: 't1', status: 'invited', tenant: { id: 't1', user_id: 'boss', status: 'active', name: 'Acme', type: 'enterprise', plan: null } },
      { id: 'tu2', name: 'J', tenant_id: 't2', status: 'invited', tenant: { id: 't2', user_id: 'boss', status: 'active', name: 'Other', type: 'enterprise', plan: null } },
    ],
    team_members: [],
  });

  beforeEach(async () => {
    order = [];
    const track = (n: string, v?: unknown) => jest.fn().mockImplementation(async () => { order.push(n); return v; });
    supabase = { updateUserPassword: track('password', true), confirmUserEmail: track('confirm', true) };
    links = { peek: track('peek', { userId: 'u1', payload: { tenantId: 't2' } }), consume: track('consume'), revokeOthers: track('revokeOthers') };
    prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(user()),
        findFirst: jest.fn(async () => prisma.user.findUnique()),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      tenantUser: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      $queryRaw: jest.fn().mockResolvedValue([{ status: 'active' }]),
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation(async (fn: any) => fn(prisma));
    const module = await Test.createTestingModule({
      providers: [
        InviteService,
        { provide: I18nService, useValue: { translate: jest.fn().mockImplementation((k: string) => k) } },
        { provide: SupabaseService, useValue: supabase },
        { provide: PrismaService, useValue: prisma },
        { provide: LinkService, useValue: links },
        { provide: TermsService, useValue: new TermsService({ insertMany: jest.fn().mockResolvedValue(undefined) } as never) },
      ],
    }).compile();
    service = module.get(InviteService);
  });

  it('AC-05/BR-02: identity and tenant come from the record; no API session; consume after the update', async () => {
    const result = await service.acceptInvite({ linkToken: 'LT', password: 'GoodPass1', ...ACCEPT });
    expect(links.peek).toHaveBeenCalledWith('invite', 'LT');
    expect(prisma.user.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'u1' } }));
    expect(prisma.tenantUser.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'tu2', status: 'invited' } }));
    expect(supabase.updateUserPassword).toHaveBeenCalledWith('u1', 'GoodPass1');
    expect(order.indexOf('consume')).toBeGreaterThan(order.indexOf('confirm'));
    expect(links.consume).toHaveBeenCalledWith('invite', 'LT');
    expect(JSON.stringify(result)).not.toMatch(/accessToken|refreshToken/);
  });

  // ALY-305 AC-07: the link names its organization (t2); deactivated there, it opens nothing
  it('ALY-305 AC-07: the link of a person deactivated in its organization is refused and changes nothing', async () => {
    const stored = user();
    stored.tenant_users[1].status = 'suspended';
    const before = structuredClone(stored);
    prisma.user.findUnique.mockResolvedValue(stored);

    const e = await caught(service.acceptInvite({ linkToken: 'LT', password: 'GoodPass1', ...ACCEPT }));

    expect(e.message).toBe('auth.invite.membership_not_active');
    expect(supabase.updateUserPassword).not.toHaveBeenCalled();
    expect(links.consume).not.toHaveBeenCalled();
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.tenantUser.updateMany).not.toHaveBeenCalled();
    expect(stored).toEqual(before);
  });

  it('ALY-94 D-06: a link record without an organization is refused and changes nothing', async () => {
    links.peek.mockResolvedValue({ userId: 'u1' });
    prisma.user.findUnique.mockResolvedValue({ ...user(), tenant_users: [user().tenant_users[0]] });

    const e = await caught(service.acceptInvite({ linkToken: 'LT', password: 'GoodPass1', ...ACCEPT }));

    expect(e.message).toBe('auth.invite.membership_not_active');
    expect(supabase.updateUserPassword).not.toHaveBeenCalled();
    expect(links.consume).not.toHaveBeenCalled();
    expect(prisma.tenantUser.updateMany).not.toHaveBeenCalled();
  });

  it('AC-06: a type mismatch changes and deletes nothing', async () => {
    links.peek.mockRejectedValue(bridgeErr(400, 'LINK_INVALID_TYPE'));
    const e = await caught(service.acceptInvite({ linkToken: 'LT', password: 'GoodPass1', ...ACCEPT }));
    expect(bodyOf(e).code).toBe('LINK_INVALID_TYPE');
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(supabase.updateUserPassword).not.toHaveBeenCalled();
    expect(links.consume).not.toHaveBeenCalled();
  });

  it('AC-07: a failing GoTrue update releases the claim and keeps the link', async () => {
    supabase.updateUserPassword.mockRejectedValue(new Error('provider'));
    const e = await caught(service.acceptInvite({ linkToken: 'LT', password: 'GoodPass1', ...ACCEPT }));
    expect(e.getStatus()).toBe(500);
    expect(links.consume).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'invited' }) }));
  });
});

describe('AuthService.verifyEmail dispatch', () => {
  let signup: { redeemSignupLink: jest.Mock };
  let auth: AuthService;
  beforeEach(() => {
    signup = { redeemSignupLink: jest.fn().mockResolvedValue({ message: 'ok' }) };
    auth = Object.create(AuthService.prototype);
    Object.assign(auth, { signupService: signup });
  });
  it('linkToken goes to the signup redemption', async () => {
    await expect(auth.verifyEmail({ linkToken: 'LT' })).resolves.toEqual({ message: 'ok' });
    expect(signup.redeemSignupLink).toHaveBeenCalledWith('LT');
  });
});
