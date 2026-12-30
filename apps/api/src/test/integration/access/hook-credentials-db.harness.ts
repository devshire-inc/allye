import { randomBytes, randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { describeDb } from '../modules/projects/projects-db.harness.js';
import { HOOK_CREDENTIAL_SCOPES, sha256Hex } from '../../../access/hook-credentials/hook-token.js';

/**
 * Real-database seed helpers for the hook credential suites (ALY-193). They need the disposable CI database
 * (DATABASE_URL = OAUTH_DATABASE_URL, `prisma db push` schema); `describeDb` skips locally without it and fails
 * in CI without it. Every row gets an explicit id and created_at (no DB default on the hook tables). Secrets are
 * generated throwaway values; only their hashes are written.
 */
export { describeDb };

const PLAN_NAME = 'hook-credentials-db-test-plan';

export interface HookSeedTracker {
  userIds: Set<string>;
  tenantIds: Set<string>;
  grantIds: Set<string>;
}

export function createHookSeedTracker(): HookSeedTracker {
  return { userIds: new Set(), tenantIds: new Set(), grantIds: new Set() };
}

export interface SeededMembership {
  userId: string;
  tenantId: string;
  email: string;
  tenantName: string;
}

/**
 * A tenant with one membership. Pass `userId` to add a membership of an existing user in a new tenant.
 * Statuses default to active.
 */
export async function seedUserTenantMembership(
  prisma: PrismaClient,
  tracker: HookSeedTracker,
  options: {
    userId?: string;
    userStatus?: 'active' | 'inactive' | 'suspended' | 'invited' | 'deleted';
    membershipStatus?: 'active' | 'inactive' | 'suspended' | 'invited';
    tenantStatus?: 'active' | 'inactive' | 'suspended' | 'trial' | 'expired' | 'cancelled';
  } = {},
): Promise<SeededMembership> {
  const run = randomUUID().slice(0, 8);
  let userId = options.userId;
  let email: string;
  if (userId) {
    const existing = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true } });
    email = existing.email;
  } else {
    userId = randomUUID();
    email = `hook-${run}@example.invalid`;
    await prisma.user.create({
      data: { id: userId, email, name: `Hook ${run}`, type: 'enterprise', status: options.userStatus ?? 'active' },
    });
    tracker.userIds.add(userId);
  }
  const plan = await prisma.plan.upsert({ where: { name: PLAN_NAME }, update: {}, create: { name: PLAN_NAME, type: 'free' } });
  const tenantId = randomUUID();
  const tenantName = `Hook Org ${run}`;
  await prisma.tenant.create({
    data: { id: tenantId, user_id: userId, name: tenantName, type: 'enterprise', plan_id: plan.id, status: options.tenantStatus ?? 'active' },
  });
  tracker.tenantIds.add(tenantId);
  await prisma.tenantUser.create({
    data: { tenant_id: tenantId, user_id: userId, email, name: `Hook ${run}`, status: options.membershipStatus ?? 'active' },
  });
  return { userId, tenantId, email, tenantName };
}

/** An oauth_grants row (active by default: unrevoked, expiring in 30 days). */
export async function seedGrant(
  prisma: PrismaClient,
  tracker: HookSeedTracker,
  options: { userId: string; tenantId: string; clientId?: string; createdAt: Date; expiresAt: Date; revokedAt?: Date | null },
): Promise<string> {
  const id = `hook-grant-${randomUUID()}`;
  await prisma.oAuthGrant.create({
    data: {
      id,
      user_id: options.userId,
      tenant_id: options.tenantId,
      client_id: options.clientId ?? 'hook-test-client',
      resource: 'https://mcp.allye.test/mcp',
      scopes: ['memories:read'],
      created_at: options.createdAt,
      expires_at: options.expiresAt,
      revoked_at: options.revokedAt ?? null,
      // oauth_grants_revocation_check: a revoked grant carries a reason from the allowed set
      revoke_reason: options.revokedAt ? 'user_request' : null,
    },
  });
  tracker.grantIds.add(id);
  return id;
}

export interface SeededPairing {
  id: string;
  pairingCode: string;
  verifier: string;
}

/** A pending pairing; returns its throwaway code and verifier (only their hashes are stored). */
export async function seedPairing(
  prisma: PrismaClient,
  options: { userId: string; tenantId: string; grantId: string; createdAt: Date; expiresAt: Date; consumedAt?: Date | null; deviceName?: string; clientKind?: string },
): Promise<SeededPairing> {
  const id = randomUUID();
  const pairingCode = `alyp_${randomBytes(16).toString('hex')}`;
  const verifier = randomBytes(32).toString('hex');
  await prisma.hookPairing.create({
    data: {
      id,
      code_hash: sha256Hex(pairingCode),
      challenge: sha256Hex(verifier),
      user_id: options.userId,
      tenant_id: options.tenantId,
      mcp_grant_id: options.grantId,
      oauth_client_id: 'hook-test-client',
      oauth_client_name: 'Hook Test Client',
      device_name: options.deviceName ?? 'ci-device',
      client_kind: options.clientKind ?? 'claude-code',
      created_at: options.createdAt,
      expires_at: options.expiresAt,
      consumed_at: options.consumedAt ?? null,
    },
  });
  return { id, pairingCode, verifier };
}

