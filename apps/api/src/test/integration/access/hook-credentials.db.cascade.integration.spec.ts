import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { HookCredentialAuthService } from '../../../access/hook-credentials/hook-credential-auth.service.js';
import { HookCredentialAuthRepository } from '../../../access/hook-credentials/infrastructure/hook-credential-auth.repository.js';
import { HookCredentialGuard, type HookRequest } from '../../../access/permissions/guards/hook-credential.guard.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { DatabaseModule } from '../../../database/database.module.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { MemoriesController } from '../../../modules/memories/memories.controller.js';
import { OAuthGrantRepository } from '../../../modules/oauth/infrastructure/oauth-grant.repository.js';
import { OAuthTransactionService } from '../../../modules/oauth/infrastructure/oauth-transaction.service.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import {
  cleanupHookSeeds,
  createHookSeedTracker,
  describeDb,
  seedCredentialWithToken,
  seedGrant,
  seedUserTenantMembership,
  type HookSeedTracker,
} from './hook-credentials-db.harness.js';

/**
 * ALY-193.7 revocation cascades on real PostgreSQL (AC-18, AC-20, AC-23, BR-08, BR-11, D-17, D-21, D-26).
 * CI-only: skipped locally without OAUTH_DATABASE_URL, failed in CI without it; a skipped run is never evidence.
 * The real OAuthGrantRepository on its own pg pool (OAUTH_DATABASE_URL, as postgres-oidc.adapter.integration does)
 * and the real UsersRepository on Prisma, against the same disposable database. Secrets are throwaway values.
 */
interface HookCredentialsApplyModule {
  applyHookCredentials(): Promise<{ present: boolean; error?: string }>;
}

const DAY = 86_400_000;
const NOW = new Date(Math.floor(Date.now() / 1000) * 1000);

