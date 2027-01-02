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

  const asked = () => service.received.splice(0).map((r) => r.claims.organization);
  const undecided = (...ids: string[]) => rows.mockResolvedValue(ids.map((tenant_id) => ({ tenant_id })));
  const decided = { status: 429, body: { code: 'BILLING_TOO_MANY_CHANGES' } };
  /** The organizations named are never answered; each other one is. */
  const unanswered = (...ids: string[]) => service.on('entitlement', ({ claims }) => (ids.includes(claims.organization as string) ? 'no answer' : decided));

  it('BR-03: goes on with the next organization after one without an answer, and after a refusal', async () => {
    undecided('a', 'b', 'c');
    unanswered('a');
    await jobs().askForUndecided();
    expect(asked()).toEqual(['a', 'b', 'c']);
    expect(alert.mock.calls).toEqual(['b', 'c'].map((organization) => ['billing.job_failed', { service: 'BillingJobs', data: { job: 'undecided', code: 'BILLING_TOO_MANY_CHANGES', organization } }]));
  });

  it('BR-03: stops after 3 organizations in a row without an answer', async () => {
    undecided('a', 'b', 'c', 'd', 'e', 'f', 'g');
    unanswered('a', 'b', 'd', 'e', 'f', 'g'); // the answer for c starts the count again
    await jobs().askForUndecided();
    expect(asked()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  });

  it('BR-03: organizations that are never answered do not keep the others waiting in later runs', async () => {
    undecided('a', 'b', 'c', 'd');
    const job = jobs();
    service.on('entitlement', 'no answer'); // an outage
    await job.askForUndecided();
    expect(asked()).toEqual(['a', 'b', 'c']);
    await job.askForUndecided();
    expect(asked()).toEqual(['d', 'a', 'b']);
    unanswered('a', 'b', 'c'); // it is over, but not for these three
    await job.askForUndecided();
    expect(asked()).toEqual(['c', 'd', 'a', 'b']);
    await job.askForUndecided();
    expect(asked()).toEqual(['d', 'c', 'a', 'b']);
  });

  it('AC-09, AC-18, BR-03: runs at these times, the daily ones in UTC', () => {
    const schedule = (name: 'sendPaidOrganizations' | 'reportStale' | 'askForUndecided') => {
      const { cronTime, timeZone } = (Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', BillingJobs.prototype[name]) ?? {}) as { cronTime?: string; timeZone?: string };
      return [cronTime, timeZone];
    };
    expect(schedule('sendPaidOrganizations')).toEqual(['17 4 * * *', 'UTC']);
    expect(schedule('reportStale')).toEqual(['27 4 * * *', 'UTC']);
    expect(schedule('askForUndecided')).toEqual(['*/5 * * * *', undefined]);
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
