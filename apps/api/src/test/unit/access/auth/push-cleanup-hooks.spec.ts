import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PasswordService } from '../../../../access/auth/password.service.js';
import { SignupService } from '../../../../access/auth/signup.service.js';
import { AuthenticationService } from '../../../../access/auth/authentication.service.js';
import { MfaBridgeService } from '../../../../access/auth-bridge/mfa-bridge.service.js';
import { LivePushRepository } from '../../../../modules/live/infrastructure/live-push.repository.js';
import { LivePushSubscriptionCleaner, PUSH_CLEANUP_FAILED_METRIC, PUSH_CLEANUP_METRIC } from '../../../../modules/live/push/push-store.module.js';
import { PUSH_SUBSCRIPTION_CLEANER, dropPushSubscriptions } from '../../../../modules/live/push/push-subscription-cleaner.port.js';

/**
 * ALY-274.4 pass B (AC-14, BR-06, D-13): every account-security path that ends trust in a user's sessions or factors deletes that
 * user's push subscriptions, AFTER the security action succeeded, best effort, and never changes the action's result. The cleaner
 * is a mock here; the real implementation is covered at the end.
 */
const USER = 'user-hook-1';
const TARGET = 'user-target-9';
const LEGACY_ON = { get: (k: string) => (k === 'AUTH_LEGACY_SUPABASE_TOKENS_ENABLED' ? 'true' : k === 'AUTH_OWN_MAIL_ENABLED' ? 'false' : undefined) };

function cleanerMock(behaviour: 'ok' | 'rejects' | 'throws' = 'ok') {
  return {
    deleteAllForUser: jest.fn(async (_id: string) => {
      if (behaviour === 'rejects') throw new Error(`down for ${_id}`);
      if (behaviour === 'throws') throw new Error('sync');
    }),
  };
}

beforeEach(() => {
  (['logInfo', 'logWarn', 'logError', 'logDebug'] as const).forEach((m) => jest.spyOn(LoggerService, m).mockImplementation(() => undefined));
});
afterEach(() => jest.restoreAllMocks());

