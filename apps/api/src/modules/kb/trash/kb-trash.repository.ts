import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { KB_LIMITS } from "../limits/kb-limits.js";
import type { KbPagesDb } from "../pages/kb-pages.repository.js";
import { NOW_UTC } from "../versions/kb-time.js";

/**
 * Data access of the trash, restore and purge (ALY-42.10): raw SQL only, every query tenant scoped,
 * every value a bound parameter, no business rule. The callers hold the locks documented in
 * `trash.service.ts` and `purge.sweeper.ts`.
 *
 * Subtree walks are bounded by `KB_LIMITS.ancestorWalk` (64), the same bound as the database cycle
 * trigger, not by the configurable depth cap, so a raised cap never leaves a descendant out.
 */

/** A page row locked `FOR NO KEY UPDATE` with the facts delete and restore decide on. */
export interface LockedTrashPage {
  id: string;
  spaceId: string;
  parentId: string | null;
  position: string;
  title: string;
  contentMd: string;
  version: number;
  revision: number;
  updatedAt: Date;
  deletedAt: Date | null;
  deleteBatchId: string | null;
}

export interface TrashRootRow {
  id: string;
  shortId: string;
  parentId: string | null;
  title: string;
  deletedAt: Date;
  deletedBy: string;
  deleteBatchId: string;
}

export interface HookPageRow {
  id: string;
  title: string;
  contentMd: string;
  version: number;
  revision: number;
}

export interface PurgeRoot {
  id: string;
  tenantId: string;
  spaceId: string;
}

export interface PurgeSpace {
  id: string;
  tenantId: string;
}

/** The bounded wait of every lock of a purge transaction (the sweeper never queues behind a writer). */
export const PURGE_LOCK_TIMEOUT = "2s";

