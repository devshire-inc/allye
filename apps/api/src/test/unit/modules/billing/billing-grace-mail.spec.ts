import { LoggerService } from '../../../../common/logging/logger.service.js';
import { MailService, type MailMessage } from '../../../../common/mail/mail.service.js';
import { PlanUsageRepository } from '../../../../common/plan-limits/plan-usage.repository.js';
import type { PrismaService } from '../../../../database/prisma.service.js';
import { EntitlementRepository } from '../../../../modules/billing/entitlement.repository.js';
import { EntitlementService } from '../../../../modules/billing/entitlement.service.js';
import { statementSigner } from '../../../support/statement-signer.js';

/** ALY-380 AC-15: one mail for each grace, after the commit. The database stands in with the one row; only the mail provider is a fake. */
describe('the mail when the grace starts', () => {
  const { settings, statement } = statementSigner();
  let row: Record<string, unknown> | null;
  let inTransaction: boolean;
  let commitFails: boolean;
  let sent: Array<MailMessage & { inTransaction: boolean }>;
  let answer: () => Promise<unknown>;
  let logError: jest.SpyInstance;

  const tx = {
    $queryRaw: async () => [{ id: 'org', isolation: 'read committed' }],
    $executeRaw: async () => 0,
    tenant: { findUniqueOrThrow: async () => ({ status: 'active', plan: { type: 'free' } }), update: async () => ({}) },
    plan: { findUnique: async () => ({ id: 'plan' }) },
    organizationEntitlement: {
      findUnique: async () => row,
      upsert: async ({ update }: { update: Record<string, unknown> }) => void (row = { pending_seats: null, pending_seats_at: null, ...row, ...update }),
    },
  };
  const prisma = {
    $transaction: async (run: (db: typeof tx) => Promise<unknown>) => {
      const before = row;
      inTransaction = true;
      try {
        const result = await run(tx);
        if (commitFails) throw new Error('commit failed');
        return result;
      } catch (error) {
        row = before;
        throw error;
      } finally {
        inTransaction = false;
      }
    },
    tenant: { findUnique: async () => ({ name: 'Acme', user_id: 'owner' }) },
    user: { findUnique: async ({ where }: { where: { id: string } }) => ({ email: `${where.id}@example.test` }) },
  } as unknown as PrismaService;
  const mail = Object.assign(Object.create(MailService.prototype) as MailService, {
    send: async (message: MailMessage) => {
      sent.push({ ...message, inTransaction });
      return answer();
    },
  });
  const service = new EntitlementService(new EntitlementRepository(prisma), new PlanUsageRepository(), settings, mail);
  const grace = (day: number, changes = {}) => ({ graceStartedAt: `2030-01-0${day}T00:00:00.000Z`, readOnlyAt: `2030-01-0${day + 7 > 9 ? 9 : day + 7}T00:00:00.000Z`, reason: 'payment_failed', pastDue: true, ...changes });
  const apply = async (changes: Record<string, unknown>) => {
    const result = await service.apply(statement('org', changes));
    await new Promise((resolve) => setImmediate(resolve)); // the mail is not awaited
    return result;
  };

  beforeEach(() => {
    [row, inTransaction, commitFails, sent, answer] = [null, false, false, [], async () => ({ ok: true })];
    jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    logError = jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('goes once to the owner, after the commit, with the reason and the date', async () => {
    await apply({ revision: 1 });
    expect(sent).toEqual([]);
    await apply({ revision: 2, ...grace(1) });
    expect(sent).toEqual([expect.objectContaining({ to: 'owner@example.test', type: 'billing_grace', subject: 'A payment failed for Acme on Allye', inTransaction: false })]);
    expect(sent[0].text).toContain('January 8, 2030');
  });

  it('is not repeated by the same statement or a later one of the same grace, and comes again with a new grace', async () => {
    await apply({ revision: 1, ...grace(1) });
    await apply({ revision: 1, ...grace(1) });
    await apply({ revision: 2, seats: 4, ...grace(1) });
    await apply({ revision: 1, generation: 2, ...grace(1) });
    expect(sent).toHaveLength(1);
    await apply({ revision: 2, generation: 2 });
    await apply({ revision: 3, generation: 2, ...grace(2, { reason: 'cancelled', live: false }) });
    expect(sent.map((m) => m.subject)).toEqual(['A payment failed for Acme on Allye', 'The subscription ended for Acme on Allye']);
  });

  it('is not sent for an older statement, or when nothing was stored', async () => {
    await apply({ revision: 5 });
    await apply({ revision: 4, ...grace(1) });
    commitFails = true;
    await expect(apply({ revision: 6, ...grace(1) })).rejects.toThrow('commit failed');
    expect(sent).toEqual([]);
  });

  it.each([['an answer without success', async () => ({ ok: false, code: 'MAIL_UNAVAILABLE' })], ['an error', async () => Promise.reject(new Error('owner@example.test'))]])('a mail that fails with %s changes nothing else', async (_name, fail) => {
    answer = fail;
    expect(await apply({ revision: 2, ...grace(1) })).toEqual({ organization: 'org', revision: 2 });
    expect(row).toMatchObject({ revision: 2, reason: 'payment_failed' });
    expect(JSON.stringify(logError.mock.calls)).not.toContain('example.test');
  });
});
