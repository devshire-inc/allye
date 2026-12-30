import { ExecutionContext, HttpException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { HookCredentialAuthService } from '../../../access/hook-credentials/hook-credential-auth.service.js';
import {
  HookCredentialAuthRepository,
  type HookCredentialIdentityRow,
} from '../../../access/hook-credentials/infrastructure/hook-credential-auth.repository.js';
import { HookCredentialGuard, type HookRequest } from '../../../access/permissions/guards/hook-credential.guard.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { DatabaseModule } from '../../../database/database.module.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { MemoriesController } from '../../../modules/memories/memories.controller.js';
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
 * ALY-193.5 renewal on use on real PostgreSQL (BR-06, AC-12, D-11): an accepted credential gets last_used_at and
 * the clamped expires_at in one conditional write; a revoked or just-expired credential is never renewed, also
 * when it is revoked between the guard's read and the write. CI-only: skipped locally without OAUTH_DATABASE_URL,
 * failed in CI without it; a skipped run is never evidence. The clock is pinned and passed to every statement.
 * Secrets are generated throwaway values.
 */
interface HookCredentialsApplyModule {
  applyHookCredentials(): Promise<{ present: boolean; error?: string }>;
}

const DAY = 86_400_000;
const NOW = new Date(Math.floor(Date.now() / 1000) * 1000);

describeDb('hook credential renewal on PostgreSQL (ALY-193.5, CI-only)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let repository: HookCredentialAuthRepository;
  let tracker: HookSeedTracker;

  beforeAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { testDatabaseUrl } = require('../../../../scripts/oauth-v2/fixtures.cjs');
    testDatabaseUrl();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const helper = require('./hook-credentials-apply.cjs') as HookCredentialsApplyModule;
    const applied = await helper.applyHookCredentials();
    if (!applied.present) throw new Error(`hook credentials objects could not be applied: ${applied.error ?? 'unknown error'}`);
    moduleRef = await Test.createTestingModule({ imports: [DatabaseModule] }).compile();
    prisma = moduleRef.get(PrismaService);
    repository = new HookCredentialAuthRepository(prisma);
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
    await moduleRef?.close();
  });

  /** A credential paired `pairedDaysAgo` days before NOW, with explicit expiries. */
  async function credential(options: { pairedDaysAgo: number; expiresAt: Date; absoluteExpiresAt?: Date }) {
    const membership = await seedUserTenantMembership(prisma, tracker);
    const paired = new Date(NOW.getTime() - options.pairedDaysAgo * DAY);
    const grantId = await seedGrant(prisma, tracker, {
      userId: membership.userId,
      tenantId: membership.tenantId,
      createdAt: paired,
      // oauth_grants_lifetime_check: expires_at <= created_at + 90 days
      expiresAt: new Date(Math.min(NOW.getTime() + 30 * DAY, paired.getTime() + 90 * DAY)),
    });
    const seeded = await seedCredentialWithToken(prisma, {
      ...membership,
      grantId,
      createdAt: paired,
      expiresAt: options.expiresAt,
      absoluteExpiresAt: options.absoluteExpiresAt ?? new Date(paired.getTime() + 90 * DAY),
    });
    return { ...seeded, paired };
  }

  const stored = (id: string) =>
    prisma.hookCredential.findUniqueOrThrow({ where: { id }, select: { last_used_at: true, expires_at: true, revoked_at: true } });

  /** Runs the global guard on GET /api/memories/preferences with the given repository. */
  async function guardCall(token: string, repo: HookCredentialAuthRepository): Promise<HookRequest> {
    const guard = new HookCredentialGuard(new HookCredentialAuthService(repo, { now: () => new Date(NOW) }));
    const authorization = `Bearer ${token}`;
    const req = { method: 'GET', headers: { authorization }, rawHeaders: ['Authorization', authorization], query: {} } as unknown as HookRequest;
    const context = {
      switchToHttp: () => ({ getRequest: () => req }),
      getClass: () => MemoriesController,
      getHandler: () => MemoriesController.prototype.getPreferences,
    } as unknown as ExecutionContext;
    await guard.canActivate(context);
    return req;
  }

  const refusalCode = (req: HookRequest) =>
    req.hookRefusal ? ((req.hookRefusal.error as HttpException).getResponse() as { code: string }).code : undefined;

  it('renews an accepted credential: last_used_at = request time, expires_at = request time + 30 days', async () => {
    const { id, token } = await credential({ pairedDaysAgo: 10, expiresAt: new Date(NOW.getTime() + 20 * DAY) });

    const req = await guardCall(token, repository);

    expect(req.hookPrincipal?.credentialId).toBe(id);
    expect(await stored(id)).toEqual({ last_used_at: NOW, expires_at: new Date(NOW.getTime() + 30 * DAY), revoked_at: null });
  });

  it('clamps expires_at to absolute_expires_at: a use on day 70 gets day 90', async () => {
    const { id, token, paired } = await credential({ pairedDaysAgo: 70, expiresAt: new Date(NOW.getTime() + 5 * DAY) });

    await guardCall(token, repository);

    expect(await stored(id)).toMatchObject({ last_used_at: NOW, expires_at: new Date(paired.getTime() + 90 * DAY) });
  });

  it.each([
    ['revoked', { pairedDaysAgo: 1, expiresAt: new Date(NOW.getTime() + 29 * DAY) }, true],
    ['just expired (expires_at = request time)', { pairedDaysAgo: 30, expiresAt: NOW }, false],
    ['at absolute_expires_at (expires_at = absolute_expires_at = request time)', { pairedDaysAgo: 90, expiresAt: NOW, absoluteExpiresAt: NOW }, false],
  ] as const)('never renews a %s credential (renew matches no row)', async (_label, options, revoke) => {
    const { id } = await credential(options);
    if (revoke) await prisma.hookCredential.update({ where: { id }, data: { revoked_at: new Date(NOW.getTime() - 1000), revoke_reason: 'user' } });
    const before = await stored(id);

    await expect(repository.renew(id, NOW, new Date(NOW.getTime() + 30 * DAY))).resolves.toBe(false);

    expect(await stored(id)).toEqual(before);
    expect(before.last_used_at).toBeNull();
  });

  it('writes nothing and refuses 401 HOOK_CREDENTIAL_INVALID when the credential is revoked between the read and the write', async () => {
    const { id, token } = await credential({ pairedDaysAgo: 1, expiresAt: new Date(NOW.getTime() + 29 * DAY) });
    const racing = new (class extends HookCredentialAuthRepository {
      async findByTokenHashWithIdentity(tokenHash: string): Promise<HookCredentialIdentityRow | null> {
        const row = await super.findByTokenHashWithIdentity(tokenHash);
        await prisma.hookCredential.update({ where: { id }, data: { revoked_at: NOW, revoke_reason: 'user' } });
        return row;
      }
    })(prisma);
    const before = await stored(id);

    const req = await guardCall(token, racing);

    expect(req.hookPrincipal).toBeUndefined();
    expect(refusalCode(req)).toBe('HOOK_CREDENTIAL_INVALID');
    expect(await stored(id)).toEqual({ ...before, revoked_at: NOW });
  });
});
