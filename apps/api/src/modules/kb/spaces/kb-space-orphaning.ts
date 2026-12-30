import { Prisma } from "@prisma/client";
import { NOW_UTC } from "../versions/kb-time.js";

/**
 * Orphaning of a departed member's personal space(s) (BR-15, AC-57, D-127).
 *
 * A plain function of a Prisma transaction client, like `kb-space-provisioning.ts`, so the users
 * module calls it inside its own transaction without importing KbModule (no import cycle).
 *
 * Rules:
 *  - Set based and by (tenant_id, owner_user_id, kind = 'personal'), never by a single id: a duplicate
 *    personal space on a database without the partial unique indexes is orphaned as well.
 *  - Idempotent: only rows with `orphaned_at IS NULL` are matched and `COALESCE(orphaned_at, <UTC now>)`
 *    keeps the first orphaning moment. It never clears the
 *    column, and a database trigger refuses that change.
 *  - Touches nothing but `orphaned_at` (and `updated_at`): pages, versions and attachments are kept
 *    as they are, no sweeper deletes or alters content because of a departure (AC-57).
 *  - Tenant scoped: only the tenant the departure applies to.
 * Permanence (D-127, spec-conformant): removed OR deactivated in the tenant orphans for good.
 * Reactivation (status back to active, reactivateDeletedUser by e-mail, invite acceptance, same user id)
 * never reopens the space.
 * Returns the number of spaces NEWLY orphaned (already orphaned rows are not matched).
 */
export type KbOrphanClient = Pick<Prisma.TransactionClient, "$executeRaw">;

export async function orphanPersonalSpacesInTx(
  tx: KbOrphanClient,
  input: { tenantId: string; userId: string },
): Promise<number> {
  if (!input.tenantId || !input.userId) {
    throw new Error("orphanPersonalSpacesInTx requires tenantId and userId");
  }
  return tx.$executeRaw(Prisma.sql`
    UPDATE "kb_spaces"
       SET orphaned_at = COALESCE(orphaned_at, ${NOW_UTC}), updated_at = ${NOW_UTC}
     WHERE tenant_id = ${input.tenantId}
       AND owner_user_id = ${input.userId}
       AND orphaned_at IS NULL
       AND kind = 'personal'::"KbSpaceKind"`);
}
