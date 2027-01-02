import { PlanUsageRepository } from '../../../../common/plan-limits/plan-usage.repository.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import type { MailService } from '../../../../common/mail/mail.service.js';
import { BillingClient } from '../../../../modules/billing/billing-client.js';
import { BillingService } from '../../../../modules/billing/billing.service.js';
import { EntitlementRepository } from '../../../../modules/billing/entitlement.repository.js';
import { EntitlementService } from '../../../../modules/billing/entitlement.service.js';
import type { PrismaService } from '../../../../database/prisma.service.js';

/** ALY-380 AC-07, AC-09, D-44, D-144: what GET /api/billing says for a stored row. The database stands in with that row. */
describe('BillingService.read', () => {
  const NOW = new Date('2027-02-10T12:00:00Z');
  const hours = (n: number) => new Date(NOW.getTime() + n * 3_600_000);
  const paid = {
    plan: 'team', live: true, interval: 'month', seats: 5, period_ends_at: hours(500), cancels_at: null, past_due: false, grace_started_at: null, read_only_at: null,
    reason: null, checked_at: hours(-1), pending_seats: null, pending_seats_at: null, checkout_asked_at: null,
  };
  const read = (row: object | null, { manages = true, people = 1 } = {}) => {
    const prisma = {
      organizationEntitlement: { findUnique: async () => row }, tenantUser: { count: async () => people },
      accessGroupPermission: { findFirst: async () => (manages ? { id: 'p' } : null) },
    } as unknown as PrismaService;
    const entitlements = new EntitlementService(new EntitlementRepository(prisma), new PlanUsageRepository(), null, { send: async () => ({ ok: true }) } as unknown as MailService);
    return new BillingService(entitlements, new BillingClient(null), new PermissionsService(prisma)).read({ userId: 'u', tenantId: 't' });
  };
  beforeEach(() => jest.useFakeTimers({ now: NOW }));
  afterEach(() => jest.useRealTimers());

  it('shows a manager the whole subscription', async () => {
    expect(await read(paid, { people: 3 })).toEqual({
      state: 'active', reason: null, readOnlyAt: null, canManage: true, canMoveToFree: false,
      subscription: { interval: 'month', seats: 5, people: 3, periodEndsAt: hours(500), cancelsAt: null, pastDue: false },
    });
  });

  it('shows another member the state and no subscription', async () => {
    const row = { ...paid, live: false, read_only_at: hours(24), reason: 'cancelled' };
    expect(await read(row, { manages: false })).toEqual({ state: 'grace', reason: 'cancelled', readOnlyAt: hours(24), canManage: false, canMoveToFree: false, subscription: null });
  });

  it.each([
    ['no row', null], ['only a payment page that was asked for', { ...paid, plan: null, checkout_asked_at: hours(-1) }], ['a statement that says none', { ...paid, plan: 'none' }],
  ])('is none with %s', async (_name, row) => {
    expect(await read(row)).toEqual({ state: 'none', reason: null, readOnlyAt: null, canManage: true, canMoveToFree: false, subscription: null });
  });

  it.each([
    ['one second before the end', { read_only_at: new Date(NOW.getTime() + 1000) }, 'grace'],
    ['at the end', { read_only_at: NOW }, 'read_only'],
    ['with a state read exactly 48 hours before the end', { read_only_at: hours(-1), checked_at: hours(-49) }, 'read_only'],
    ['with an older one', { read_only_at: hours(-1), checked_at: new Date(hours(-49).getTime() - 1) }, 'grace'],
    ['long after the end, when the service went away later', { read_only_at: hours(-900), checked_at: hours(-901) }, 'read_only'],
  ])('%s', async (_name, changes, state) => {
    expect((await read({ ...paid, reason: 'payment_failed', ...changes })).state).toBe(state);
  });

  it('offers Free only to a manager, for one person, without a live subscription or an open request', async () => {
    const ended = { ...paid, live: false };
    expect((await read(ended)).canMoveToFree).toBe(true);
    expect((await read(ended, { people: 2 })).canMoveToFree).toBe(false);
    expect((await read(ended, { manages: false })).canMoveToFree).toBe(false);
    expect((await read({ ...ended, pending_seats: 1 })).canMoveToFree).toBe(false);
    expect((await read(paid)).canMoveToFree).toBe(false);
  });
});