@Injectable()
export class KbTrashRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The non-transactional client for reads outside a write transaction. */
  get client(): KbPagesDb {
    return this.prisma;
  }

  // ---------------------------------------------------------------------------------------------
  // locks
  // ---------------------------------------------------------------------------------------------

  /** Blocking transaction lock of one page (restore). Same key as `tryLockPage`. */
  async lockPage(tx: KbPagesDb, pageId: string): Promise<void> {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${pageLockKey(pageId)}::text, 0))`);
  }

  /** Non-blocking per-page lock of the purge: false when a restore (or another purge) holds it. */
  async tryLockPage(tx: KbPagesDb, pageId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ acquired: boolean }>>(Prisma.sql`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${pageLockKey(pageId)}::text, 0)) AS acquired`);
    return rows[0]?.acquired === true;
  }

  /** Same key as `KbPagesRepository.lockSpaceTree`, non-blocking: a running tree write wins over the purge. */
  async tryLockSpaceTree(tx: KbPagesDb, spaceId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ acquired: boolean }>>(Prisma.sql`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${spaceId}, 0)) AS acquired`);
    return rows[0]?.acquired === true;
  }

  async setLockTimeout(tx: KbPagesDb, value: string): Promise<void> {
    await tx.$executeRaw(Prisma.sql`SELECT set_config('lock_timeout', ${value}, true)`);
  }

  /**
   * The guards of `kb_page_versions` (delete) and `kb_spaces` (delete) accept the purge only with this
   * transaction-local flag. `set_config(..., true)` is `SET LOCAL`: it dies with the purge transaction
   * and never reaches the pooled connection's later requests.
   */
  async enablePurgeFlag(tx: KbPagesDb): Promise<void> {
    await tx.$executeRaw(Prisma.sql`SELECT set_config('kb.purge', 'on', true)`);
  }

  // ---------------------------------------------------------------------------------------------
  // delete and restore
  // ---------------------------------------------------------------------------------------------

  /** Second lock of a delete or restore (after the space-tree lock): the page row, with its trash state. */
  async lockPageRow(tx: KbPagesDb, tenantId: string, pageId: string): Promise<LockedTrashPage | null> {
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        space_id: string;
        parent_id: string | null;
        position: string;
        title: string;
        content_md: string;
        version: number;
        revision: number;
        updated_at: Date;
        deleted_at: Date | null;
        delete_batch_id: string | null;
      }>
    >(Prisma.sql`
      SELECT id, space_id, parent_id, position, title, content_md, version, revision, updated_at, deleted_at,
             delete_batch_id
        FROM kb_pages WHERE tenant_id = ${tenantId} AND id = ${pageId} FOR NO KEY UPDATE`);
    const r = rows[0];
    return r
      ? {
          id: r.id,
          spaceId: r.space_id,
          parentId: r.parent_id,
          position: r.position,
          title: r.title,
          contentMd: r.content_md,
          version: r.version,
          revision: r.revision,
          updatedAt: r.updated_at,
          deletedAt: r.deleted_at,
          deleteBatchId: r.delete_batch_id,
        }
      : null;
  }

  /**
   * ONE set-based statement (AC-22): the live subtree of the page, depth bounded at 64, takes the
   * same `deleted_at`, `deleted_by` and `delete_batch_id`. The timestamp is read ONCE: `clock_timestamp()`
   * is volatile and would give every row its own value when written inline, so it is taken in a
   * one-row CTE and read back as an uncorrelated scalar subquery (an InitPlan, evaluated once).
   * Only live rows are stamped, so a child trashed earlier keeps its own batch. `updated_at` is
   * untouched (a delete is not an edit). Returns the number of pages trashed.
   *
   * The same UPDATE marks the rows it trashes for reindexing (ALY-54 AC-05): `index_dirty_at` takes the
   * statement's UTC stamp and `index_attempts` goes back to 0, so the reindex sweeper deletes the chunks
   * of every trashed page once it selects them. The selection ranks a tenant's live dirty pages before
   * its trashed ones (`KbChunksRepository.listCandidates`), so a large trash drains in the ticks
   * where the tenant has fewer than `perTenant` live dirty pages and never delays later saves (search
   * already hides trashed pages meanwhile). Done here, not by a save-hooks helper: `markSubtreeDirty`
   * walks live rows only and would miss the rows once they are trashed.
   *
   * Consequences, accepted with AC-05: a restore AFTER the sweep removed the chunks re-inserts them and,
   * with embeddings on, re-embeds every restored page within the tenant's daily embedding budget (a
   * restore before the sweep keeps the chunks and costs nothing). No backfill: pages trashed before this
   * change keep their chunks until the purge removes them with the page (storage only; search reads live
   * rows).
   */
  async softDeleteSubtree(
    tx: KbPagesDb,
    args: { tenantId: string; spaceId: string; rootId: string; actorId: string; batchId: string },
  ): Promise<number> {
    const { tenantId, spaceId, rootId, actorId, batchId } = args;
    return tx.$executeRaw(Prisma.sql`
      WITH RECURSIVE stamp(ts) AS (
        SELECT ${NOW_UTC}
      ),
      subtree(id, lvl) AS (
        SELECT p.id, 1 FROM kb_pages p
         WHERE p.tenant_id = ${tenantId} AND p.space_id = ${spaceId} AND p.id = ${rootId} AND p.deleted_at IS NULL
        UNION ALL
        SELECT c.id, s.lvl + 1
          FROM kb_pages c JOIN subtree s ON c.parent_id = s.id
         WHERE c.tenant_id = ${tenantId} AND c.space_id = ${spaceId} AND c.deleted_at IS NULL
           AND s.lvl < ${KB_LIMITS.ancestorWalk}
      )
      UPDATE kb_pages
         SET deleted_at = (SELECT ts FROM stamp), deleted_by = ${actorId}, delete_batch_id = ${batchId},
             index_dirty_at = (SELECT ts FROM stamp), index_attempts = 0
       WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} AND deleted_at IS NULL
         AND id IN (SELECT id FROM subtree)`);
  }

  /**
   * The pages a restore brings back: the page and, below it, only rows trashed by the SAME delete
   * batch, walked through rows of that batch (a child trashed separately is a different batch and so
   * is everything under it). `lvl` is 1 for the page itself; the max is the restored subtree height.
   */
  async collectBatch(
    tx: KbPagesDb,
    args: { tenantId: string; spaceId: string; rootId: string; batchId: string },
  ): Promise<Array<{ id: string; lvl: number }>> {
    const { tenantId, spaceId, rootId, batchId } = args;
    return tx.$queryRaw<Array<{ id: string; lvl: number }>>(Prisma.sql`
      WITH RECURSIVE batch(id, lvl) AS (
        SELECT p.id, 1 FROM kb_pages p
         WHERE p.tenant_id = ${tenantId} AND p.space_id = ${spaceId} AND p.id = ${rootId}
        UNION ALL
        SELECT c.id, b.lvl + 1
          FROM kb_pages c JOIN batch b ON c.parent_id = b.id
         WHERE c.tenant_id = ${tenantId} AND c.space_id = ${spaceId}
           AND c.deleted_at IS NOT NULL AND c.delete_batch_id = ${batchId}
           AND b.lvl < ${KB_LIMITS.ancestorWalk}
      )
      SELECT id, lvl::int AS lvl FROM batch ORDER BY lvl, id`);
  }

  /** Is a position held by a live sibling under the parent (`null` parent: the space root)? */
  async positionTaken(
    tx: KbPagesDb,
    args: { tenantId: string; spaceId: string; parentId: string | null; position: string },
  ): Promise<boolean> {
    const { tenantId, spaceId, parentId, position } = args;
    const parent = parentId === null ? Prisma.sql`parent_id IS NULL` : Prisma.sql`parent_id = ${parentId}`;
    const rows = await tx.$queryRaw<Array<{ one: number }>>(Prisma.sql`
      SELECT 1 AS one FROM kb_pages
       WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} AND ${parent} AND deleted_at IS NULL
         AND position = ${position}::text
       LIMIT 1`);
    return rows.length > 0;
  }

  /**
   * Un-trashes the restored page itself and sets its parent and position in the same statement (the
   * partial unique index sees the final key once). A unique violation here is a race the caller retries.
   */
  async restoreRoot(
    tx: KbPagesDb,
    args: { tenantId: string; spaceId: string; pageId: string; parentId: string | null; position: string },
  ): Promise<boolean> {
    const { tenantId, spaceId, pageId, parentId, position } = args;
    const n = await tx.$executeRaw(Prisma.sql`
      UPDATE kb_pages
         SET deleted_at = NULL, deleted_by = NULL, delete_batch_id = NULL, parent_id = ${parentId}, position = ${position}
       WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} AND id = ${pageId} AND deleted_at IS NOT NULL`);
    return n === 1;
  }

  /** Descendants of the batch: they keep their parent and position (their siblings were trashed with them). */
  async restoreDescendants(
    tx: KbPagesDb,
    args: { tenantId: string; spaceId: string; ids: readonly string[]; batchId: string },
  ): Promise<number> {
    const { tenantId, spaceId, ids, batchId } = args;
    if (ids.length === 0) return 0;
    return tx.$executeRaw(Prisma.sql`
      UPDATE kb_pages
         SET deleted_at = NULL, deleted_by = NULL, delete_batch_id = NULL
       WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} AND id = ANY(${[...ids]}::text[])
         AND deleted_at IS NOT NULL AND delete_batch_id = ${batchId}`);
  }

  /** Content for the save-hook events of a restore, one bounded chunk of ids at a time. */
  async loadForHooks(tx: KbPagesDb, tenantId: string, ids: readonly string[]): Promise<HookPageRow[]> {
    if (ids.length === 0) return [];
    const rows = await tx.$queryRaw<
      Array<{ id: string; title: string; content_md: string; version: number; revision: number }>
    >(Prisma.sql`
      SELECT id, title, content_md, version, revision FROM kb_pages
       WHERE tenant_id = ${tenantId} AND id = ANY(${[...ids]}::text[]) ORDER BY id`);
    return rows.map((r) => ({ id: r.id, title: r.title, contentMd: r.content_md, version: r.version, revision: r.revision }));
  }

  /**
   * Roots of the trash of a space, newest first: trashed pages whose parent is not trashed in the same
   * batch (restoring a root brings its batch back; pages below it are not listed on their own). No
   * content column. Bounded by `limit`.
   */
  async listTrashRoots(db: KbPagesDb, args: { tenantId: string; spaceId: string; limit: number }): Promise<TrashRootRow[]> {
    const { tenantId, spaceId, limit } = args;
    const rows = await db.$queryRaw<
      Array<{
        id: string;
        short_id: string;
        parent_id: string | null;
        title: string;
        deleted_at: Date;
        deleted_by: string | null;
        delete_batch_id: string | null;
      }>
    >(Prisma.sql`
      SELECT p.id, p.short_id, p.parent_id, p.title, p.deleted_at, p.deleted_by, p.delete_batch_id
        FROM kb_pages p
       WHERE p.tenant_id = ${tenantId} AND p.space_id = ${spaceId} AND p.deleted_at IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM kb_pages q
            WHERE q.tenant_id = p.tenant_id AND q.id = p.parent_id AND q.deleted_at IS NOT NULL
              AND q.delete_batch_id IS NOT DISTINCT FROM p.delete_batch_id)
       ORDER BY p.deleted_at DESC, p.id
       LIMIT ${limit}`);
    return rows.map((r) => ({
      id: r.id,
      shortId: r.short_id,
      parentId: r.parent_id,
      title: r.title,
      deletedAt: r.deleted_at,
      deletedBy: r.deleted_by ?? "",
      deleteBatchId: r.delete_batch_id ?? "",
    }));
  }

  // ---------------------------------------------------------------------------------------------
  // purge
  // ---------------------------------------------------------------------------------------------

  /**
   * Purge on demand (ALY-158): is the page a root of the trash list for this batch? The predicate of
   * `listTrashRoots` on ONE row: trashed with `batchId`, and no trashed parent of the same batch.
   */
  async isBatchRoot(tx: KbPagesDb, args: { tenantId: string; spaceId: string; pageId: string; batchId: string }): Promise<boolean> {
    const { tenantId, spaceId, pageId, batchId } = args;
    const rows = await tx.$queryRaw<Array<{ one: number }>>(Prisma.sql`
      SELECT 1 AS one FROM kb_pages p
       WHERE p.tenant_id = ${tenantId} AND p.space_id = ${spaceId} AND p.id = ${pageId}
         AND p.deleted_at IS NOT NULL AND p.delete_batch_id = ${batchId}
         AND NOT EXISTS (
           SELECT 1 FROM kb_pages q
            WHERE q.tenant_id = p.tenant_id AND q.id = p.parent_id AND q.deleted_at IS NOT NULL
              AND q.delete_batch_id IS NOT DISTINCT FROM p.delete_batch_id)`);
    return rows.length > 0;
  }

  /**
   * Purge on demand (ALY-158 BR-05): one slice of a delete batch, at most `limit` rows, DEEPEST FIRST
   * (`lvl DESC, id`), so the root (lvl 1) comes only in the slice that ends the batch. The walk is the
   * one of `collectBatch` (trashed rows of the same batch only), so the slice is closed under the batch
   * descendants of its rows; trashed rows of other batches below them are the caller's to re-parent.
   */
  async collectBatchSlice(
    tx: KbPagesDb,
    args: { tenantId: string; spaceId: string; rootId: string; batchId: string; limit: number },
  ): Promise<Array<{ id: string; lvl: number }>> {
    const { tenantId, spaceId, rootId, batchId, limit } = args;
    return tx.$queryRaw<Array<{ id: string; lvl: number }>>(Prisma.sql`
      WITH RECURSIVE batch(id, lvl) AS (
        SELECT p.id, 1 FROM kb_pages p
         WHERE p.tenant_id = ${tenantId} AND p.space_id = ${spaceId} AND p.id = ${rootId}
        UNION ALL
        SELECT c.id, b.lvl + 1
          FROM kb_pages c JOIN batch b ON c.parent_id = b.id
         WHERE c.tenant_id = ${tenantId} AND c.space_id = ${spaceId}
           AND c.deleted_at IS NOT NULL AND c.delete_batch_id = ${batchId}
           AND b.lvl < ${KB_LIMITS.ancestorWalk}
      )
      SELECT id, lvl::int AS lvl FROM batch ORDER BY lvl DESC, id LIMIT ${limit}`);
  }

  /**
   * Purge on demand (ALY-158 BR-01, D-09): trashed children of ANOTHER batch whose parent is about to be
   * purged move to `newParentId` (the purged root's parent; `null` is the space root) and stay in the
   * trash as their own roots. Runs BEFORE the page delete: the parent key is NO ACTION. Live rows are
   * never touched. Returns the number of rows moved.
   */
  async reparentOtherBatchChildren(
    tx: KbPagesDb,
    args: { tenantId: string; spaceId: string; batchId: string; parentIds: readonly string[]; newParentId: string | null },
  ): Promise<number> {
    const { tenantId, spaceId, batchId, parentIds, newParentId } = args;
    if (parentIds.length === 0) return 0;
    return tx.$executeRaw(Prisma.sql`
      UPDATE kb_pages SET parent_id = ${newParentId}
       WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} AND parent_id = ANY(${[...parentIds]}::text[])
         AND deleted_at IS NOT NULL AND delete_batch_id IS DISTINCT FROM ${batchId}`);
  }

  /**
   * The oldest expired trashed page that is the TOP of its expired part of the tree (its parent is
   * not trashed and expired as well), not in `skip`. Global read; everything after it is scoped by
   * the returned tenant. A child trashed before its parent expires on its own and is purged with
   * its own subtree.
   */
  async nextExpiredRoot(
    tx: KbPagesDb,
    args: { retentionDays: number; skip: readonly string[]; skipSpaces?: readonly string[]; tenantIds?: readonly string[] },
  ): Promise<PurgeRoot | null> {
    const cutoff = cutoffSql(args.retentionDays);
    // Optional clauses: absent in production (global pick); a test scope or a per-tick space skip adds them.
    const scope = args.tenantIds ? Prisma.sql`AND p.tenant_id = ANY(${[...args.tenantIds]}::text[])` : Prisma.sql``;
    const spaces =
      args.skipSpaces && args.skipSpaces.length > 0
        ? Prisma.sql`AND p.space_id <> ALL(${[...args.skipSpaces]}::text[])`
        : Prisma.sql``;
    const rows = await tx.$queryRaw<Array<{ id: string; tenant_id: string; space_id: string }>>(Prisma.sql`
      SELECT p.id, p.tenant_id, p.space_id FROM kb_pages p
       WHERE p.deleted_at IS NOT NULL AND p.deleted_at <= ${cutoff}
         AND p.id <> ALL(${[...args.skip]}::text[])
         ${scope}
         ${spaces}
         AND NOT EXISTS (
           SELECT 1 FROM kb_pages q
            WHERE q.tenant_id = p.tenant_id AND q.id = p.parent_id
              AND q.deleted_at IS NOT NULL AND q.deleted_at <= ${cutoff})
       ORDER BY p.deleted_at, p.id
       LIMIT 1`);
    const r = rows[0];
    return r ? { id: r.id, tenantId: r.tenant_id, spaceId: r.space_id } : null;
  }

  /** Re-read under the locks: still trashed and still expired (a restore that committed first wins). */
  async isExpiredTrashed(tx: KbPagesDb, args: { tenantId: string; pageId: string; retentionDays: number }): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ one: number }>>(Prisma.sql`
      SELECT 1 AS one FROM kb_pages
       WHERE tenant_id = ${args.tenantId} AND id = ${args.pageId}
         AND deleted_at IS NOT NULL AND deleted_at <= ${cutoffSql(args.retentionDays)}`);
    return rows.length > 0;
  }

  /**
   * At most `limit` pages of the subtree rooted at `rootId`, DEEPEST FIRST. The slice is closed under
   * descendants (every row deeper than the cut level is in it), so deleting it in one statement never
   * leaves a child pointing at a deleted parent; the next call takes what is left.
   */
  async collectSubtreeSlice(
    tx: KbPagesDb,
    args: { tenantId: string; spaceId: string; rootId: string; limit: number },
  ): Promise<string[]> {
    const { tenantId, spaceId, rootId, limit } = args;
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      WITH RECURSIVE sub(id, lvl) AS (
        SELECT p.id, 1 FROM kb_pages p
         WHERE p.tenant_id = ${tenantId} AND p.space_id = ${spaceId} AND p.id = ${rootId}
        UNION ALL
        SELECT c.id, s.lvl + 1
          FROM kb_pages c JOIN sub s ON c.parent_id = s.id
         WHERE c.tenant_id = ${tenantId} AND c.space_id = ${spaceId} AND s.lvl < ${KB_LIMITS.ancestorWalk}
      )
      SELECT id FROM sub ORDER BY lvl DESC, id LIMIT ${limit}`);
    return rows.map((r) => r.id);
  }

  /** The same, for every page of a space (the space purge): deepest first, tenant scoped. */
  async collectSpaceSlice(tx: KbPagesDb, args: { tenantId: string; spaceId: string; limit: number }): Promise<string[]> {
    const { tenantId, spaceId, limit } = args;
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      WITH RECURSIVE sub(id, lvl) AS (
        SELECT p.id, 1 FROM kb_pages p
         WHERE p.tenant_id = ${tenantId} AND p.space_id = ${spaceId} AND p.parent_id IS NULL
        UNION ALL
        SELECT c.id, s.lvl + 1
          FROM kb_pages c JOIN sub s ON c.parent_id = s.id
         WHERE c.tenant_id = ${tenantId} AND c.space_id = ${spaceId} AND s.lvl < ${KB_LIMITS.ancestorWalk}
      )
      SELECT id FROM sub ORDER BY lvl DESC, id LIMIT ${limit}`);
    return rows.map((r) => r.id);
  }

  /**
   * The page rows themselves, in ONE statement (the parent foreign key is NO ACTION, checked at the
   * end of the statement, so a whole closed slice goes at once). `deleted_at IS NOT NULL` keeps a
   * LIVE row out: a live descendant under a trashed parent (a broken invariant) makes the parent
   * delete fail loudly and roll back instead of destroying live content.
   */
  async deletePages(tx: KbPagesDb, args: { tenantId: string; spaceId: string; ids: readonly string[]; trashedOnly: boolean }): Promise<number> {
    const { tenantId, spaceId, ids, trashedOnly } = args;
    if (ids.length === 0) return 0;
    const trashed = trashedOnly ? Prisma.sql`AND deleted_at IS NOT NULL` : Prisma.sql``;
    return tx.$executeRaw(Prisma.sql`
      DELETE FROM kb_pages
       WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} AND id = ANY(${[...ids]}::text[]) ${trashed}`);
  }

  /** Spaces of a project or team whose `deleted_at` is older than the retention (D-20). Project spaces only. */
  async nextExpiredSpace(
    tx: KbPagesDb,
    args: { retentionDays: number; skip: readonly string[]; tenantIds?: readonly string[] },
  ): Promise<PurgeSpace | null> {
    const cutoff = cutoffSql(args.retentionDays);
    const scope = args.tenantIds ? Prisma.sql`AND s.tenant_id = ANY(${[...args.tenantIds]}::text[])` : Prisma.sql``;
    const rows = await tx.$queryRaw<Array<{ id: string; tenant_id: string }>>(Prisma.sql`
      SELECT s.id, s.tenant_id
        FROM kb_spaces s
        LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
        LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
       WHERE s.kind = 'project'::"KbSpaceKind"
         AND s.id <> ALL(${[...args.skip]}::text[])
         ${scope}
         AND (p.deleted_at <= ${cutoff} OR t.deleted_at <= ${cutoff} OR s.deleted_at <= ${cutoff})
       ORDER BY s.created_at, s.id
       LIMIT 1`);
    const r = rows[0];
    return r ? { id: r.id, tenantId: r.tenant_id } : null;
  }

  /** Re-read under the locks: the project or team may have been restored in the meantime. */
  async isExpiredSpace(tx: KbPagesDb, args: { tenantId: string; spaceId: string; retentionDays: number }): Promise<boolean> {
    const cutoff = cutoffSql(args.retentionDays);
    const rows = await tx.$queryRaw<Array<{ one: number }>>(Prisma.sql`
      SELECT 1 AS one
        FROM kb_spaces s
        LEFT JOIN projects p ON p.id = s.project_id AND p.tenant_id = s.tenant_id
        LEFT JOIN teams t ON t.id = p.team_id AND t.tenant_id = p.tenant_id
       WHERE s.tenant_id = ${args.tenantId} AND s.id = ${args.spaceId} AND s.kind = 'project'::"KbSpaceKind"
         AND (p.deleted_at <= ${cutoff} OR t.deleted_at <= ${cutoff} OR s.deleted_at <= ${cutoff})`);
    return rows.length > 0;
  }

  async spaceHasPages(tx: KbPagesDb, tenantId: string, spaceId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ one: number }>>(Prisma.sql`
      SELECT 1 AS one FROM kb_pages WHERE tenant_id = ${tenantId} AND space_id = ${spaceId} LIMIT 1`);
    return rows.length > 0;
  }

  /** `kb_migration_items.proposed_space_id` is a NO ACTION reference: cleared before the space goes. */
  async releaseSpaceReferences(tx: KbPagesDb, tenantId: string, spaceId: string): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      UPDATE kb_migration_items SET proposed_space_id = NULL
       WHERE tenant_id = ${tenantId} AND proposed_space_id = ${spaceId}`);
  }

  /** Needs `kb.purge = 'on'` in the transaction (trigger `kb_spaces_guard_delete`). */
  async deleteSpace(tx: KbPagesDb, tenantId: string, spaceId: string): Promise<boolean> {
    const n = await tx.$executeRaw(Prisma.sql`
      DELETE FROM kb_spaces WHERE tenant_id = ${tenantId} AND id = ${spaceId} AND kind = 'project'::"KbSpaceKind"`);
    return n === 1;
  }
}

/** One key per page for the restore/purge advisory lock (namespaced so it never meets a space key). */
export function pageLockKey(pageId: string): string {
  return `kb:page:${pageId}`;
}

/** `now - N days` on the UTC database clock, comparable with the UTC `timestamp(3)` columns. */
function cutoffSql(retentionDays: number): Prisma.Sql {
  const days = Math.trunc(retentionDays);
  return Prisma.sql`(${NOW_UTC} - make_interval(days => ${days}::int))`;
}
