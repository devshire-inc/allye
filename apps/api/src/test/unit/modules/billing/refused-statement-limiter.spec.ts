import { RefusedStatementLimiter } from '../../../../modules/billing/refused-statement-limiter.js';

/** ALY-380 D-142. */
describe('the limit of refused statements', () => {
  const at = Date.parse('2027-01-10T12:00:00Z');
  const MINUTE = 60_000;
  const refuse = (limiter: RefusedStatementLimiter, times: number, address: string, now = at) => {
    let last: number | null = null;
    for (let i = 0; i < times; i += 1) last = limiter.count(address, now);
    return last;
  };

  it('allows 30 in 15 minutes for each address, then says how long to wait', () => {
    const limiter = new RefusedStatementLimiter();
    expect(refuse(limiter, 30, '203.0.113.1')).toBeNull();
    expect(limiter.count('203.0.113.1', at + 5 * MINUTE)).toBe(600);
    expect(limiter.count('203.0.113.2', at)).toBeNull();
    expect(limiter.count('203.0.113.1', at + 15 * MINUTE)).toBeNull();
  });

  it('counts an IPv6 network of one customer as one address', () => {
    const limiter = new RefusedStatementLimiter();
    refuse(limiter, 30, '2001:db8:1:2::1');
    expect(limiter.count('2001:db8:1:2:ffff::9', at)).not.toBeNull();
    expect(limiter.count('2001:db8:1:3::1', at)).toBeNull();
  });

  it('forgets the oldest address, not the newest, when there are very many', () => {
    const limiter = new RefusedStatementLimiter();
    refuse(limiter, 31, '203.0.113.1');
    refuse(limiter, 31, '203.0.113.2');
    for (let i = 0; i < 9_999; i += 1) limiter.count(`10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`, at);
    expect(limiter.count('203.0.113.2', at)).not.toBeNull();
    expect(limiter.count('203.0.113.1', at)).toBeNull();
  });
});
