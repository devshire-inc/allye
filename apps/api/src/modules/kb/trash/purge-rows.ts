import { Prisma } from "@prisma/client";
import type { PurgeContributorRegistry } from "../purge/purge-contributor.js";
import type { KbTrashRepository } from "./kb-trash.repository.js";

/**
 * The purge rules in ONE place (ALY-158 R5, D-06), shared by the retention sweeper (`purge.sweeper.ts`)
 * and the purge on demand (`purge-now.service.ts`). The caller holds the locks and owns the transaction.
 */

/** A short delete count: a row changed under the locks. The caller rolls the whole slice back. */
export class PurgeCountMismatch extends Error {
  readonly code = "KB_PURGE_COUNT_MISMATCH";
  constructor() {
    super("kb purge row count mismatch");
    this.name = "PurgeCountMismatch";
  }
}

/**
 * Deletes exactly `ids` in the caller's transaction: the transaction-local `kb.purge` flag, every
 * registered contributor in registration order with these ids, then the page rows in one statement.
 * Throws `PurgeCountMismatch` when fewer rows were deleted than asked.
 */
export async function purgeRows(
  repository: Pick<KbTrashRepository, "enablePurgeFlag" | "deletePages">,
  contributors: Pick<PurgeContributorRegistry, "list">,
  tx: Prisma.TransactionClient,
  args: { tenantId: string; spaceId: string; ids: string[]; trashedOnly: boolean },
): Promise<void> {
  // `kb.purge` lives in this transaction only (set_config(..., true)); never at session level.
  await repository.enablePurgeFlag(tx);
  for (const contributor of contributors.list()) {
    await contributor.purge(tx, args.ids);
  }
  const deleted = await repository.deletePages(tx, args);
  if (deleted !== args.ids.length) throw new PurgeCountMismatch();
}

/**
 * The `afterCommit` hooks of the contributors, after the purge committed. A failure never undoes the
 * purge: `onFailure` receives `AFTER_COMMIT_<code>` (a code, never a message or an id) and the next
 * contributor still runs.
 */
export async function runAfterCommit(
  contributors: Pick<PurgeContributorRegistry, "list">,
  ids: readonly string[],
  onFailure: (code: string) => void,
): Promise<void> {
  if (ids.length === 0) return;
  for (const contributor of contributors.list()) {
    if (!contributor.afterCommit) continue;
    try {
      await contributor.afterCommit(ids);
    } catch (error) {
      onFailure(`AFTER_COMMIT_${purgeErrorCode(error)}`);
    }
  }
}

/** The code of a purge failure for logs and outcomes: a Prisma meta code, an error code, or a fixed fallback. */
export function purgeErrorCode(error: unknown): string {
  const e = error as { code?: unknown; meta?: { code?: unknown } } | null;
  if (typeof e?.meta?.code === "string") return e.meta.code;
  return typeof e?.code === "string" ? e.code : "KB_PURGE_FAILED";
}
