import type { Prisma, PrismaClient } from '@prisma/client';

/** Prisma client or interactive-transaction client. */
export type TenantLookupDb = PrismaClient | Prisma.TransactionClient;

/**
 * The single tenant-boundary lookup for team membership: a live team of the caller's tenant.
 * Returns null for a team of another tenant, a soft-deleted team and an unknown id alike, so
 * callers fail through one path (same body, same cost).
 */
export function findTeamInTenant(db: TenantLookupDb, tenantId: string, teamId: string) {
  return db.team.findFirst({
    where: { id: teamId, tenant_id: tenantId, deleted_at: null },
    select: { id: true },
  });
}

/** True when the user is a member of the tenant or has a pending invite to it (ALY-332 AC-14). */
export async function isMemberOrInvited(
  db: TenantLookupDb,
  tenantId: string,
  userId: string,
): Promise<boolean> {
  const row = await db.tenantUser.findFirst({
    where: { tenant_id: tenantId, user_id: userId, status: { in: ['active', 'invited'] } },
    select: { id: true },
  });
  return row !== null;
}
