import type { HttpException } from '@nestjs/common';
import { InviteService } from '../../../access/auth/invite.service.js';
import { HookPairingsService } from '../../../access/hook-credentials/hook-pairings.service.js';
import { HookCredentialsRepository } from '../../../access/hook-credentials/infrastructure/hook-credentials.repository.js';
import { sha256Hex } from '../../../access/hook-credentials/hook-token.js';
import { ReadOnlyCheck } from '../../../access/permissions/read-only-check.js';
import type { MailService } from '../../../common/mail/mail.service.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { PlanUsageRepository } from '../../../common/plan-limits/plan-usage.repository.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { EntitlementRepository } from '../../../modules/billing/entitlement.repository.js';
import { EntitlementService } from '../../../modules/billing/entitlement.service.js';
import { statementSigner } from '../../support/statement-signer.js';
import { cleanupHookSeeds, createHookSeedTracker, describeDb, seedGrant, seedPairing, seedUserTenantMembership } from './hook-credentials-db.harness.js';

/** ALY-380 AC-08, AC-10, D-54, D-144 on real PostgreSQL: what a statement makes of writes, invitations and pairings. Needs the disposable *_oauth_test database. */
// ciOnly
describeDb('a read-only organization', () => {
  const prisma = new PrismaService();
  const { settings, statement } = statementSigner();
  const entitlements = new EntitlementService(new EntitlementRepository(prisma), new PlanUsageRepository(), settings, { send: async () => ({ ok: true }) } as unknown as MailService);
  const check = new ReadOnlyCheck(prisma, settings);
  const tracker = createHookSeedTracker();
  const day = 24 * 3_600_000;
  const created: string[] = [];
  let org: string;
  let owner: string;
  let revision = 0;

  const inDays = (days: number) => new Date(Date.now() + days * day).toISOString();
  const apply = (changes: Record<string, unknown>) => entitlements.apply(statement(org, { revision: (revision += 1), ...changes }));
  const lock = () => apply({ readOnlyAt: inDays(-1), graceStartedAt: inDays(-8), reason: 'payment_failed', pastDue: true });
  const codeOf = (run: Promise<unknown>) => run.then(() => 'done', (error: HttpException) => (error.getResponse() as { code: string }).code);

  beforeAll(async () => {
    await prisma.$connect();
    for (const [name, type] of [['Free', 'free'], ['Paid', 'paid']] as const) {
      if (!(await prisma.plan.findUnique({ where: { name } }))) created.push((await prisma.plan.create({ data: { name, type } })).id);
    }
  });
  beforeEach(async () => {
    for (const level of ['logInfo', 'logWarn', 'logError'] as const) jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
    ({ tenantId: org, userId: owner } = await seedUserTenantMembership(prisma, tracker));
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await prisma.oAuthProviderArtifact.deleteMany({ where: { model: 'Grant', grant_id: { in: [...tracker.grantIds] } } });
    await cleanupHookSeeds(prisma, tracker);
    await prisma.plan.deleteMany({ where: { id: { in: created } } });
    await prisma.$disconnect();
  });

  it('AC-08: takes writes in the grace, refuses them after it, and takes them again after the payment', async () => {
    expect(await codeOf(check.assertWritable(org))).toBe('done');
    await apply({ readOnlyAt: inDays(7), reason: 'payment_failed' });
    expect(await codeOf(check.assertWritable(org))).toBe('done');
    await lock();
    expect(await codeOf(check.assertWritable(org))).toBe('ORGANIZATION_READ_ONLY');
    await apply({});
    expect(await codeOf(check.assertWritable(org))).toBe('done');
  });

  it('D-144: a state that was read more than 48 hours before the end locks nobody', async () => {
    await apply({ readOnlyAt: inDays(-1), checkedAt: inDays(-4), reason: 'payment_failed' });
    expect(await codeOf(check.assertWritable(org))).toBe('done');
  });

  it('AC-10: an invitation is refused, also from another organization, and works after the payment', async () => {
    const guest = await seedUserTenantMembership(prisma, tracker);
    await prisma.tenantUser.create({ data: { tenant_id: org, user_id: guest.userId, email: guest.email, name: 'Guest', status: 'invited' } });
    const consume = jest.fn(async () => undefined);
    const links = { peek: async () => ({ userId: guest.userId, payload: { tenantId: org } }), consume };
    const invites = new InviteService({ translate: async (key: string) => key } as never, {} as never, prisma, links as never, {} as never, undefined, check);
    const join = () => codeOf(invites.joinInvite({ principal: 'jwt', userId: guest.userId }, 'link'));
    const status = async () => (await prisma.tenantUser.findFirstOrThrow({ where: { tenant_id: org, user_id: guest.userId } })).status;
    await lock();
    expect([await join(), await status(), consume.mock.calls.length]).toEqual(['ORGANIZATION_READ_ONLY', 'invited', 0]);
    await apply({});
    expect([await join(), await status(), consume.mock.calls.length]).toEqual(['done', 'active', 1]);
  });

  it('AC-10: a device is not paired, and the code works after the payment', async () => {
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const grantId = await seedGrant(prisma, tracker, { userId: owner, tenantId: org, createdAt: now, expiresAt: new Date(now.getTime() + day) });
    await prisma.oAuthProviderArtifact.create({
      data: { model: 'Grant', id_hash: sha256Hex(grantId), payload_ciphertext: 'throwaway', expires_at: new Date(now.getTime() + day), grant_id: grantId },
    });
    const { pairingCode, verifier } = await seedPairing(prisma, { userId: owner, tenantId: org, grantId, createdAt: now, expiresAt: new Date(now.getTime() + 240_000) });
    const pairings = new HookPairingsService(new HookCredentialsRepository(prisma, check), { now: () => now }, {} as never);
    const pair = () => codeOf(pairings.exchange({ pairingCode, verifier }));
    await lock();
    expect([await pair(), await prisma.hookCredential.count({ where: { tenant_id: org } })]).toEqual(['ORGANIZATION_READ_ONLY', 0]);
    await apply({});
    expect([await pair(), await prisma.hookCredential.count({ where: { tenant_id: org } })]).toEqual(['done', 1]);
  });
});
