import type { Prisma } from '@prisma/client';

/**
 * The local conditions of a signup that never verified its email (ALY-301 D-02, D-05): `inactive`, with an `active`
 * membership in an organization the account owns, and no other membership except invites of somebody else, open
 * (`invited`) or cancelled (`inactive`): those block nothing (ALY-332 AC-21). Any other `inactive` account was
 * deactivated by an admin. The GoTrue side (email not confirmed) is checked by the caller.
 * The same `where` serves the reads and the guarded write, so they cannot differ.
 */
export function pendingSignupWhere(userId: string): Prisma.UserWhereInput {
  const own: Prisma.TenantUserWhereInput = { status: 'active', tenant: { user_id: userId } };
  const inviteElsewhere: Prisma.TenantUserWhereInput = { status: { in: ['invited', 'inactive'] }, tenant: { user_id: { not: userId } } };
  return { id: userId, status: 'inactive', tenant_users: { some: own, every: { OR: [own, inviteElsewhere] } } };
}

/** Whether the local conditions hold now; `db` is the Prisma client or a transaction client. */
export async function meetsPendingSignupConditions(db: Pick<Prisma.TransactionClient, 'user'>, userId: string): Promise<boolean> {
  return !!(await db.user.findFirst({ where: pendingSignupWhere(userId), select: { id: true } }));
}