describe('PasswordService (AC-14)', () => {
  function build(cleaner: ReturnType<typeof cleanerMock>, over: { supabase?: Record<string, jest.Mock>; links?: Record<string, jest.Mock>; prisma?: unknown } = {}) {
    const supabase = {
      updateUserPassword: jest.fn(async () => true),
      revokeAllSessions: jest.fn(async () => undefined),
      verifyPassword: jest.fn(async () => true),
      ...over.supabase,
    };
    const links = { peek: jest.fn(async () => ({ userId: USER })), consume: jest.fn(async () => undefined), revokeOthers: jest.fn(async () => undefined), ...over.links };
    const prisma = over.prisma ?? { user: { findFirst: jest.fn(async () => null), updateMany: jest.fn(async () => ({ count: 0 })), findUnique: jest.fn(async () => ({ id: USER, email: 'a@example.test' })) } };
    const service = new PasswordService({} as never, supabase as never, prisma as never, links as never, {} as never, LEGACY_ON as never, { endAll: (id: string) => (supabase.revokeAllSessions as (id: string) => Promise<void>)(id) } as never, cleaner as never);
    return { service, supabase, links };
  }

  describe('resetPasswordWithLink', () => {
    const dto = { linkToken: 'LT', newPassword: 'NewPassw0rd!' } as never;
    it('deletes after revokeAllSessions succeeded, for the link\'s user', async () => {
      const order: string[] = [];
      const c = cleanerMock();
      c.deleteAllForUser.mockImplementation(async () => { order.push('clean'); });
      const h = build(c, { supabase: { revokeAllSessions: jest.fn(async () => { order.push('revoke'); }) } });
      await expect(h.service.resetPassword(dto)).resolves.toMatchObject({ message: expect.stringContaining('Password reset') });
      expect(order).toEqual(['revoke', 'clean']);
      expect(c.deleteAllForUser).toHaveBeenCalledWith(USER);
    });
    it('does not delete when the revoke fails (503 PASSWORD_UPDATE_FAILED, link kept)', async () => {
      const c = cleanerMock();
      const h = build(c, { supabase: { revokeAllSessions: jest.fn(async () => { throw new Error('boom'); }) } });
      await expect(h.service.resetPassword(dto)).rejects.toMatchObject({ status: 503 });
      expect(c.deleteAllForUser).not.toHaveBeenCalled();
      expect(h.links.consume).not.toHaveBeenCalled();
    });
    it.each(['rejects', 'throws'] as const)('a cleaner that %s is not a 503 and the link is still consumed', async (b) => {
      const h = build(cleanerMock(b));
      await expect(h.service.resetPassword(dto)).resolves.toMatchObject({ message: expect.stringContaining('Password reset') });
      expect(h.links.consume).toHaveBeenCalledWith('recovery', 'LT');
    });
  });

  describe('changePassword (ends every session, best effort cleanup)', () => {
    const dto = { currentPassword: 'OldPassw0rd!', newPassword: 'NewPassw0rd!' } as never;
    it('deletes the caller\'s subscriptions after the update and ends the sessions', async () => {
      const c = cleanerMock();
      const h = build(c);
      await expect(h.service.changePassword(USER, dto)).resolves.toEqual({ message: 'Password changed successfully.' });
      expect(c.deleteAllForUser).toHaveBeenCalledWith(USER);
      expect(h.supabase.revokeAllSessions).toHaveBeenCalledWith(USER);
    });
    it('does not delete when the current password is wrong or the update fails', async () => {
      const c = cleanerMock();
      const wrong = build(c, { supabase: { verifyPassword: jest.fn(async () => false) } });
      await expect(wrong.service.changePassword(USER, dto)).rejects.toBeDefined();
      const failing = build(c, { supabase: { updateUserPassword: jest.fn(async () => { throw new Error('boom'); }) } });
      await expect(failing.service.changePassword(USER, dto)).rejects.toBeDefined();
      expect(c.deleteAllForUser).not.toHaveBeenCalled();
    });
    it.each(['rejects', 'throws'] as const)('a cleaner that %s is not a 500', async (b) => {
      const h = build(cleanerMock(b));
      await expect(h.service.changePassword(USER, dto)).resolves.toEqual({ message: 'Password changed successfully.' });
    });
  });
});

describe('SignupService.redeemSignupLink (revokeAllSessions hook, D-13)', () => {
  function build(cleaner: ReturnType<typeof cleanerMock>, revoke: jest.Mock = jest.fn(async () => undefined)) {
    const supabase = { updateUserPassword: jest.fn(async () => true), confirmUserEmail: jest.fn(async () => true), revokeAllSessions: revoke };
    const links = { peek: jest.fn(async () => ({ userId: USER, payload: { password: 'SealedPass1' } })), consume: jest.fn(async () => undefined), revokeOthers: jest.fn(async () => undefined) };
    const prisma = { user: { update: jest.fn(async () => ({})) } };
    const service = new SignupService({} as never, {} as never, {} as never, {} as never, supabase as never, {} as never, prisma as never, links as never, {} as never, {} as never, cleaner as never);
    return { service, links };
  }
  it('deletes after the revoke; a failing revoke deletes nothing; a failing cleaner changes nothing', async () => {
    const c = cleanerMock();
    await expect(build(c).service.redeemSignupLink('LT')).resolves.toMatchObject({ message: expect.any(String) });
    expect(c.deleteAllForUser).toHaveBeenCalledWith(USER);
    const c2 = cleanerMock();
    await expect(build(c2, jest.fn(async () => { throw new Error('boom'); })).service.redeemSignupLink('LT')).rejects.toMatchObject({ status: 503 });
    expect(c2.deleteAllForUser).not.toHaveBeenCalled();
    const h = build(cleanerMock('rejects'));
    await expect(h.service.redeemSignupLink('LT')).resolves.toMatchObject({ message: expect.any(String) });
    expect(h.links.consume).toHaveBeenCalledWith('signup', 'LT');
  });
});

