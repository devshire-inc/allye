import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PermissionsService } from '../../../../access/permissions/permissions.service.js';
import type { MailService } from '../../../../common/mail/mail.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PlanUsageRepository } from '../../../../common/plan-limits/plan-usage.repository.js';
import { BillingClient } from '../../../../modules/billing/billing-client.js';
import { BillingService } from '../../../../modules/billing/billing.service.js';
import { EntitlementRepository } from '../../../../modules/billing/entitlement.repository.js';
import { EntitlementService } from '../../../../modules/billing/entitlement.service.js';
import { fakeBillingService } from '../../../support/fake-billing-service.js';
import { DatabaseModule } from '../../../../database/database.module.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { AccountCleanupService } from '../../../../modules/account/account-cleanup.service.js';
import { AccountDeletionService } from '../../../../modules/account/account-deletion.service.js';
import { AccountExportService } from '../../../../modules/account/account-export.service.js';
import { AccountController } from '../../../../modules/account/account.controller.js';
import { AccountRepository } from '../../../../modules/account/account.repository.js';
import { AccountService } from '../../../../modules/account/account.service.js';
import { TenantPurgeService } from '../../../../modules/account/tenant-purge.service.js';
import { IdentityRefusedException, loadIdentityContext } from '../../../../access/identity/identity-context.js';
import type { SupabaseService } from '../../../../access/supabase/supabase.service.js';
import type { StorageService } from '../../../../modules/storage/storage.service.js';
import {
  cleanupHookSeeds,
  createHookSeedTracker,
  describeDb,
  seedUserTenantMembership,
  type HookSeedTracker,
} from '../../access/hook-credentials-db.harness.js';

/**
 * ALY-245.5 end to end on real PostgreSQL (AC-02, AC-03, AC-10): DELETE /account through the controller with the real
 * services and repositories; only Supabase Auth and Storage are fakes. Skipped locally without a loopback
 * *_oauth_test database (OAUTH_DATABASE_URL).
 */
