import { ExecutionContext, HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { AppModule } from '../../../app.module.js';
import { HookCredentialAuthService } from '../../../access/hook-credentials/hook-credential-auth.service.js';
import { HOOK_CREDENTIAL_ROUTES } from '../../../access/hook-credentials/hook-credential-routes.js';
import { HookCredentialsService } from '../../../access/hook-credentials/hook-credentials.service.js';
import { HookPairingsService } from '../../../access/hook-credentials/hook-pairings.service.js';
import { HookCredentialAuthRepository } from '../../../access/hook-credentials/infrastructure/hook-credential-auth.repository.js';
import { HookCredentialGuard, type HookRequest } from '../../../access/permissions/guards/hook-credential.guard.js';
import { HookCredentialsRepository } from '../../../access/hook-credentials/infrastructure/hook-credentials.repository.js';
import { registeredRouteFor } from '../../../access/permissions/mcp-delegation-routes.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { DatabaseModule } from '../../../database/database.module.js';
import { PrismaService } from '../../../database/prisma.service.js';
import type { OAuthProviderService } from '../../../modules/oauth/oauth-provider.service.js';
import { MemoriesController } from '../../../modules/memories/memories.controller.js';
import { MemoriesService } from '../../../modules/memories/memories.service.js';
import { MemoriesRepository } from '../../../modules/memories/infrastructure/memories.repository.js';
import { OAuthGrantRepository } from '../../../modules/oauth/infrastructure/oauth-grant.repository.js';
import { OAuthTransactionService } from '../../../modules/oauth/infrastructure/oauth-transaction.service.js';
import type { GrantActor } from '../../../modules/oauth/oauth-contracts.js';
import { UsersRepository } from '../../../modules/users/infrastructure/users.repository.js';
import { sha256Hex } from '../../../access/hook-credentials/hook-token.js';
import { collectControllers, handlersOf } from '../../support/route-census.js';
import {
  cleanupHookMemories,
  cleanupHookSeeds,
  createHookSeedTracker,
  describeDb,
  seedCredential,
  seedCredentialWithToken,
  seedPinnedPreference,
  seedGrant,
  seedPairing,
  seedUserTenantMembership,
  type HookSeedTracker,
} from './hook-credentials-db.harness.js';

/**
 * ALY-193.2 exchange on real PostgreSQL (AC-04, AC-05, AC-06, AC-20, AC-22, BR-03, BR-11, BR-12, D-19, D-26), and
 * ALY-193.4 guard read and preferences route on real PostgreSQL (AC-10 other tenant, AC-13, D-13).
 * ALY-351 every client kind on real PostgreSQL (AC-01, AC-03, BR-02).
 * CI-only: skipped locally without OAUTH_DATABASE_URL, failed in CI without it; a skipped run is never evidence.
 * The real HookPairingsService and HookCredentialsRepository on the disposable CI database (CHECKs applied by the
 * ALY-193.1 helper); the clock is pinned and passed to every statement. Secrets are generated throwaway values.
 */
interface HookCredentialsApplyModule {
  applyHookCredentials(): Promise<{ present: boolean; error?: string }>;
}

const MINUTE = 60_000;
const DAY = 86_400_000;
const NOW = new Date(Math.floor(Date.now() / 1000) * 1000);

describeDb('hook pairing exchange on PostgreSQL (ALY-193.2, CI-only)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let service: HookPairingsService;
  let tracker: HookSeedTracker;
  let oauthTx: OAuthTransactionService;
  let grants: OAuthGrantRepository;
  let users: UsersRepository;
  /** id_hash of every oidc Grant artifact this suite seeds (no foreign key; deleted after each test). */
  const artifactHashes = new Set<string>();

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
    const provider = { getProvider: async () => { throw new Error('not used by the exchange'); } } as unknown as OAuthProviderService;
    service = new HookPairingsService(new HookCredentialsRepository(prisma), { now: () => new Date(NOW) }, provider);
    oauthTx = new OAuthTransactionService(new ConfigService({ OAUTH_DATABASE_URL: url }));
    grants = new OAuthGrantRepository(oauthTx);
    users = new UsersRepository(prisma);
  }, 180_000);

  beforeEach(() => {
    tracker = createHookSeedTracker();
    jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
    jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (artifactHashes.size > 0) {
      await prisma.oAuthProviderArtifact.deleteMany({ where: { model: 'Grant', id_hash: { in: [...artifactHashes] } } });
      artifactHashes.clear();
    }
    await cleanupHookSeeds(prisma, tracker);
  });

  afterAll(async () => {
    await oauthTx?.onModuleDestroy();
    await moduleRef?.close();
  });

  /** The oidc Grant artifact OAuthGrantRepository.requireActive joins (id_hash = SHA-256 hex of the grant id). */
  async function seedGrantArtifact(grantId: string, expiresAt = new Date(NOW.getTime() + 30 * DAY)) {
    const idHash = sha256Hex(grantId);
    await prisma.oAuthProviderArtifact.create({
      data: { model: 'Grant', id_hash: idHash, payload_ciphertext: 'throwaway-ciphertext', expires_at: expiresAt, grant_id: grantId },
    });
    artifactHashes.add(idHash);
  }

  async function seedPendingPairing(membership: { userId: string; tenantId: string }, { clientKind, ...grantOverrides }: { revokedAt?: Date; clientKind?: string } = {}) {
    const grantId = await seedGrant(prisma, tracker, {
      userId: membership.userId,
      tenantId: membership.tenantId,
      createdAt: new Date(NOW.getTime() - DAY),
      expiresAt: new Date(NOW.getTime() + 30 * DAY),
      ...grantOverrides,
    });
    await seedGrantArtifact(grantId);
    const pairing = await seedPairing(prisma, {
      userId: membership.userId,
      tenantId: membership.tenantId,
      grantId,
      createdAt: new Date(NOW.getTime() - MINUTE),
      expiresAt: new Date(NOW.getTime() + 4 * MINUTE),
      clientKind,
    });
    return { grantId, ...pairing };
  }

  const activeCount = (userId: string, tenantId: string) =>
    prisma.hookCredential.count({
      where: { user_id: userId, tenant_id: tenantId, revoked_at: null, expires_at: { gt: NOW }, absolute_expires_at: { gt: NOW } },
    });

  async function codeOf(promise: Promise<unknown>): Promise<string> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof HttpException) return (error.getResponse() as { code: string }).code;
      throw error;
    }
    return 'resolved';
  }

  it('consumes the pairing, inserts the credential and its HOOK_PAIRING_EXCHANGED audit in one transaction (AC-04, AC-20)', async () => {
    const membership = await seedUserTenantMembership(prisma, tracker);
    const pairing = await seedPendingPairing(membership);

    const response = await service.exchange({ pairingCode: pairing.pairingCode, verifier: pairing.verifier });

    expect(response).toMatchObject({ email: membership.email, tenantName: membership.tenantName, deviceName: 'ci-device' });
    const stored = await prisma.hookPairing.findUniqueOrThrow({ where: { id: pairing.id } });
    expect(stored.consumed_at).toEqual(NOW);
    const credentials = await prisma.hookCredential.findMany({ where: { pairing_id: pairing.id } });
    expect(credentials).toHaveLength(1);
    expect(credentials[0]).toMatchObject({
      expires_at: new Date(NOW.getTime() + 30 * DAY),
      absolute_expires_at: new Date(NOW.getTime() + 90 * DAY),
      scopes: ['memories:preferences:read', 'agent_runs:write'],
    });
    const audits = await prisma.auditLog.findMany({ where: { tenant_id: membership.tenantId } });
    expect(audits.map((row) => row.action)).toEqual(['HOOK_PAIRING_EXCHANGED']);
    expect(JSON.parse(audits[0].metadata)).toMatchObject({ credentialId: credentials[0].id, grantId: pairing.grantId });
    const written = JSON.stringify(audits);
    for (const secret of [response.token, pairing.pairingCode, pairing.verifier, credentials[0].token_hash]) {
      expect(written).not.toContain(secret);
    }
  });

  it('creates exactly one credential when two exchanges of the same code run at the same time (AC-06)', async () => {
    const membership = await seedUserTenantMembership(prisma, tracker);
    const pairing = await seedPendingPairing(membership);

    const outcomes = await Promise.all([
      codeOf(service.exchange({ pairingCode: pairing.pairingCode, verifier: pairing.verifier })),
      codeOf(service.exchange({ pairingCode: pairing.pairingCode, verifier: pairing.verifier })),
    ]);

    expect(outcomes.sort()).toEqual(['HOOK_PAIRING_INVALID', 'resolved']);
    expect(await prisma.hookCredential.count({ where: { pairing_id: pairing.id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { tenant_id: membership.tenantId, action: 'HOOK_PAIRING_EXCHANGED' } })).toBe(1);
  });

  it('rolls the consumption back on an inactive membership and redeems after reactivation (AC-05)', async () => {
    const membership = await seedUserTenantMembership(prisma, tracker, { membershipStatus: 'inactive' });
    const pairing = await seedPendingPairing(membership);

    await expect(codeOf(service.exchange({ pairingCode: pairing.pairingCode, verifier: pairing.verifier }))).resolves.toBe('MEMBERSHIP_INACTIVE');
    expect((await prisma.hookPairing.findUniqueOrThrow({ where: { id: pairing.id } })).consumed_at).toBeNull();
    expect(await prisma.hookCredential.count({ where: { pairing_id: pairing.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { tenant_id: membership.tenantId } })).toBe(0);

    await prisma.tenantUser.updateMany({ where: { tenant_id: membership.tenantId, user_id: membership.userId }, data: { status: 'active' } });
    await expect(codeOf(service.exchange({ pairingCode: pairing.pairingCode, verifier: pairing.verifier }))).resolves.toBe('resolved');
  });

  it('answers HOOK_PAIRING_INVALID for a revoked grant and leaves the pairing pending (AC-05)', async () => {
    const membership = await seedUserTenantMembership(prisma, tracker);
    const pairing = await seedPendingPairing(membership, { revokedAt: new Date(NOW.getTime() - MINUTE) });

    await expect(codeOf(service.exchange({ pairingCode: pairing.pairingCode, verifier: pairing.verifier }))).resolves.toBe('HOOK_PAIRING_INVALID');
    expect((await prisma.hookPairing.findUniqueOrThrow({ where: { id: pairing.id } })).consumed_at).toBeNull();
    expect(await prisma.hookCredential.count({ where: { pairing_id: pairing.id } })).toBe(0);
  });

  it('revokes the least recently used credential of that tenant only, audited in the same transaction (AC-22, BR-12)', async () => {
    const inA = await seedUserTenantMembership(prisma, tracker);
    const inB = await seedUserTenantMembership(prisma, tracker, { userId: inA.userId });
    const grantA = await seedGrant(prisma, tracker, { userId: inA.userId, tenantId: inA.tenantId, createdAt: new Date(NOW.getTime() - DAY), expiresAt: new Date(NOW.getTime() + 30 * DAY) });
    const grantB = await seedGrant(prisma, tracker, { userId: inA.userId, tenantId: inB.tenantId, createdAt: new Date(NOW.getTime() - DAY), expiresAt: new Date(NOW.getTime() + 30 * DAY) });
    const created = new Date(NOW.getTime() - 10 * DAY);
    const idsA: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      idsA.push(await seedCredential(prisma, { userId: inA.userId, tenantId: inA.tenantId, grantId: grantA, createdAt: created, lastUsedAt: new Date(NOW.getTime() - (index + 1) * MINUTE) }));
    }
    for (let index = 0; index < 10; index += 1) {
      // Older than every credential of A: a cap that ignored the tenant would pick one of these.
      await seedCredential(prisma, { userId: inA.userId, tenantId: inB.tenantId, grantId: grantB, createdAt: new Date(NOW.getTime() - 20 * DAY) });
    }
    const pairing = await seedPendingPairing(inA);

    await service.exchange({ pairingCode: pairing.pairingCode, verifier: pairing.verifier });

    expect(await activeCount(inA.userId, inA.tenantId)).toBe(10);
    expect(await activeCount(inA.userId, inB.tenantId)).toBe(10);
    const lru = await prisma.hookCredential.findUniqueOrThrow({ where: { id: idsA[9] } });
    expect(lru).toMatchObject({ revoked_at: NOW, revoke_reason: 'limit', revoked_by: null });
    const revokedAudits = await prisma.auditLog.findMany({ where: { tenant_id: inA.tenantId, action: 'HOOK_CREDENTIAL_REVOKED' } });
    expect(revokedAudits).toHaveLength(1);
    expect(JSON.parse(revokedAudits[0].metadata)).toEqual({
      credentialId: idsA[9],
      reason: 'limit',
      actorUserId: null,
      tenantId: inA.tenantId,
      userId: inA.userId,
    });
    expect(await prisma.auditLog.count({ where: { tenant_id: inB.tenantId } })).toBe(0);
  });

  it.each(['claude-code', 'codex', 'opencode'] as const)('starts, exchanges and lists a pairing of kind %s, with the same scopes and expiries (ALY-351 AC-01, BR-02)', async (clientKind) => {
    const { userId, tenantId } = await seedUserTenantMembership(prisma, tracker);
    const grantId = await seedGrant(prisma, tracker, { userId, tenantId, createdAt: new Date(NOW.getTime() - DAY), expiresAt: new Date(NOW.getTime() + 30 * DAY) });
    await seedGrantArtifact(grantId);
    const delegation = { userId, tenantId, grantId, clientId: 'hook-test-client', isMcpDelegation: true };
    const verifier = sha256Hex(`verifier of ${grantId}`);

    const { pairingCode } = await service.start({ user: delegation, mcpDelegation: delegation }, { challenge: sha256Hex(verifier), deviceName: 'laptop', clientKind });
    await service.exchange({ pairingCode, verifier });

    const credential = await prisma.hookCredential.findFirstOrThrow({ where: { user_id: userId } });
    expect(credential).toMatchObject({
      client_kind: clientKind,
      scopes: ['memories:preferences:read', 'agent_runs:write'],
      expires_at: new Date(NOW.getTime() + 30 * DAY),
      absolute_expires_at: new Date(NOW.getTime() + 90 * DAY),
    });
    const devices = new HookCredentialsService(new HookCredentialsRepository(prisma), { now: () => new Date(NOW) });
    const { items } = await devices.list({ userId, principal: 'jwt' });
    expect(items.map((item) => [item.id, item.clientKind])).toEqual([[credential.id, clientKind]]);
    const audits = await prisma.auditLog.findMany({ where: { tenant_id: tenantId } });
    expect(audits.map((row) => row.action)).toEqual(['HOOK_PAIRING_EXCHANGED']);
    expect(JSON.parse(audits[0].metadata)).toMatchObject({ credentialId: credential.id, clientKind });
  });

  it('counts all kinds together for the maximum of 10 and revokes the least recently used one, of any kind (ALY-351 BR-02)', async () => {
    const membership = await seedUserTenantMembership(prisma, tracker);
    const pairing = await seedPendingPairing(membership, { clientKind: 'codex' });
    const ids: string[] = [];
    for (let index = 0; index < 10; index += 1) {
      const clientKind = ['claude-code', 'codex', 'opencode'][(index + 1) % 3];
      ids.push(await seedCredential(prisma, { ...membership, grantId: pairing.grantId, clientKind, createdAt: new Date(NOW.getTime() - 10 * DAY), lastUsedAt: new Date(NOW.getTime() - (index + 1) * MINUTE) }));
    }
    // The oldest use belongs to another tool than the one that pairs now.
    await prisma.hookCredential.update({ where: { id: ids[4] }, data: { last_used_at: new Date(NOW.getTime() - DAY) } });

    await service.exchange({ pairingCode: pairing.pairingCode, verifier: pairing.verifier });

    expect(await activeCount(membership.userId, membership.tenantId)).toBe(10);
    const revoked = await prisma.hookCredential.findMany({ where: { user_id: membership.userId, revoked_at: { not: null } } });
    expect(revoked.map((row) => [row.id, row.client_kind, row.revoke_reason])).toEqual([[ids[4], 'opencode', 'limit']]);
  });

  it('keeps the cap under concurrent exchanges of one user and tenant (membership row locked FOR UPDATE)', async () => {
    const membership = await seedUserTenantMembership(prisma, tracker);
    const grantId = await seedGrant(prisma, tracker, { userId: membership.userId, tenantId: membership.tenantId, createdAt: new Date(NOW.getTime() - DAY), expiresAt: new Date(NOW.getTime() + 30 * DAY) });
    for (let index = 0; index < 9; index += 1) {
      await seedCredential(prisma, { userId: membership.userId, tenantId: membership.tenantId, grantId, createdAt: new Date(NOW.getTime() - (index + 1) * DAY) });
    }
    const first = await seedPendingPairing(membership);
    const second = await seedPendingPairing(membership);

    const outcomes = await Promise.all([
      codeOf(service.exchange({ pairingCode: first.pairingCode, verifier: first.verifier })),
      codeOf(service.exchange({ pairingCode: second.pairingCode, verifier: second.verifier })),
    ]);

    expect(outcomes).toEqual(['resolved', 'resolved']);
    expect(await activeCount(membership.userId, membership.tenantId)).toBe(10);
    expect(await prisma.auditLog.count({ where: { tenant_id: membership.tenantId, action: 'HOOK_CREDENTIAL_REVOKED' } })).toBe(1);
  });

  it('answers HOOK_PAIRING_INVALID when the oidc Grant artifact is expired, as requireActive (BR-03, AC-05)', async () => {
    const membership = await seedUserTenantMembership(prisma, tracker);
    const pairing = await seedPendingPairing(membership);
    await prisma.oAuthProviderArtifact.update({
      where: { model_id_hash: { model: 'Grant', id_hash: sha256Hex(pairing.grantId) } },
      data: { expires_at: new Date(NOW.getTime() - MINUTE) },
    });

    await expect(codeOf(service.exchange({ pairingCode: pairing.pairingCode, verifier: pairing.verifier }))).resolves.toBe('HOOK_PAIRING_INVALID');
    expect((await prisma.hookPairing.findUniqueOrThrow({ where: { id: pairing.id } })).consumed_at).toBeNull();
    expect(await prisma.hookCredential.count({ where: { pairing_id: pairing.id } })).toBe(0);
  });

  /**
   * the exchange locks the grant (FOR SHARE OF g) and the users row (FOR SHARE)
   * so a concurrent OAuthGrantRepository.revoke or UsersRepository.deleteInTenant can never leave an active
   * credential bound to a revoked grant or a deleted user (AC-18, AC-23, D-17, D-21). Each case forces one
   * interleaving with a blocker transaction holding a row lock, and observes the expected lock waits in
   * pg_stat_activity (polled on the OAuth pool so the Prisma pool keeps room for the blocker and both writers).
   */
  describe('exchange racing a grant revoke or a user deletion (AC-18, AC-23, CI-only)', () => {
    async function holdRowLock(lock: Prisma.Sql): Promise<{ release: () => void; done: Promise<unknown> }> {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      let locked!: () => void;
      const ready = new Promise<void>((resolve) => { locked = resolve; });
      const done = prisma.$transaction(async (tx) => {
        await tx.$queryRaw(lock);
        locked();
        await released;
      }, { maxWait: 10_000, timeout: 30_000 });
      await Promise.race([ready, done]);
      return { release, done };
    }

    /** True once a backend whose current statement matches `pattern` waits on a lock. */
    async function lockWaitSeen(pattern: string, timeoutMs = 4_000): Promise<boolean> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const result = await oauthTx.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE $1`,
          [pattern],
        );
        if ((result.rows[0]?.n ?? 0) > 0) return true;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return false;
    }

    const actorOf = (userId: string): GrantActor => ({ userId, correlationId: 'corr-hook-race', reason: 'user_request' });

    it('exchange locks the grant first: the revoke waits, then its cascade revokes the new credential', async () => {
      const membership = await seedUserTenantMembership(prisma, tracker);
      const pairing = await seedPendingPairing(membership);
      // Pause the exchange after its grant lock, at the users lock.
      const blocker = await holdRowLock(Prisma.sql`SELECT id FROM users WHERE id = ${membership.userId} FOR NO KEY UPDATE`);
      const exchange = codeOf(service.exchange({ pairingCode: pairing.pairingCode, verifier: pairing.verifier }));
      const waited1 = await lockWaitSeen('%FROM users WHERE id%FOR SHARE%');
      const revoke = grants.revoke(pairing.grantId, actorOf(membership.userId));
      const waited2 = await lockWaitSeen('%UPDATE oauth_grants g SET revoked_at%');
      blocker.release();
      await blocker.done;
      // Both lock waits were observed, so the interleaving was the intended one.
      expect([waited1, waited2]).toEqual([true, true]);

      await expect(exchange).resolves.toBe('resolved');
      await revoke;
      const credential = await prisma.hookCredential.findFirstOrThrow({ where: { pairing_id: pairing.id } });
      expect(credential.revoked_at).not.toBeNull();
      expect(credential.revoke_reason).toBe('grant_revoked');
      expect(await prisma.hookCredential.count({ where: { mcp_grant_id: pairing.grantId, revoked_at: null } })).toBe(0);
    });

    it('revoke locks the grant first: the exchange waits, re-reads a revoked grant and answers HOOK_PAIRING_INVALID', async () => {
      const membership = await seedUserTenantMembership(prisma, tracker);
      const pairing = await seedPendingPairing(membership);
      const existing = await seedCredential(prisma, { ...membership, grantId: pairing.grantId, createdAt: new Date(NOW.getTime() - DAY) });
      // Pause the revoke after its grant UPDATE, at its hook_credentials cascade.
      const blocker = await holdRowLock(Prisma.sql`SELECT id FROM hook_credentials WHERE id = ${existing} FOR UPDATE`);
      const revoke = grants.revoke(pairing.grantId, actorOf(membership.userId));
      const waited1 = await lockWaitSeen('%UPDATE hook_credentials%grant_revoked%');
      const exchange = codeOf(service.exchange({ pairingCode: pairing.pairingCode, verifier: pairing.verifier }));
      const waited2 = await lockWaitSeen('%FROM oauth_grants g%FOR SHARE OF g%');
      blocker.release();
      await blocker.done;
      // Both lock waits were observed, so the interleaving was the intended one.
      expect([waited1, waited2]).toEqual([true, true]);

      await revoke;
      await expect(exchange).resolves.toBe('HOOK_PAIRING_INVALID');
      expect((await prisma.hookPairing.findUniqueOrThrow({ where: { id: pairing.id } })).consumed_at).toBeNull();
      expect(await prisma.hookCredential.count({ where: { pairing_id: pairing.id } })).toBe(0);
      expect(await prisma.hookCredential.count({ where: { mcp_grant_id: pairing.grantId, revoked_at: null } })).toBe(0);
    });

    it('exchange locks the user first: the deletion waits, then revokes the new credential (user_deleted)', async () => {
      const membership = await seedUserTenantMembership(prisma, tracker);
      const pairing = await seedPendingPairing(membership);
      // Pause the exchange after its users lock, at the membership lock.
      const blocker = await holdRowLock(
        Prisma.sql`SELECT id FROM tenant_users WHERE tenant_id = ${membership.tenantId} AND user_id = ${membership.userId} FOR UPDATE`,
      );
      const exchange = codeOf(service.exchange({ pairingCode: pairing.pairingCode, verifier: pairing.verifier }));
      const waited1 = await lockWaitSeen('%FROM tenant_users WHERE tenant_id%FOR UPDATE%');
      const deletion = users.deleteInTenant(membership.tenantId, membership.userId);
      // ALY-214 D-01: the deletion now takes the user row lock (SELECT ... FOR UPDATE) as its first statement
      const waited2 = await lockWaitSeen('%FROM users WHERE id%FOR UPDATE%');
      blocker.release();
      await blocker.done;
      // Both lock waits were observed, so the interleaving was the intended one.
      expect([waited1, waited2]).toEqual([true, true]);

      await expect(exchange).resolves.toBe('resolved');
      await deletion;
      const credential = await prisma.hookCredential.findFirstOrThrow({ where: { pairing_id: pairing.id } });
      expect(credential.revoked_at).not.toBeNull();
      expect(credential.revoke_reason).toBe('user_deleted');
    });

    it('deletion locks the user first: the exchange waits, re-reads a deleted user and answers USER_INACTIVE', async () => {
      const membership = await seedUserTenantMembership(prisma, tracker);
      const pairing = await seedPendingPairing(membership);
      // Pause the deletion after its users UPDATE, at its membership UPDATE.
      const blocker = await holdRowLock(
        Prisma.sql`SELECT id FROM tenant_users WHERE tenant_id = ${membership.tenantId} AND user_id = ${membership.userId} FOR UPDATE`,
      );
      const deletion = users.deleteInTenant(membership.tenantId, membership.userId);
      const waited1 = await lockWaitSeen('%UPDATE %"tenant_users" SET%');
      const exchange = codeOf(service.exchange({ pairingCode: pairing.pairingCode, verifier: pairing.verifier }));
      const waited2 = await lockWaitSeen('%FROM users WHERE id%FOR SHARE%');
      blocker.release();
      await blocker.done;
      // Both lock waits were observed, so the interleaving was the intended one.
      expect([waited1, waited2]).toEqual([true, true]);

      await deletion;
      await expect(exchange).resolves.toBe('USER_INACTIVE');
      expect((await prisma.hookPairing.findUniqueOrThrow({ where: { id: pairing.id } })).consumed_at).toBeNull();
      expect(await prisma.hookCredential.count({ where: { pairing_id: pairing.id } })).toBe(0);
    });
  });

  describe('HookCredentialGuard read and the preferences route (ALY-193.4)', () => {
    let guard: HookCredentialGuard;
    let controller: MemoriesController;

    beforeAll(() => {
      guard = new HookCredentialGuard(new HookCredentialAuthService(new HookCredentialAuthRepository(prisma), { now: () => new Date(NOW) }));
      // Only getPreferences runs: the service needs only the repository for it.
      const memories = new MemoriesService(new MemoriesRepository(prisma), {} as never, {} as never, {} as never);
      controller = new MemoriesController(memories, {} as never, {} as never, {} as never, {} as never, {} as never);
    });

    afterEach(async () => {
      await cleanupHookMemories(prisma, tracker);
    });

    /** Runs the global guard on GET /api/memories/preferences, then the real handler when a principal is set. */
    async function callPreferences(token: string): Promise<{ code?: string; items?: Array<{ content: string }> }> {
      const authorization = `Bearer ${token}`;
      const req = { method: 'GET', headers: { authorization }, rawHeaders: ['Authorization', authorization], query: {} } as unknown as HookRequest;
      const context = {
        switchToHttp: () => ({ getRequest: () => req }),
        getClass: () => MemoriesController,
        getHandler: () => MemoriesController.prototype.getPreferences,
      } as unknown as ExecutionContext;
      await guard.canActivate(context);
      if (req.hookRefusal) return { code: (req.hookRefusal.error.getResponse() as { code: string }).code };
      if (!req.hookPrincipal) throw new Error('neither principal nor refusal');
      const briefing = await controller.getPreferences(req);
      return { items: briefing.items.map((item) => ({ content: item.content })) };
    }

    async function credentialOf(membership: { userId: string; tenantId: string }, clientKind?: string) {
      const grantId = await seedGrant(prisma, tracker, {
        userId: membership.userId,
        tenantId: membership.tenantId,
        createdAt: new Date(NOW.getTime() - DAY),
        expiresAt: new Date(NOW.getTime() + 30 * DAY),
      });
      return seedCredentialWithToken(prisma, { ...membership, grantId, clientKind, createdAt: new Date(NOW.getTime() - DAY) });
    }

    it.each(['claude-code', 'codex', 'opencode'])('accepts a %s credential on exactly the hook routes and refuses it on every other registered one (ALY-351 AC-03, BR-02)', async (clientKind) => {
      const { userId, tenantId } = await seedUserTenantMembership(prisma, tracker);
      const { id, token } = await credentialOf({ userId, tenantId }, clientKind);
      const authorization = `Bearer ${token}`;
      const accepted: string[] = [];
      const unexpected: string[] = [];
      let refused = 0;
      for (const ctrl of collectControllers(AppModule)) {
        for (const { fn } of handlersOf(ctrl)) {
          const at = { getClass: () => ctrl, getHandler: () => fn };
          const route = registeredRouteFor(at as unknown as ExecutionContext);
          if (!route) continue;
          const key = `${route.method} ${route.route}`;
          const req = { method: route.method, headers: { authorization }, rawHeaders: ['Authorization', authorization], query: {} } as unknown as HookRequest;
          const code = await codeOf(guard.canActivate({ ...at, switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext));
          if (code === 'HOOK_CREDENTIAL_ROUTE_FORBIDDEN') refused += 1;
          else if (code === 'resolved' && req.hookPrincipal?.credentialId === id) {
            accepted.push(key);
            expect(req.user).toMatchObject({ userId, tenantId, scopes: ['memories:preferences:read', 'agent_runs:write'], principal: 'hook' });
          } else unexpected.push(`${key}: ${code}`);
        }
      }
      expect(unexpected).toEqual([]);
      expect(accepted.sort()).toEqual(Object.keys(HOOK_CREDENTIAL_ROUTES).sort());
      expect(refused).toBeGreaterThan(100);
    });

    it('refuses a tenant-A credential whose membership in A is inactive, though the user is active in B, and never serves B (AC-10, D-13)', async () => {
      const inA = await seedUserTenantMembership(prisma, tracker, { membershipStatus: 'inactive' });
      const inB = await seedUserTenantMembership(prisma, tracker, { userId: inA.userId });
      await seedPinnedPreference(prisma, { userId: inA.userId, tenantId: inB.tenantId, content: 'preference of B' });
      const { token } = await credentialOf(inA);

      await expect(callPreferences(token)).resolves.toEqual({ code: 'MEMBERSHIP_INACTIVE' });

      await prisma.tenantUser.updateMany({ where: { tenant_id: inA.tenantId, user_id: inA.userId }, data: { status: 'active' } });
      await expect(callPreferences(token)).resolves.toEqual({ items: [] });
    });

    it.each([
      ['user inactive', 'USER_INACTIVE'],
      ['tenant suspended', 'TENANT_INACTIVE'],
    ] as const)('refuses on the next request when the %s, and serves again after reactivation (AC-10)', async (label, code) => {
      const membership = await seedUserTenantMembership(prisma, tracker);
      await seedPinnedPreference(prisma, { userId: membership.userId, tenantId: membership.tenantId, content: 'mine' });
      const { token } = await credentialOf(membership);
      await expect(callPreferences(token)).resolves.toEqual({ items: [{ content: 'mine' }] });

      if (label === 'user inactive') await prisma.user.update({ where: { id: membership.userId }, data: { status: 'inactive' } });
      else await prisma.tenant.update({ where: { id: membership.tenantId }, data: { status: 'suspended' } });
      await expect(callPreferences(token)).resolves.toEqual({ code });

      await prisma.user.update({ where: { id: membership.userId }, data: { status: 'active' } });
      await prisma.tenant.update({ where: { id: membership.tenantId }, data: { status: 'active' } });
      await expect(callPreferences(token)).resolves.toEqual({ items: [{ content: 'mine' }] });
    });

    it('returns only the credential user\'s pinned preferences of the credential tenant (AC-13)', async () => {
      const inA = await seedUserTenantMembership(prisma, tracker);
      const inB = await seedUserTenantMembership(prisma, tracker, { userId: inA.userId });
      const otherInA = await seedUserTenantMembership(prisma, tracker);
      await prisma.tenantUser.create({
        data: { tenant_id: inA.tenantId, user_id: otherInA.userId, email: otherInA.email, name: 'Other', status: 'active' },
      });
      await seedPinnedPreference(prisma, { userId: inA.userId, tenantId: inA.tenantId, content: 'mine in A' });
      await seedPinnedPreference(prisma, { userId: inA.userId, tenantId: inB.tenantId, content: 'mine in B' });
      await seedPinnedPreference(prisma, { userId: otherInA.userId, tenantId: inA.tenantId, content: 'other user in A' });
      const { token: tokenA } = await credentialOf(inA);
      const { token: tokenB } = await credentialOf(inB);

      await expect(callPreferences(tokenA)).resolves.toEqual({ items: [{ content: 'mine in A' }] });
      await expect(callPreferences(tokenB)).resolves.toEqual({ items: [{ content: 'mine in B' }] });
    });
  });
});
