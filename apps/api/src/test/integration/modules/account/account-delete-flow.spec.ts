import { ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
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
    controller = new AccountController(
      new AccountService(prisma, repository, new AccountDeletionService(repository, new TenantPurgeService()), cleanup),
      new AccountExportService(prisma, repository, { removeTenantObjects } as unknown as StorageService),
    );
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

  it('a Supabase Auth failure after the commit answers auth_cleanup_pending and the data stays deleted', async () => {
    const { userId } = await seedUserTenantMembership(prisma, tracker);
    const email = await emailOf(userId);
    deleteAuthUser.mockRejectedValue(new Error('auth.user_delete_failed'));
    await expect(controller.deleteAccount({ confirmEmail: email }, { user: { userId } })).resolves.toEqual({ status: 'auth_cleanup_pending' });
    expect(await emailOf(userId)).toBe(`deleted-${userId}@deleted.invalid`);
  });
});