describeDb('DELETE /api/account end to end (ALY-245.5)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let controller: AccountController;
  let tracker: HookSeedTracker;
  let deleteAuthUser: jest.Mock;
  let removeTenantObjects: jest.Mock;
  const service = fakeBillingService();
  let withBilling: (settings: typeof service.settings | null) => AccountController;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
  }, 120_000);

  beforeEach(() => {
    tracker = createHookSeedTracker();
    deleteAuthUser = jest.fn().mockResolvedValue('deleted');
    removeTenantObjects = jest.fn().mockResolvedValue({ removed: 0, failedBuckets: 0 });
    const repository = new AccountRepository();
    const cleanup = new AccountCleanupService(
      { deleteAuthUser } as unknown as SupabaseService,
      { removeTenantObjects } as unknown as StorageService,
      async () => undefined,
    );
    withBilling = (settings) => {
      const entitlements = new EntitlementService(new EntitlementRepository(prisma), new PlanUsageRepository(), settings, { send: async () => ({ ok: true }) } as unknown as MailService);
      const billing = new BillingService(entitlements, new BillingClient(settings), new PermissionsService(prisma));
      return new AccountController(
        new AccountService(prisma, repository, new AccountDeletionService(repository, new TenantPurgeService(), entitlements), cleanup, billing),
        new AccountExportService(prisma, repository, { removeTenantObjects } as unknown as StorageService),
      );
    };
    controller = withBilling(null);
    service.reset();
    service.start();
  });

  afterEach(async () => {
    const userIds = [...tracker.userIds];
    const tenantIds = [...tracker.tenantIds];
    await prisma.tenantUserAccessGroup.deleteMany({ where: { user: { tenant_id: { in: tenantIds } } } });
    await prisma.tenantUser.deleteMany({ where: { tenant_id: { in: tenantIds } } });
    await cleanupHookSeeds(prisma, tracker);
    await prisma.tenantUser.deleteMany({ where: { user_id: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  afterAll(async () => {
    await moduleRef?.close();
  });

  const emailOf = async (userId: string) => (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).email;

  it('a wrong confirmEmail answers 400 and the account stays usable', async () => {
    const { userId, tenantId } = await seedUserTenantMembership(prisma, tracker);
    const email = await emailOf(userId);
    await expect(controller.deleteAccount({ confirmEmail: email.toUpperCase() + 'x' }, { user: { userId } })).rejects.toMatchObject({
      status: 400,
      response: { code: 'ACCOUNT_DELETE_CONFIRMATION_MISMATCH' },
    });
    expect(await emailOf(userId)).toBe(email);
    expect((await loadIdentityContext(prisma, userId, { tenantId, sessionStart: undefined })).userId).toBe(userId);
    expect(deleteAuthUser).not.toHaveBeenCalled();
  });

  it('another live member in the tenant answers 409 and changes nothing', async () => {
    const { userId, tenantId } = await seedUserTenantMembership(prisma, tracker);
    const other = await seedUserTenantMembership(prisma, tracker);
    await prisma.tenantUser.create({ data: { tenant_id: tenantId, user_id: other.userId, email: other.email, name: 'Other', status: 'invited' } });
    const email = await emailOf(userId);
    const error = await controller.deleteAccount({ confirmEmail: email }, { user: { userId } }).catch((e) => e);
    expect(error).toBeInstanceOf(ConflictException);
    expect(error.getResponse().code).toBe('ACCOUNT_DELETE_SHARED_TENANT');
    expect(await emailOf(userId)).toBe(email);
    expect(deleteAuthUser).not.toHaveBeenCalled();
  });

  it('success: completed, the identity loader refuses the user (401 USER_INACTIVE) and a repeat is refused (AC-10)', async () => {
    const { userId, tenantId } = await seedUserTenantMembership(prisma, tracker);
    const email = await emailOf(userId);
    await expect(controller.deleteAccount({ confirmEmail: email }, { user: { userId } })).resolves.toEqual({ status: 'completed' });
    expect(deleteAuthUser).toHaveBeenCalledWith(userId);
    expect(removeTenantObjects).toHaveBeenCalledWith(tenantId);
    expect(await emailOf(userId)).toBe(`deleted-${userId}@deleted.invalid`);

    const refusal = await loadIdentityContext(prisma, userId, { tenantId, sessionStart: undefined }).catch((e) => e);
    expect(refusal).toBeInstanceOf(IdentityRefusedException);
    expect(refusal.reason).toBe('user_inactive');
    await expect(controller.deleteAccount({ confirmEmail: email }, { user: { userId } })).rejects.toMatchObject({ status: 404 });
  });

  describe('ALY-380 AC-14, BR-08: an organization that pays', () => {
    const codeOf = (run: Promise<unknown>) => run.then(() => 'done', (error) => [error.getStatus(), error.getResponse().code]);
    const created: string[] = [];
    let org: string;
    let remove: (controller: AccountController) => Promise<unknown>;

    beforeAll(async () => {
      for (const [name, type] of [['Free', 'free'], ['Paid', 'paid']] as const) {
        if (!(await prisma.plan.findUnique({ where: { name } }))) created.push((await prisma.plan.create({ data: { name, type } })).id);
      }
    });
    beforeEach(async () => {
      for (const level of ['logInfo', 'logWarn', 'logError'] as const) jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
      const { userId, tenantId, email } = await seedUserTenantMembership(prisma, tracker);
      org = tenantId;
      remove = (current) => codeOf(current.deleteAccount({ confirmEmail: email }, { user: { userId } }));
    });
    afterAll(async () => {
      jest.restoreAllMocks();
      await prisma.tenant.deleteMany({ where: { plan_id: { in: created } } });
      await prisma.plan.deleteMany({ where: { id: { in: created } } });
    });
    const answer = (changes: Record<string, unknown>) => service.on('entitlement', { body: { statement: service.statement(org, changes) } });

    it('is refused while the subscription renews, by the newest statement, and works after it was cancelled', async () => {
      await prisma.organizationEntitlement.create({ data: { tenant_id: org, checkout_asked_at: new Date(Date.now() - 23 * 3_600_000) } });
      answer({ revision: 1 });
      expect(await remove(withBilling(service.settings))).toEqual([409, 'ACCOUNT_DELETE_ACTIVE_SUBSCRIPTION']);
      answer({ revision: 2, cancelsAt: '2030-01-01T00:00:00.000Z' });
      expect(await remove(withBilling(service.settings))).toBe('done');
      expect(service.received).toHaveLength(2);
    });

    it('answers 503 and deletes nothing when the newest state cannot be read', async () => {
      await prisma.organizationEntitlement.create({ data: { tenant_id: org, plan: 'none', live: false, revision: 1, generation: 1, statement: 's', checked_at: new Date() } });
      for (const failure of ['no answer', { status: 429, body: { code: 'BILLING_TOO_MANY_CHANGES' } }] as const) {
        service.on('entitlement', failure);
        expect(await remove(withBilling(service.settings))).toEqual([503, 'BILLING_UNAVAILABLE']);
      }
      expect(deleteAuthUser).not.toHaveBeenCalled();
    });

    it('asks nothing without a statement or a payment page of the last 24 hours', async () => {
      await prisma.organizationEntitlement.create({ data: { tenant_id: org, checkout_asked_at: new Date(Date.now() - 25 * 3_600_000) } });
      expect(await remove(withBilling(service.settings))).toBe('done');
      expect(service.received).toEqual([]);
    });

    it('asks nothing and blocks nothing with billing off on this server', async () => {
      await prisma.organizationEntitlement.create({ data: { tenant_id: org, plan: 'team', live: true, seats: 1, revision: 1, generation: 1, statement: 's', checked_at: new Date() } });
      expect(await remove(withBilling(null))).toBe('done');
      expect(service.received).toEqual([]);
    });
  });

  it('a Supabase Auth failure after the commit answers auth_cleanup_pending and the data stays deleted', async () => {
    const { userId } = await seedUserTenantMembership(prisma, tracker);
    const email = await emailOf(userId);
    deleteAuthUser.mockRejectedValue(new Error('auth.user_delete_failed'));
    await expect(controller.deleteAccount({ confirmEmail: email }, { user: { userId } })).resolves.toEqual({ status: 'auth_cleanup_pending' });
    expect(await emailOf(userId)).toBe(`deleted-${userId}@deleted.invalid`);
  });
});