/** An active credential (with its consumed pairing) of the user in the tenant. */
export async function seedCredential(
  prisma: PrismaClient,
  options: {
    userId: string;
    tenantId: string;
    grantId: string;
    createdAt: Date;
    lastUsedAt?: Date | null;
    expiresAt?: Date;
    absoluteExpiresAt?: Date;
    clientKind?: string;
  },
): Promise<string> {
  const pairing = await seedPairing(prisma, {
    userId: options.userId,
    tenantId: options.tenantId,
    grantId: options.grantId,
    createdAt: options.createdAt,
    expiresAt: new Date(options.createdAt.getTime() + 5 * 60_000),
    consumedAt: options.createdAt,
    clientKind: options.clientKind,
  });
  const id = randomUUID();
  await prisma.hookCredential.create({
    data: {
      id,
      user_id: options.userId,
      tenant_id: options.tenantId,
      mcp_grant_id: options.grantId,
      pairing_id: pairing.id,
      oauth_client_id: 'hook-test-client',
      oauth_client_name: 'Hook Test Client',
      device_name: 'ci-device',
      client_kind: options.clientKind ?? 'claude-code',
      scopes: [...HOOK_CREDENTIAL_SCOPES],
      token_hash: sha256Hex(`alyh_${randomBytes(32).toString('base64url')}`),
      created_at: options.createdAt,
      expires_at: options.expiresAt ?? new Date(options.createdAt.getTime() + 30 * 86_400_000),
      absolute_expires_at: options.absoluteExpiresAt ?? new Date(options.createdAt.getTime() + 90 * 86_400_000),
      last_used_at: options.lastUsedAt ?? null,
    },
  });
  return id;
}

/** Deletes every seeded row, hook rows first (Restrict foreign keys), then grants, memberships, tenants, users. */
export async function cleanupHookSeeds(prisma: PrismaClient, tracker: HookSeedTracker): Promise<void> {
  const userIds = [...tracker.userIds];
  const tenantIds = [...tracker.tenantIds];
  if (tenantIds.length > 0) await prisma.auditLog.deleteMany({ where: { tenant_id: { in: tenantIds } } });
  await prisma.hookCredential.deleteMany({ where: { OR: [{ user_id: { in: userIds } }, { tenant_id: { in: tenantIds } }] } });
  await prisma.hookPairing.deleteMany({ where: { OR: [{ user_id: { in: userIds } }, { tenant_id: { in: tenantIds } }] } });
  await prisma.oAuthGrant.deleteMany({ where: { id: { in: [...tracker.grantIds] } } });
  await prisma.tenantUser.deleteMany({ where: { tenant_id: { in: tenantIds } } });
  await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

/**
 * ALY-193.4: an active credential like seedCredential, returning its throwaway plaintext token too, so the guard
 * path can present it. Only the token's hash is written.
 */
export async function seedCredentialWithToken(
  prisma: PrismaClient,
  options: { userId: string; tenantId: string; grantId: string; createdAt: Date; expiresAt?: Date; absoluteExpiresAt?: Date; clientKind?: string },
): Promise<{ id: string; token: string }> {
  const pairing = await seedPairing(prisma, {
    userId: options.userId,
    tenantId: options.tenantId,
    grantId: options.grantId,
    createdAt: options.createdAt,
    expiresAt: new Date(options.createdAt.getTime() + 5 * 60_000),
    consumedAt: options.createdAt,
    clientKind: options.clientKind,
  });
  const id = randomUUID();
  const token = `alyh_${randomBytes(32).toString('base64url')}`;
  await prisma.hookCredential.create({
    data: {
      id,
      user_id: options.userId,
      tenant_id: options.tenantId,
      mcp_grant_id: options.grantId,
      pairing_id: pairing.id,
      oauth_client_id: 'hook-test-client',
      oauth_client_name: 'Hook Test Client',
      device_name: 'ci-device',
      client_kind: options.clientKind ?? 'claude-code',
      scopes: [...HOOK_CREDENTIAL_SCOPES],
      token_hash: sha256Hex(token),
      created_at: options.createdAt,
      expires_at: options.expiresAt ?? new Date(options.createdAt.getTime() + 30 * 86_400_000),
      absolute_expires_at: options.absoluteExpiresAt ?? new Date(options.createdAt.getTime() + 90 * 86_400_000),
      last_used_at: null,
    },
  });
  return { id, token };
}

/** ALY-193.4: a pinned preference memory of the user in the tenant (the rows the preferences briefing reads). */
export async function seedPinnedPreference(
  prisma: PrismaClient,
  options: { userId: string; tenantId: string; content: string },
): Promise<string> {
  const id = randomUUID();
  await prisma.memory.create({
    data: {
      id,
      user_id: options.userId,
      tenant_id: options.tenantId,
      title: null,
      content: options.content,
      tags: [],
      sector: 'preferences',
      scope: 'personal',
      pinned: true,
    },
  });
  return id;
}

/** ALY-193.4: deletes the seeded users' memories; run before cleanupHookSeeds (memories reference users). */
export async function cleanupHookMemories(prisma: PrismaClient, tracker: HookSeedTracker): Promise<void> {
  const userIds = [...tracker.userIds];
  if (userIds.length > 0) await prisma.memory.deleteMany({ where: { user_id: { in: userIds } } });
}
