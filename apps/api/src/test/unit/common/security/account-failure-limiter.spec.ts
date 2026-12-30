import { ConfigService } from '@nestjs/config';
import {
  ACCOUNT_FAILURE_LIMIT,
  ACCOUNT_FAILURE_MAX_KEYS,
  ACCOUNT_FAILURE_WINDOW_MS,
  AccountFailureLimiter,
} from '../../../../common/security/account-failure-limiter.js';

const KEY_A = 'a'.repeat(64);
const KEY_B = 'b'.repeat(64);

function fakeConfig(values: Record<string, string | undefined>): ConfigService {
  return { get: (name: string) => values[name] } as unknown as ConfigService;
}

function makeLimiter(key?: string | null): AccountFailureLimiter {
  return new AccountFailureLimiter(fakeConfig({ ENCRYPTION_KEY: key === null ? undefined : (key ?? KEY_A) }));
}

describe('AccountFailureLimiter (ALY-99 D-09)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });
  afterEach(() => jest.useRealTimers());

  it('exports the documented constants', () => {
    expect(ACCOUNT_FAILURE_LIMIT).toBe(10);
    expect(ACCOUNT_FAILURE_WINDOW_MS).toBe(900_000);
    expect(ACCOUNT_FAILURE_MAX_KEYS).toBe(10_000);
  });

  it('allows 10 rejections and the 11th attempt; blocks once more than 10 are recorded', () => {
    const limiter = makeLimiter();
    for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) limiter.recordFailure('a@x.com');
    expect(limiter.isBlocked('a@x.com')).toBe(false);
    limiter.recordFailure('a@x.com');
    expect(limiter.isBlocked('a@x.com')).toBe(true);
  });

  it('does not block an account that has fewer rejections than the limit', () => {
    const limiter = makeLimiter();
    for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) limiter.recordFailure('a@x.com');
    expect(limiter.isBlocked('a@x.com')).toBe(false);
  });

  it('unblocks when the window ends', () => {
    const limiter = makeLimiter();
    for (let i = 0; i <= ACCOUNT_FAILURE_LIMIT; i++) limiter.recordFailure('a@x.com');
    jest.advanceTimersByTime(ACCOUNT_FAILURE_WINDOW_MS - 1);
    expect(limiter.isBlocked('a@x.com')).toBe(true);
    jest.advanceTimersByTime(1);
    expect(limiter.isBlocked('a@x.com')).toBe(false);
  });

  it('slides: old rejections age out individually', () => {
    const limiter = makeLimiter();
    for (let i = 0; i < 6; i++) limiter.recordFailure('a@x.com');
    jest.advanceTimersByTime(ACCOUNT_FAILURE_WINDOW_MS - 1000);
    for (let i = 0; i < 6; i++) limiter.recordFailure('a@x.com');
    expect(limiter.isBlocked('a@x.com')).toBe(true);
    jest.advanceTimersByTime(1000);
    expect(limiter.isBlocked('a@x.com')).toBe(false);
  });

  it('normalizes the email (trim + lowercase)', () => {
    const limiter = makeLimiter();
    expect(limiter.keyFor('  A@X.com ')).toBe(limiter.keyFor('a@x.com'));
    for (let i = 0; i <= ACCOUNT_FAILURE_LIMIT; i++) limiter.recordFailure(i % 2 ? 'A@X.COM' : ' a@x.com ');
    expect(limiter.isBlocked('a@x.com')).toBe(true);
  });

  it('clear() resets the counter', () => {
    const limiter = makeLimiter();
    for (let i = 0; i <= ACCOUNT_FAILURE_LIMIT; i++) limiter.recordFailure('a@x.com');
    limiter.clear('A@x.com');
    expect(limiter.isBlocked('a@x.com')).toBe(false);
  });

  it('keeps accounts independent', () => {
    const limiter = makeLimiter();
    for (let i = 0; i <= ACCOUNT_FAILURE_LIMIT; i++) limiter.recordFailure('a@x.com');
    expect(limiter.isBlocked('b@x.com')).toBe(false);
    expect(limiter.keyFor('a@x.com')).not.toBe(limiter.keyFor('b@x.com'));
  });

  it('keys are acct:<hex hmac> and never contain the raw email', () => {
    const key = makeLimiter().keyFor('Someone@Example.com');
    expect(key).toMatch(/^acct:[0-9a-f]{64}$/);
    expect(key.toLowerCase()).not.toContain('someone');
    expect(key.toLowerCase()).not.toContain('example');
  });

  it('is keyed: a different server key yields a different hash', () => {
    expect(makeLimiter(KEY_A).keyFor('a@x.com')).not.toBe(makeLimiter(KEY_B).keyFor('a@x.com'));
  });

  it('is not the raw key HMAC (domain separated)', () => {
    const { createHmac } = jest.requireActual('node:crypto') as typeof import('node:crypto');
    const direct = `acct:${createHmac('sha256', KEY_A).update('a@x.com').digest('hex')}`;
    expect(makeLimiter(KEY_A).keyFor('a@x.com')).not.toBe(direct);
  });

  it('fails with a clear error when the server key is missing', () => {
    expect(() => makeLimiter(null)).toThrow(/ENCRYPTION_KEY/);
    expect(() => makeLimiter('   ')).toThrow(/ENCRYPTION_KEY/);
  });

  it('evicts the oldest key beyond 10 000 tracked accounts', () => {
    const limiter = makeLimiter();
    for (let i = 0; i <= ACCOUNT_FAILURE_LIMIT; i++) limiter.recordFailure('first@x.com');
    for (let i = 0; i < ACCOUNT_FAILURE_MAX_KEYS; i++) limiter.recordFailure(`u${i}@x.com`);
    expect(limiter.size()).toBe(ACCOUNT_FAILURE_MAX_KEYS);
    expect(limiter.isBlocked('first@x.com')).toBe(false);
  });

  it('drops expired entries lazily on access', () => {
    const limiter = makeLimiter();
    limiter.recordFailure('a@x.com');
    jest.advanceTimersByTime(ACCOUNT_FAILURE_WINDOW_MS);
    limiter.isBlocked('a@x.com');
    expect(limiter.size()).toBe(0);
  });
});