describe('AuthenticationService MFA factor removal (D-13)', () => {
  function build(cleaner: ReturnType<typeof cleanerMock>, over: { deleteMfaFactor?: jest.Mock; tenantUser?: unknown } = {}) {
    const supabase = {
      verifyPassword: jest.fn(async () => true),
      listMfaFactors: jest.fn(async () => ({ factors: [{ id: 'f1' }, { id: 'f2' }] })),
      deleteMfaFactor: over.deleteMfaFactor ?? jest.fn(async () => undefined),
    };
    const prisma = {
      user: { findUnique: jest.fn(async () => ({ id: USER, email: 'a@example.test', tenant_users: [{ tenant: { mfa_required: false } }] })) },
      tenantUser: { findFirst: jest.fn(async () => (over.tenantUser === undefined ? { id: 'tu-1' } : over.tenantUser)), count: jest.fn(async () => 0) },
      passkey: { deleteMany: jest.fn(async () => ({ count: 0 })) },
      $queryRaw: jest.fn(async () => []),
      $transaction: async (work: (tx: unknown) => Promise<unknown>): Promise<unknown> => work(prisma),
    };
    const service = new AuthenticationService({} as never, {} as never, supabase as never, prisma as never, {} as never, {} as never, {} as never, {} as never, cleaner as never);
    return { service, supabase };
  }

  describe('disableMfa', () => {
    it('deletes the caller\'s subscriptions after the factors are removed', async () => {
      const c = cleanerMock();
      const h = build(c);
      await expect(h.service.disableMfa(USER, 'pw')).resolves.toEqual({ message: 'MFA disabled successfully' });
      expect(h.supabase.deleteMfaFactor).toHaveBeenCalledTimes(2);
      expect(c.deleteAllForUser).toHaveBeenCalledTimes(1);
      expect(c.deleteAllForUser).toHaveBeenCalledWith(USER);
    });
    it('does not delete when a factor removal fails', async () => {
      const c = cleanerMock();
      const h = build(c, { deleteMfaFactor: jest.fn(async () => { throw new Error('boom'); }) });
      await expect(h.service.disableMfa(USER, 'pw')).rejects.toBeDefined();
      expect(c.deleteAllForUser).not.toHaveBeenCalled();
    });
    it.each(['rejects', 'throws'] as const)('a cleaner that %s keeps the success', async (b) => {
      await expect(build(cleanerMock(b)).service.disableMfa(USER, 'pw')).resolves.toEqual({ message: 'MFA disabled successfully' });
    });
  });

  describe('adminResetMfa', () => {
    it('deletes the TARGET user\'s subscriptions, not the admin\'s', async () => {
      const c = cleanerMock();
      const h = build(c);
      await expect(h.service.adminResetMfa(TARGET, 'tenant-1', 'admin-1')).resolves.toEqual({ message: 'MFA reset successfully' });
      expect(c.deleteAllForUser).toHaveBeenCalledTimes(1);
      expect(c.deleteAllForUser).toHaveBeenCalledWith(TARGET);
    });
    it('does not delete for a foreign user (404) or when a removal fails', async () => {
      const c = cleanerMock();
      await expect(build(c, { tenantUser: null }).service.adminResetMfa(TARGET, 'tenant-1', 'admin-1')).rejects.toMatchObject({ status: 404 });
      await expect(build(c, { deleteMfaFactor: jest.fn(async () => { throw new Error('boom'); }) }).service.adminResetMfa(TARGET, 'tenant-1', 'admin-1')).rejects.toMatchObject({ status: 503 });
      expect(c.deleteAllForUser).not.toHaveBeenCalled();
    });
    it.each(['rejects', 'throws'] as const)('a cleaner that %s keeps the success', async (b) => {
      await expect(build(cleanerMock(b)).service.adminResetMfa(TARGET, 'tenant-1', 'admin-1')).resolves.toEqual({ message: 'MFA reset successfully' });
    });
  });
});

