import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthController } from '../../../../access/auth/auth.controller.js';
import { AuthenticationService } from '../../../../access/auth/authentication.service.js';
import { SupabaseSignInError } from '../../../../access/supabase/supabase.service.js';
import {
  ACCOUNT_FAILURE_LIMIT,
  ACCOUNT_FAILURE_WINDOW_MS,
  AccountFailureLimiter,
} from '../../../../common/security/account-failure-limiter.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

jest.spyOn(LoggerService, 'logInfo').mockImplementation();
jest.spyOn(LoggerService, 'logDebug').mockImplementation();
jest.spyOn(LoggerService, 'logError').mockImplementation();
jest.spyOn(LoggerService, 'logOperationStart').mockImplementation();
jest.spyOn(LoggerService, 'logOperationEnd').mockImplementation();
jest.spyOn(LoggerService, 'logExternalCall').mockImplementation();
const warn = jest.spyOn(LoggerService, 'logWarn').mockImplementation();

const invalid = () => new SupabaseSignInError('Supabase signIn error: Invalid login credentials', 400, 'invalid_credentials');
const outage = () => new SupabaseSignInError('Supabase signIn error: upstream', 503, undefined);

describe('POST /auth/login account-level limit (ALY-99 AC-06)', () => {
  let controller: AuthController;
  let supabase: { signInWithPassword: jest.Mock; listMfaFactors: jest.Mock };
  let limiter: AccountFailureLimiter;
  let ipCounter: number;

  const attempt = (email: string, password = 'pw') =>
    controller.login({ email, password } as any, { ip: `10.0.0.${++ipCounter}`, correlationId: 'c' });

  const caught = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e;
    }
    return undefined;
  };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    warn.mockClear();
    ipCounter = 0;
    supabase = { signInWithPassword: jest.fn().mockRejectedValue(invalid()), listMfaFactors: jest.fn() };
    limiter = new AccountFailureLimiter({ get: () => 'f'.repeat(64) } as unknown as ConfigService);
    const i18n = { translate: jest.fn().mockResolvedValue('invalid') };
    const authentication = new AuthenticationService(
      i18n as any,
      {} as any,
      supabase as any,
      {} as any,
      {} as any,
      limiter,
      {} as any,
      { get: () => undefined } as any,
    );
    controller = new AuthController({ login: (d: any, r: any) => authentication.login(d, r) } as any);
  });
  afterEach(() => jest.useRealTimers());

  async function exhaust(email: string) {
    for (let i = 0; i <= ACCOUNT_FAILURE_LIMIT; i++) {
      expect(((await caught(attempt(email))) as HttpException).getStatus()).toBe(401);
    }
  }

  it('lets the 11th attempt through and answers 429 on the 12th, without calling Supabase', async () => {
    for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) await caught(attempt('victim@example.com'));
    supabase.signInWithPassword.mockClear();
    expect(((await caught(attempt('victim@example.com'))) as HttpException).getStatus()).toBe(401);
    expect(supabase.signInWithPassword).toHaveBeenCalledTimes(1);
    supabase.signInWithPassword.mockClear();
    const err = (await caught(attempt('victim@example.com'))) as HttpException;
    expect(err.getStatus()).toBe(429);
    expect(supabase.signInWithPassword).not.toHaveBeenCalled();
  });

  it('answers the same 429 body for a known and an unknown email', async () => {
    await exhaust('known@example.com');
    await exhaust('unknown@example.com');
    const a = (await caught(attempt('known@example.com'))) as HttpException;
    const b = (await caught(attempt('unknown@example.com'))) as HttpException;
    expect(a.getStatus()).toBe(429);
    expect(b.getStatus()).toBe(429);
    expect(a.getResponse()).toEqual(b.getResponse());
    expect(JSON.stringify(a.getResponse())).not.toMatch(/example\.com/);
  });

  it('records auth.account_throttled with the keyed hash only (no email, no IP)', async () => {
    await exhaust('Victim@Example.com');
    warn.mockClear();
    await caught(attempt(' victim@example.com '));
    const call = warn.mock.calls.find(([m]) => m === 'auth.account_throttled');
    expect(call).toBeDefined();
    const serialized = JSON.stringify(call);
    expect(serialized).toContain(limiter.keyFor('victim@example.com'));
    expect(serialized.toLowerCase()).not.toContain('victim');
    expect(serialized).not.toContain('example.com');
    expect(serialized).not.toContain('10.0.0.');
  });

  it('does not affect another account', async () => {
    await exhaust('victim@example.com');
    const err = (await caught(attempt('other@example.com'))) as HttpException;
    expect(err.getStatus()).toBe(401);
  });

  it('never counts Supabase outages or 5xx errors', async () => {
    supabase.signInWithPassword.mockRejectedValue(outage());
    for (let i = 0; i < ACCOUNT_FAILURE_LIMIT * 2; i++) {
      expect(((await caught(attempt('a@example.com'))) as HttpException).getStatus()).toBe(401);
    }
    expect(supabase.signInWithPassword).toHaveBeenCalledTimes(ACCOUNT_FAILURE_LIMIT * 2);
  });

  it('does not count a plain error or an unconfirmed email', async () => {
    const unconfirmed = new SupabaseSignInError('Supabase signIn error: Email not confirmed', 400, 'email_not_confirmed');
    for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) {
      supabase.signInWithPassword.mockRejectedValueOnce(i % 2 ? unconfirmed : new Error('boom'));
      await caught(attempt('a@example.com'));
    }
    expect(limiter.isBlocked('a@example.com')).toBe(false);
  });

  it('clears the counter on a successful login', async () => {
    for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) await caught(attempt('a@example.com'));
    supabase.signInWithPassword.mockResolvedValueOnce({ user: { id: 'u' }, session: {} });
    await caught(attempt('a@example.com'));
    expect(limiter.isBlocked('a@example.com')).toBe(false);
    await caught(attempt('a@example.com'));
    expect(limiter.isBlocked('a@example.com')).toBe(false);
  });

  it('lets the account try again once the window ends', async () => {
    await exhaust('victim@example.com');
    jest.advanceTimersByTime(ACCOUNT_FAILURE_WINDOW_MS);
    const err = (await caught(attempt('victim@example.com'))) as HttpException;
    expect(err.getStatus()).toBe(401);
  });
});
