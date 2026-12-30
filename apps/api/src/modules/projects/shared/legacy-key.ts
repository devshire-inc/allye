import { Prisma } from "@prisma/client";
import { isUuid } from "./id-or-key.js";

/** Target of a legacy work item in `allye_ops.legacy_work_item_map` (Work Items → Projects migration). */
export type LegacyTargetType = "epic" | "spec" | "spec_section" | "task";

export interface LegacyTarget {
  target_type: LegacyTargetType;
  target_id: string;
  target_key: string;
}

type RawClient = Pick<Prisma.TransactionClient, "$queryRaw">;

const UNDEFINED_TABLE = "42P01";

/** True when Postgres reported that the map table does not exist (local DBs created with `db push`). */
function isMissingMapTable(error: unknown): boolean {
  const e = error as { code?: string; meta?: { code?: string }; message?: string };
  return (
    e?.meta?.code === UNDEFINED_TABLE ||
    e?.code === UNDEFINED_TABLE ||
    (typeof e?.message === "string" && e.message.includes(UNDEFINED_TABLE))
  );
}

/**
 * Resolves a legacy work-item key (e.g. "TEMA-15") of a migrated item to its new entity. Only keys
 * (never UUIDs) are looked up, and only after the normal key lookup missed. Returns null for unknown
 * keys, skipped items and databases without the map table.
 */
export async function findLegacyTarget(
  client: RawClient,
  tenantId: string,
  idOrKey: string,
  types: readonly LegacyTargetType[],
): Promise<LegacyTarget | null> {
  const key = (idOrKey ?? "").trim().toUpperCase();
  if (!key || isUuid(key) || !tenantId) return null;
  try {
    const rows = await client.$queryRaw<LegacyTarget[]>`
      SELECT target_type, target_id, target_key
        FROM allye_ops.legacy_work_item_map
       WHERE tenant_id = ${tenantId} AND legacy_key = ${key} AND target_id IS NOT NULL
       LIMIT 1`;
    const row = rows[0];
    return row && types.includes(row.target_type) ? row : null;
  } catch (error) {
    if (isMissingMapTable(error)) return null;
    throw error;
  }
}
