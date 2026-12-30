import { HttpException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import { HookCredentialAuthService } from '../../../access/hook-credentials/hook-credential-auth.service.js';
import { HookCredentialsService } from '../../../access/hook-credentials/hook-credentials.service.js';
import { HookCredentialAuthRepository } from '../../../access/hook-credentials/infrastructure/hook-credential-auth.repository.js';
import { HookCredentialsRepository } from '../../../access/hook-credentials/infrastructure/hook-credentials.repository.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { DatabaseModule } from '../../../database/database.module.js';
import { PrismaService } from '../../../database/prisma.service.js';
import {
  cleanupHookSeeds,
  createHookSeedTracker,
  describeDb,
  seedCredential,
  seedCredentialWithToken,
  seedGrant,
  seedUserTenantMembership,
  type HookSeedTracker,
} from './hook-credentials-db.harness.js';

/**
 * ALY-193.6 Settings → Devices on real PostgreSQL (AC-15, AC-20 user revoke audit, BR-08, BR-09, D-06, D-22, D-26):
 * one user in tenants A and B (plus an inactive membership in C) and another user in A. The real
 * HookCredentialsService and HookCredentialsRepository; the real HookCredentialAuthService proves the revoked
 * credential gets 401 HOOK_CREDENTIAL_INVALID on the next request. The clock is pinned.
 * CI-only: skipped locally without OAUTH_DATABASE_URL, failed in CI without it; a skipped run is never evidence.
 */
interface HookCredentialsApplyModule {
  applyHookCredentials(): Promise<{ present: boolean; error?: string }>;
}

const MINUTE = 60_000;
const DAY = 86_400_000;
const NOW = new Date(Math.floor(Date.now() / 1000) * 1000);

describeDb('hook credential devices on PostgreSQL (ALY-193.6, CI-only)', () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let service: HookCredentialsService;
  let auth: HookCredentialAuthService;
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
    const clock = { now: () => new Date(NOW) };
    service = new HookCredentialsService(new HookCredentialsRepository(prisma), clock);
    auth = new HookCredentialAuthService(new HookCredentialAuthRepository(prisma), clock);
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

  const grantFor = (membership: { userId: string; tenantId: string }) =>
    seedGrant(prisma, tracker, {
      userId: membership.userId,
      tenantId: membership.tenantId,
      createdAt: new Date(NOW.getTime() - DAY),
      expiresAt: new Date(NOW.getTime() + 30 * DAY),
    });

  /** One user in A and B (inactive in C) with credentials in each, and another user in A. */
  async function seedWorld() {
    const a = await seedUserTenantMembership(prisma, tracker);
    const b = await seedUserTenantMembership(prisma, tracker, { userId: a.userId });
    const c = await seedUserTenantMembership(prisma, tracker, { userId: a.userId, membershipStatus: 'inactive' });
    const other = await seedUserTenantMembership(prisma, tracker);
    const [grantA, grantB, grantC, grantOther] = await Promise.all([grantFor(a), grantFor(b), grantFor(c), grantFor(other)]);

    const inA = await seedCredential(prisma, { userId: a.userId, tenantId: a.tenantId, grantId: grantA, createdAt: new Date(NOW.getTime() - 3 * DAY) });
    const inB = await seedCredentialWithToken(prisma, { userId: b.userId, tenantId: b.tenantId, grantId: grantB, createdAt: new Date(NOW.getTime() - DAY) });
    const revokedInA = await seedCredential(prisma, { userId: a.userId, tenantId: a.tenantId, grantId: grantA, createdAt: new Date(NOW.getTime() - 2 * DAY) });
    await prisma.hookCredential.update({ where: { id: revokedInA }, data: { revoked_at: new Date(NOW.getTime() - MINUTE), revoke_reason: 'limit' } });
    const expiredInB = await seedCredential(prisma, {
      userId: b.userId, tenantId: b.tenantId, grantId: grantB, createdAt: new Date(NOW.getTime() - 40 * DAY), expiresAt: NOW,
    });
    const absoluteExpiredInB = await seedCredential(prisma, {
      userId: b.userId, tenantId: b.tenantId, grantId: grantB, createdAt: new Date(NOW.getTime() - 89 * DAY),
      expiresAt: new Date(NOW.getTime() - 1), absoluteExpiresAt: new Date(NOW.getTime() - 1), // hook_credentials_expiry_order_check: expires_at <= absolute_expires_at
    });
    const inactiveInC = await seedCredential(prisma, { userId: c.userId, tenantId: c.tenantId, grantId: grantC, createdAt: new Date(NOW.getTime() - 2 * MINUTE) });
    const otherInA = await seedCredential(prisma, { userId: other.userId, tenantId: other.tenantId, grantId: grantOther, createdAt: new Date(NOW.getTime() - MINUTE) });
    return { a, b, c, other, inA, inB, revokedInA, expiredInB, absoluteExpiredInB, inactiveInC, otherInA };
  }

  const webSession = (userId: string, tenantId: string) => ({ userId, tenantId, principal: 'jwt' });

  const revokedAudits = (credentialId: string) =>
    prisma.auditLog.findMany({ where: { entity_id: credentialId, action: 'HOOK_CREDENTIAL_REVOKED' } });

  async function statusOf(promise: Promise<unknown>): Promise<number | 'resolved'> {
    try {
      await promise;
      return 'resolved';
    } catch (error) {
      if (error instanceof HttpException) return error.getStatus();
      throw error;
    }
  }

  it('lists the active credentials of every organization with an active membership, newest first, with names and no hash (AC-15, D-06)', async () => {
    const world = await seedWorld();

    const { items } = await service.list(webSession(world.a.userId, world.a.tenantId));

    expect(items.map((item) => item.id)).toEqual([world.inB.id, world.inA]);
    expect(items[0]).toEqual({
      id: world.inB.id,
      deviceName: 'ci-device',
      clientKind: 'claude-code',
      clientName: 'Hook Test Client',
      tenantId: world.b.tenantId,
      tenantName: world.b.tenantName,
      createdAt: new Date(NOW.getTime() - DAY),
      lastUsedAt: null,
      expiresAt: new Date(NOW.getTime() - DAY + 30 * DAY),
    });
    expect(items[1]).toMatchObject({ tenantId: world.a.tenantId, tenantName: world.a.tenantName });
    expect(JSON.stringify(items)).not.toMatch(/token|hash/i);
    // The same list from the other organization's session (the web app sends no X-Tenant-Id; D-22).
    await expect(service.list(webSession(world.a.userId, world.b.tenantId))).resolves.toEqual({ items });
  });

  it('revokes a tenant-B device from a tenant-A session with reason user and one audit in the transaction, after which it gets 401 HOOK_CREDENTIAL_INVALID (AC-15, AC-20)', async () => {
    const world = await seedWorld();
    await expect(auth.authenticate(world.inB.token, 'memories:preferences:read')).resolves.toHaveProperty('principal');

    await expect(service.revoke(webSession(world.a.userId, world.a.tenantId), world.inB.id)).resolves.toBeUndefined();

    const stored = await prisma.hookCredential.findUniqueOrThrow({ where: { id: world.inB.id } });
    expect({ revokedAt: stored.revoked_at, revokedBy: stored.revoked_by, reason: stored.revoke_reason }).toEqual({
      revokedAt: NOW, revokedBy: world.a.userId, reason: 'user',
    });
    const audits = await revokedAudits(world.inB.id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ tenant_id: world.b.tenantId, user_id: world.a.userId, entity: 'hook_credential', resource: 'hook_credentials' });
    expect(JSON.parse(audits[0].metadata as string)).toEqual({
      credentialId: world.inB.id, reason: 'user', actorUserId: world.a.userId, tenantId: world.b.tenantId, userId: world.a.userId,
    });
    expect(JSON.stringify(audits)).not.toContain(world.inB.token);

    const next = await auth.authenticate(world.inB.token, 'memories:preferences:read');
    expect(next.refusal?.reason).toBe('revoked');
    expect((next.refusal?.error.getResponse() as { code: string }).code).toBe('HOOK_CREDENTIAL_INVALID');
    expect(next.refusal?.error.getStatus()).toBe(401);
    const { items } = await service.list(webSession(world.a.userId, world.a.tenantId));
    expect(items.map((item) => item.id)).toEqual([world.inA]);
  });

  it('answers 404 to another user\'s id, an already revoked id and an unknown id, changing nothing and auditing nothing (AC-15)', async () => {
    const world = await seedWorld();
    const caller = webSession(world.a.userId, world.a.tenantId);

    for (const id of [world.otherInA, world.revokedInA, randomUUID()]) {
      await expect(service.revoke(caller, id)).rejects.toBeInstanceOf(NotFoundException);
    }

    const other = await prisma.hookCredential.findUniqueOrThrow({ where: { id: world.otherInA } });
    expect(other.revoked_at).toBeNull();
    const already = await prisma.hookCredential.findUniqueOrThrow({ where: { id: world.revokedInA } });
    expect({ reason: already.revoke_reason, by: already.revoked_by }).toEqual({ reason: 'limit', by: null });
    expect(await revokedAudits(world.otherInA)).toHaveLength(0);
    expect(await revokedAudits(world.revokedInA)).toHaveLength(0);
    // The other user still lists their device; the caller's revoke attempt never reached it.
    await expect(service.list(webSession(world.other.userId, world.other.tenantId))).resolves.toMatchObject({ items: [{ id: world.otherInA }] });
  });

  it('revokes exactly once under two concurrent revokes: one 204, one 404, one audit (AC-15, D-26)', async () => {
    const world = await seedWorld();
    const caller = webSession(world.a.userId, world.a.tenantId);

    const outcomes = await Promise.all([statusOf(service.revoke(caller, world.inA)), statusOf(service.revoke(caller, world.inA))]);

    expect(outcomes.sort()).toEqual([404, 'resolved'].sort());
    expect(await revokedAudits(world.inA)).toHaveLength(1);
  });
});