describeDb('hook credential revocation cascades on PostgreSQL (ALY-193.7, CI-only)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let oauthTx: OAuthTransactionService;
  let grants: OAuthGrantRepository;
  let users: UsersRepository;
  let guard: HookCredentialGuard;
  let tracker: HookSeedTracker;

  beforeAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');
    const url: string = testDatabaseUrl();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const helper = require('./hook-credentials-apply.cjs') as HookCredentialsApplyModule;
    const applied = await helper.applyHookCredentials();
    if (!applied.present) throw new Error(`hook credentials objects could not be applied: ${applied.error ?? 'unknown error'}`);
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    oauthTx = new OAuthTransactionService(new ConfigService({ OAUTH_DATABASE_URL: url }));
    grants = new OAuthGrantRepository(oauthTx);
    users = new UsersRepository(prisma);
    guard = new HookCredentialGuard(new HookCredentialAuthService(new HookCredentialAuthRepository(prisma), { now: () => new Date(NOW) }));
  }, 180_000);

  beforeEach(() => {
    tracker = createHookSeedTracker();
    jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
    jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanupHookSeeds(prisma, tracker);
  });

  afterAll(async () => {
    await oauthTx?.onModuleDestroy();
    await moduleRef?.close();
  });

  /** Runs the global guard on the allowlisted GET /api/memories/preferences; returns the refusal code or 'accepted'. */
  async function guardCode(token: string): Promise<string> {
    const authorization = `Bearer ${token}`;
    const req = { method: 'GET', headers: { authorization }, rawHeaders: ['Authorization', authorization], query: {} } as unknown as HookRequest;
    const context = {
      switchToHttp: () => ({ getRequest: () => req }),
      getClass: () => MemoriesController,
      getHandler: () => MemoriesController.prototype.getPreferences,
    } as unknown as ExecutionContext;
    await guard.canActivate(context);
    if (req.hookRefusal) return (req.hookRefusal.error.getResponse() as { code: string }).code;
    if (!req.hookPrincipal) throw new Error('neither principal nor refusal');
    return 'accepted';
  }

  async function grantOf(membership: { userId: string; tenantId: string }, expiresAt = new Date(NOW.getTime() + 30 * DAY)) {
    return seedGrant(prisma, tracker, { ...membership, createdAt: new Date(NOW.getTime() - 40 * DAY), expiresAt });
  }

  async function credentialOn(membership: { userId: string; tenantId: string }, grantId: string) {
    return seedCredentialWithToken(prisma, { ...membership, grantId, createdAt: new Date(NOW.getTime() - DAY) });
  }

  async function revokedAudits(credentialIds: string[]) {
    return prisma.auditLog.findMany({
      where: { action: 'HOOK_CREDENTIAL_REVOKED', entity: 'hook_credential', entity_id: { in: credentialIds } },
      orderBy: { entity_id: 'asc' },
    });
  }

  it('revoking a grant revokes every active credential bound to it with one audit each, after which they get 401 (AC-23, AC-20)', async () => {
    const membership = await seedUserTenantMembership(prisma, tracker);
    const grantId = await grantOf(membership);
    const otherGrantId = await grantOf(membership);
    const first = await credentialOn(membership, grantId);
    const second = await credentialOn(membership, grantId);
    const untouched = await credentialOn(membership, otherGrantId);
    await expect(guardCode(first.token)).resolves.toBe('accepted');

    await grants.revoke(grantId, { userId: membership.userId, correlationId: 'corr-ac23', reason: 'user_request' });

    const grant = await prisma.oAuthGrant.findUniqueOrThrow({ where: { id: grantId } });
    const rows = await prisma.hookCredential.findMany({ where: { id: { in: [first.id, second.id, untouched.id] } } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const id of [first.id, second.id]) {
      const row = byId.get(id)!;
      expect(row.revoke_reason).toBe('grant_revoked');
      expect(row.revoked_by).toBe(membership.userId);
      expect(row.revoked_at).not.toBeNull();
      // same instant as the grant (hook_credentials rounds to milliseconds)
      expect(Math.abs(row.revoked_at!.getTime() - grant.revoked_at!.getTime())).toBeLessThanOrEqual(1);
    }
    expect(byId.get(untouched.id)!.revoked_at).toBeNull();

    const audits = await revokedAudits([first.id, second.id, untouched.id]);
    expect(audits).toHaveLength(2);
    for (const audit of audits) {
      expect(audit.resource).toBe('hook_credentials');
      expect(audit.tenant_id).toBe(membership.tenantId);
      expect(audit.user_id).toBe(membership.userId);
      expect(JSON.parse(audit.metadata)).toStrictEqual({
        credentialId: audit.entity_id,
        reason: 'grant_revoked',
        actorUserId: membership.userId,
        tenantId: membership.tenantId,
        userId: membership.userId,
      });
      expect(audit.metadata).not.toMatch(/alyh_|token|hash/i);
    }

    await expect(guardCode(first.token)).resolves.toBe('HOOK_CREDENTIAL_INVALID');
    await expect(guardCode(second.token)).resolves.toBe('HOOK_CREDENTIAL_INVALID');
    await expect(guardCode(untouched.token)).resolves.toBe('accepted');
  });

  it('revoking an already revoked grant revokes nothing more and writes no audit (AC-23)', async () => {
    const membership = await seedUserTenantMembership(prisma, tracker);
    const grantId = await grantOf(membership);
    await grants.revoke(grantId, { userId: null, correlationId: 'corr-1', reason: 'client_request' });
    const late = await credentialOn(membership, grantId);

    await grants.revoke(grantId, { userId: null, correlationId: 'corr-2', reason: 'client_request' });

    expect((await prisma.hookCredential.findUniqueOrThrow({ where: { id: late.id } })).revoked_at).toBeNull();
    await expect(revokedAudits([late.id])).resolves.toHaveLength(0);
  });

  it('a grant that only expires leaves its credentials active (AC-23)', async () => {
    const membership = await seedUserTenantMembership(prisma, tracker);
    const expiredGrantId = await grantOf(membership, new Date(NOW.getTime() - DAY));
    const credential = await credentialOn(membership, expiredGrantId);

    await expect(grants.requireActive(expiredGrantId)).rejects.toThrow();

    const row = await prisma.hookCredential.findUniqueOrThrow({ where: { id: credential.id } });
    expect(row.revoked_at).toBeNull();
    expect(row.revoke_reason).toBeNull();
    await expect(revokedAudits([credential.id])).resolves.toHaveLength(0);
    await expect(guardCode(credential.token)).resolves.toBe('accepted');
  });

  it('deleting a user revokes their credentials in every tenant with one audit each, and reactivation does not restore them (AC-18, AC-20)', async () => {
    const inA = await seedUserTenantMembership(prisma, tracker);
    // ALY-214: B is a suspended tenant (not a usable membership), so removing from A is the last-tenant (full) case
    const inB = await seedUserTenantMembership(prisma, tracker, { userId: inA.userId, tenantStatus: 'cancelled' });
    const other = await seedUserTenantMembership(prisma, tracker);
    const credA = await credentialOn(inA, await grantOf(inA));
    const credB = await credentialOn(inB, await grantOf(inB));
    const otherCred = await credentialOn(other, await grantOf(other));

    await users.deleteInTenant(inA.tenantId, inA.userId);

    const rows = await prisma.hookCredential.findMany({ where: { id: { in: [credA.id, credB.id] } } });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.revoke_reason).toBe('user_deleted');
      expect(row.revoked_by).toBeNull();
      expect(row.revoked_at).not.toBeNull();
    }
    expect((await prisma.hookCredential.findUniqueOrThrow({ where: { id: otherCred.id } })).revoked_at).toBeNull();

    const audits = await revokedAudits([credA.id, credB.id, otherCred.id]);
    expect(audits).toHaveLength(2);
    const tenantOf = new Map([[credA.id, inA.tenantId], [credB.id, inB.tenantId]]);
    for (const audit of audits) {
      expect(audit.tenant_id).toBe(tenantOf.get(audit.entity_id!));
      expect(audit.user_id).toBe(inA.userId);
      expect(JSON.parse(audit.metadata)).toStrictEqual({
        credentialId: audit.entity_id,
        reason: 'user_deleted',
        actorUserId: null,
        tenantId: tenantOf.get(audit.entity_id!),
        userId: inA.userId,
      });
    }

    await users.writePendingMembership(inA.tenantId, { userId: inA.userId, account: 'deleted', email: inA.email, name: 'Back' }, () => undefined);
    // even with every identity fact active again, the credentials stay revoked
    await prisma.user.update({ where: { id: inA.userId }, data: { status: 'active' } });
    await prisma.tenantUser.updateMany({ where: { user_id: inA.userId }, data: { status: 'active' } });

    const after = await prisma.hookCredential.findMany({ where: { id: { in: [credA.id, credB.id] } } });
    expect(after.every((row) => row.revoked_at !== null && row.revoke_reason === 'user_deleted')).toBe(true);
    await expect(guardCode(credA.token)).resolves.toBe('HOOK_CREDENTIAL_INVALID');
    await expect(guardCode(credB.token)).resolves.toBe('HOOK_CREDENTIAL_INVALID');
    await expect(guardCode(otherCred.token)).resolves.toBe('accepted');
  });
});
