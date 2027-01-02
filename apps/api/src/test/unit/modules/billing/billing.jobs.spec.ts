import { PlanUsageRepository } from '../../../../common/plan-limits/plan-usage.repository.js';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import type { MailService } from '../../../../common/mail/mail.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import type { PrismaService } from '../../../../database/prisma.service.js';
import { BillingClient } from '../../../../modules/billing/billing-client.js';
import { BillingJobs } from '../../../../modules/billing/billing.jobs.js';
import { BillingService } from '../../../../modules/billing/billing.service.js';
import { EntitlementRepository } from '../../../../modules/billing/entitlement.repository.js';
import { EntitlementService } from '../../../../modules/billing/entitlement.service.js';
import { KbSweeperLock } from '../../../../modules/kb/sweepers/sweeper-lock.js';
import { fakeBillingService } from '../../../support/fake-billing-service.js';

/** ALY-380 AC-09, AC-18, BR-03: the work of billing that nobody asks for. The database stands in; its queries run in billing-seats.db. */
describe('BillingJobs', () => {
  const service = fakeBillingService();
  const tenants = jest.fn();
  const rows = jest.fn();
  let acquired: boolean;
  let alert: jest.SpyInstance;
  const lockQuery = jest.fn(async () => [{ acquired }]);
  const prisma = {
    tenant: { findMany: tenants }, organizationEntitlement: { findMany: rows },
    // the statement itself needs a real database: here it is refused before
    $transaction: async (run: (tx: unknown) => unknown) => run({ $queryRaw: lockQuery }),
  } as unknown as PrismaService;
  const jobs = (settings: typeof service.settings | null = service.settings) => {
    const entitlements = new EntitlementService(new EntitlementRepository(prisma), new PlanUsageRepository(), settings, { send: async () => ({ ok: true }) } as unknown as MailService);
    const client = new BillingClient(settings);
    return new BillingJobs(settings, new KbSweeperLock(prisma), entitlements, new BillingService(entitlements, client, new PermissionsService(prisma)), client);
  };

  beforeEach(() => {
    service.reset();
    service.start();
    acquired = true;
    jest.clearAllMocks();
    alert = jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
    jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
  });
  afterAll(() => jest.restoreAllMocks());

  it('AC-18: sends every organization on a paid plan, with who set the plan', async () => {
    tenants.mockResolvedValue([{ id: 'a', entitlement: { plan: 'team' } }, { id: 'b', entitlement: null }, { id: 'c', entitlement: { plan: 'none' } }]);
    service.on('paid-organizations', { body: {} });
    await jobs().sendPaidOrganizations();
    expect(service.received.map((r) => [r.path, r.body])).toEqual([
      ['/v1/paid-organizations', { organizations: [{ id: 'a', source: 'statement' }, { id: 'b', source: 'operator' }, { id: 'c', source: 'operator' }] }],
    ]);
    expect(service.received[0].claims).not.toHaveProperty('organization');
    expect(alert).not.toHaveBeenCalled();
  });

  it('AC-09: alerts for each organization whose state is too old to end its grace, and for no other', async () => {
    const end = Date.now() - 3_600_000;
    const row = (tenant_id: string, hoursBefore: number) => ({ tenant_id, plan: 'team', read_only_at: new Date(end), checked_at: new Date(end - hoursBefore * 3_600_000) });
    rows.mockResolvedValue([row('fresh', 47), row('old', 49)]);
    await jobs().reportStale();
    expect(alert.mock.calls).toEqual([['entitlement.stale', { service: 'BillingJobs', data: { organization: 'old' } }]]);
  });

  it('BR-03: asks for each undecided request, goes on after one that fails, and stops when nothing answers', async () => {
    rows.mockResolvedValue([{ tenant_id: 'a' }, { tenant_id: 'b' }, { tenant_id: 'c' }]);
    service.on('entitlement', ({ claims }) => (claims.organization === 'a' ? { status: 429, body: { code: 'BILLING_TOO_MANY_CHANGES' } } : 'no answer'));
    await jobs().askForUndecided();
    expect(service.received.map((r) => r.claims.organization)).toEqual(['a', 'b']);
    expect(alert.mock.calls).toEqual([['billing.job_failed', { service: 'BillingJobs', data: { job: 'undecided', code: 'BILLING_TOO_MANY_CHANGES', organization: 'a' } }]]);
  });

  it('does nothing while another instance does it', async () => {
    acquired = false;
    await jobs().sendPaidOrganizations();
    expect([tenants.mock.calls.length, service.received.length]).toEqual([0, 0]);
  });

  it('never throws out of the timer', async () => {
    tenants.mockRejectedValue(Object.assign(new Error('secret'), { code: 'P1001' }));
    await jobs().sendPaidOrganizations();
    expect(alert.mock.calls).toEqual([['billing.job_failed', { service: 'BillingJobs', data: { job: 'paid-organizations', code: 'P1001' } }]]);
  });

  it('AC-13: without billing it reads nothing and sends nothing', async () => {
    const off = jobs(null);
    await Promise.all([off.sendPaidOrganizations(), off.reportStale(), off.askForUndecided()]);
    expect([lockQuery.mock.calls.length, tenants.mock.calls.length, rows.mock.calls.length, service.received.length]).toEqual([0, 0, 0, 0]);
  });
});
