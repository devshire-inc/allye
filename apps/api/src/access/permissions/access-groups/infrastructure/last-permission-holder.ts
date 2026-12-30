import { ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";

export const LAST_PERMISSION_HOLDER = "access_groups.last_permission_holder";

/** 409: the change would take these rights away from the tenant for good (ALY-300 AC-07, AC-08, AC-12). */
export class LastPermissionHolderException extends ConflictException {
  constructor(readonly permissions: string[]) {
    super({ code: LAST_PERMISSION_HOLDER, message: LAST_PERMISSION_HOLDER, details: { permissions } });
  }
}

/** The "module:action" rights the tenant's holders have: through active people, and through anyone who may come back. */
export interface Holders {
  active: ReadonlySet<string>;
  /** Active or deactivated people; invited and deleted accounts never count (ALY-305 D-08). */
  any: ReadonlySet<string>;
}

/** Which rights a change may not take away, given who held what before and after it. */
export type LostRights = (before: Holders, after: Holders) => string[];

/**
 * Permission changes, moves and removals (AC-07, AC-08, D-10), two separate conditions: a right with an active holder
 * keeps an active one, and a right held only by deactivated people keeps some holder.
 */
const lostForGood: LostRights = (before, after) =>
  [...before.any].filter((permission) => !(before.active.has(permission) ? after.active : after.any).has(permission)).sort();

const UNDOES_STATUS_CHANGE = "access_management:update";

/** A status change is undone through the same route, so only the right to use it must stay active (AC-12, D-09). */
export const lostTheWayBack: LostRights = (before, after) =>
  before.active.has(UNDOES_STATUS_CHANGE) && !after.active.has(UNDOES_STATUS_CHANGE) ? [UNDOES_STATUS_CHANGE] : [];

type HolderFilter = Pick<Prisma.TenantUserWhereInput, "status" | "user">;

const ACTIVE_HOLDER: HolderFilter = { status: "active", user: { status: "active" } };

/**
 * Active holders and everyone who may come back (ALY-305 D-08): deactivated by the membership (`suspended`), or,
 * before that, by the account (`inactive`, `suspended`). `inactive` memberships were removed.
 */
const ACTIVE_OR_DEACTIVATED_HOLDER: HolderFilter = {
  status: { in: ["active", "suspended"] },
  user: { status: { in: ["active", "inactive", "suspended"] } },
};

async function heldBy(tx: Prisma.TransactionClient, tenantId: string, holder: HolderFilter) {
  const rows = await tx.accessGroupPermission.findMany({
    where: {
      is_granted: true,
      group: {
        tenant_id: tenantId,
        tenant_users: { some: { user: { tenant_id: tenantId, ...holder } } },
      },
    },
    select: { module: true, action: true },
  });
  return new Set(rows.map((row) => `${row.module}:${row.action}`));
}

async function holders(tx: Prisma.TransactionClient, tenantId: string): Promise<Holders> {
  const active = await heldBy(tx, tenantId, ACTIVE_HOLDER);
  const any = await heldBy(tx, tenantId, ACTIVE_OR_DEACTIVATED_HOLDER);
  return { active, any };
}

/** One change of who holds what at a time in the tenant (AC-10); held until the transaction ends. */
export async function lockPermissionHolders(tx: Prisma.TransactionClient, tenantId: string): Promise<void> {
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`permission-holders:${tenantId}`}, 0))`);
}

/**
 * Runs `write` and refuses it when `lostRights` finds a right taken away (ALY-300 BR-04, D-06).
 * `tx` must be an interactive transaction and `write` must use it: the throw is what rolls the change back.
 * The tenant lock makes these changes run one at a time (AC-10), so it comes before the first read.
 * A caller that also locks a user row takes that lock first, always in this order.
 */
export async function keepingPermissionHolders<T>(
  tx: Prisma.TransactionClient,
  tenantId: string,
  write: () => Promise<T>,
  lostRights: LostRights = lostForGood,
): Promise<T> {
  await lockPermissionHolders(tx, tenantId);
  const before = await holders(tx, tenantId);
  const result = await write();
  const lost = lostRights(before, await holders(tx, tenantId));
  if (lost.length > 0) throw new LastPermissionHolderException(lost);
  return result;
}