describe('MfaBridgeService.unenroll (D-13)', () => {
  function build(cleaner: ReturnType<typeof cleanerMock>, deleteMfaFactor: jest.Mock = jest.fn(async () => undefined)) {
    const tickets = { load: jest.fn(async () => ({ userId: USER, aal: 'aal2' })) };
    const supabase = { listMfaFactors: jest.fn(async () => ({ factors: [{ id: 'f1', status: 'verified' }] })), deleteMfaFactor };
    return { service: new MfaBridgeService(tickets as never, supabase as never, {} as never, cleaner as never), supabase };
  }
  it('deletes the ticket user\'s subscriptions after the factor is deleted', async () => {
    const c = cleanerMock();
    await expect(build(c).service.unenroll('t', 'f1')).resolves.toEqual({ success: true });
    expect(c.deleteAllForUser).toHaveBeenCalledWith(USER);
  });
  it('does not delete for an unknown factor or when the deletion fails (503)', async () => {
    const c = cleanerMock();
    await expect(build(c).service.unenroll('t', 'nope')).rejects.toBeDefined();
    await expect(build(c, jest.fn(async () => { throw new Error('boom'); })).service.unenroll('t', 'f1')).rejects.toBeDefined();
    expect(c.deleteAllForUser).not.toHaveBeenCalled();
  });
  it.each(['rejects', 'throws'] as const)('a cleaner that %s keeps { success: true }', async (b) => {
    await expect(build(cleanerMock(b)).service.unenroll('t', 'f1')).resolves.toEqual({ success: true });
  });
});

describe('the cleaner port and its implementation', () => {
  it('dropPushSubscriptions: absent cleaner is a no-op, a failing one is swallowed and logged without the id', async () => {
    await expect(dropPushSubscriptions(undefined, USER)).resolves.toBeUndefined();
    await expect(dropPushSubscriptions(cleanerMock('rejects'), USER)).resolves.toBeUndefined();
    await expect(dropPushSubscriptions(cleanerMock('throws'), USER)).resolves.toBeUndefined();
    expect(JSON.stringify((LoggerService.logWarn as unknown as jest.SpyInstance).mock.calls)).not.toContain(USER);
  });

  it('the implementation deletes through the repository and counts without ids', async () => {
    const repo = { deleteAllForUser: jest.fn(async () => 3) };
    await new LivePushSubscriptionCleaner(repo as unknown as LivePushRepository).deleteAllForUser(USER);
    expect(repo.deleteAllForUser).toHaveBeenCalledWith(USER);
    const calls = (LoggerService.logInfo as unknown as jest.SpyInstance).mock.calls.filter((c) => c[0] === PUSH_CLEANUP_METRIC);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls)).not.toContain(USER);
  });

  it('the implementation swallows repository errors and logs live_push_cleanup_failed with the class only', async () => {
    const repo = { deleteAllForUser: jest.fn(async () => { throw new TypeError(`db down ${USER} https://push.example.test/ep`); }) };
    await expect(new LivePushSubscriptionCleaner(repo as unknown as LivePushRepository).deleteAllForUser(USER)).resolves.toBeUndefined();
    const warns = (LoggerService.logWarn as unknown as jest.SpyInstance).mock.calls.filter((c) => c[0] === PUSH_CLEANUP_FAILED_METRIC);
    expect(PUSH_CLEANUP_FAILED_METRIC).toBe('live_push_cleanup_failed');
    expect(warns).toHaveLength(1);
    const line = JSON.stringify(warns);
    expect(line).toContain('TypeError');
    expect(line).not.toContain(USER);
    expect(line).not.toContain('push.example.test');
  });

  it('the token is a symbol shared by the access layer and the store module', () => {
    expect(typeof PUSH_SUBSCRIPTION_CLEANER).toBe('symbol');
  });
});
