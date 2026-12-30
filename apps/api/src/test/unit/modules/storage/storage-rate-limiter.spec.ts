import {
  SigningRateLimiter,
  TenantHourlyLimiter,
  SIGNING_HOURLY_WINDOW_MS,
  SIGNING_TENANT_HOURLY_LIMIT,
  SIGNING_USER_LIMIT,
  SIGNING_WINDOW_MS,
} from '../../../../modules/storage/storage-rate-limiter.js';

describe('SigningRateLimiter (ALY-40 AC-07)', () => {
  it('allows 30 per user per minute, then rejects', () => {
    const limiter = new SigningRateLimiter();
    for (let i = 0; i < SIGNING_USER_LIMIT; i++) expect(limiter.consume('t', 'u', 1000)).toBe(true);
    expect(limiter.consume('t', 'u', 1000)).toBe(false);
  });

  it('resets after the window', () => {
    const limiter = new SigningRateLimiter();
    for (let i = 0; i < SIGNING_USER_LIMIT; i++) limiter.consume('t', 'u', 0);
    expect(limiter.consume('t', 'u', SIGNING_WINDOW_MS - 1)).toBe(false);
    expect(limiter.consume('t', 'u', SIGNING_WINDOW_MS)).toBe(true);
  });

  it('keeps users of one tenant independent, and tenants independent', () => {
    const limiter = new SigningRateLimiter();
    for (let i = 0; i < SIGNING_USER_LIMIT; i++) limiter.consume('t1', 'a', 0);
    expect(limiter.consume('t1', 'a', 0)).toBe(false);
    expect(limiter.consume('t1', 'b', 0)).toBe(true);
    expect(limiter.consume('t2', 'a', 0)).toBe(true);
  });

  it('caps a tenant at 300 across users', () => {
    const limiter = new SigningRateLimiter();
    for (let u = 0; u < 10; u++) for (let i = 0; i < 30; i++) expect(limiter.consume('t', `u${u}`, 0)).toBe(true);
    expect(limiter.consume('t', 'extra', 0)).toBe(false);
    expect(limiter.consume('other', 'extra', 0)).toBe(true);
  });

  it('counts only allowed attempts: a rejected user does not consume the tenant budget', () => {
    const limiter = new SigningRateLimiter(2, 3, SIGNING_WINDOW_MS);
    expect(limiter.consume('t', 'a', 0)).toBe(true);
    expect(limiter.consume('t', 'a', 0)).toBe(true);
    for (let i = 0; i < 50; i++) expect(limiter.consume('t', 'a', 0)).toBe(false);
    expect(limiter.consume('t', 'b', 0)).toBe(true); // tenant budget 3 not drained by rejections
    expect(limiter.consume('t', 'c', 0)).toBe(false);
  });

  it('bounds memory to the key cap', () => {
    const limiter = new SigningRateLimiter(30, 300, SIGNING_WINDOW_MS, 10);
    for (let i = 0; i < 100; i++) limiter.consume(`t${i}`, `u${i}`, 0);
    expect(limiter.size).toBeLessThanOrEqual(10);
  });

  it('at the cap only the oldest key restarts; other live windows keep counting', () => {
    // maxKeys 4 = tenant + user of two tenants. Per-user limit 2, tenant limit large.
    const limiter = new SigningRateLimiter(2, 100, SIGNING_WINDOW_MS, 4);
    expect(limiter.consume('t1', 'a', 0)).toBe(true); // t:t1, u:t1:a (oldest)
    expect(limiter.consume('t2', 'b', 0)).toBe(true); // t:t2, u:t2:b
    expect(limiter.size).toBe(4);
    expect(limiter.consume('t3', 'c', 0)).toBe(true); // evicts t:t1 then u:t1:a
    // t2's user window survived and keeps counting: 2nd allowed, 3rd rejected.
    expect(limiter.consume('t2', 'b', 0)).toBe(true);
    expect(limiter.consume('t2', 'b', 0)).toBe(false);
    // the evicted t1/a restarted fresh.
    expect(limiter.consume('t1', 'a', 0)).toBe(true);
    expect(limiter.consume('t1', 'a', 0)).toBe(true);
    expect(limiter.consume('t1', 'a', 0)).toBe(false);
  });
});

describe('TenantHourlyLimiter (ALY-238.5 AC-21, BR-13)', () => {
  it('allows SIGNING_TENANT_HOURLY_LIMIT per tenant per hour, then rejects', () => {
    const limiter = new TenantHourlyLimiter();
    for (let i = 0; i < SIGNING_TENANT_HOURLY_LIMIT; i++) expect(limiter.consume('t', 0)).toBe(true);
    expect(limiter.consume('t', 0)).toBe(false);
    expect(limiter.consume('other', 0)).toBe(true);
  });

  it('resets exactly at the end of the hour window (injected clock)', () => {
    const limiter = new TenantHourlyLimiter(2, SIGNING_HOURLY_WINDOW_MS);
    expect(SIGNING_HOURLY_WINDOW_MS).toBe(3_600_000);
    limiter.consume('t', 0);
    limiter.consume('t', 10);
    expect(limiter.consume('t', SIGNING_HOURLY_WINDOW_MS - 1)).toBe(false);
    expect(limiter.consume('t', SIGNING_HOURLY_WINDOW_MS)).toBe(true);
  });

  it('bounds memory to the key cap', () => {
    const limiter = new TenantHourlyLimiter(5, SIGNING_HOURLY_WINDOW_MS, 10);
    for (let i = 0; i < 100; i++) limiter.consume(`t${i}`, 0);
    expect(limiter.size).toBeLessThanOrEqual(10);
  });
});
