import { randomUUID } from "node:crypto";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PLAN_FEATURES } from "../../../common/plan-limits/plan-limits.constants.js";
import { PlanLimitsService } from "../../../common/plan-limits/plan-limits.service.js";
import { isStorableText } from "../content/text-storable.js";
import type { SourceContext } from "../context/source-context.js";
import { SPACE_KEY_PATTERN } from "../domain/short-id.js";
import type { KbDeleteResult, KbRestoreTrashResult, KbTrashList } from "../kb.contract.js";
import { kbForbidden, kbLimitExceeded, kbNotFound } from "../kb.errors.js";
import { KbInFlightCounter } from "../limits/kb-in-flight.js";
import { KB_LIMIT_NAMES, KB_LIMITS } from "../limits/kb-limits.js";
import { KbLimitsConfig } from "../limits/kb-limits-config.js";
import type { KbEffectiveLimits } from "../limits/kb-limits-config.js";
import { KB_RATE_WEIGHTS, KbRateLimiter } from "../limits/kb-rate-limiter.js";
import { placeOrThrow, repositoryPlacementStore } from "../move/positions.js";
import { pageUrlPath, spaceKindOf } from "../pages/kb-page-url.js";
import { KbPageResolver } from "../pages/kb-page-resolver.js";
import { KbPageInsertConflict, KbPagesRepository } from "../pages/kb-pages.repository.js";
import { KbSaveEvent, KbSaveHookRegistry, markPageDirty } from "../pages/save-hooks.js";
import { spaceWriteContention, withSpaceTransactionRetry } from "../pages/tx-retry.js";
import { capabilitiesOf } from "../policy/kb-policy.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { KB_PERSONAL_SPACE_KEY } from "../spaces/kb-spaces.service.js";
import type { KbSpaceRecord } from "../spaces/kb-spaces.repository.js";
import { KbTrashRepository } from "./kb-trash.repository.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_SPACE_REF_LENGTH = 64;
/** Pages whose content is loaded for the restore hooks per round trip. */
export const RESTORE_HOOK_CHUNK = 100;
/** A restore of a large batch runs hooks inside the transaction: more room than a plain write. */
const RESTORE_TX_TIMEOUT_MS = 30_000;
/** Batches larger than this are time boxed between hook chunks (a smaller one cannot reach the budget in practice). */
export const RESTORE_LARGE_BATCH_PAGES = 2_000;
/** Time budget of a large restore, below the transaction timeout: beyond it the restore aborts and rolls back. */
export const RESTORE_TIME_BUDGET_MS = 20_000;

/**
 * Delete (soft, whole subtree), restore (one batch) and the trash list (ALY-42 BR-07, AC-22,
 * AC-23, D-15, D-124). Authorization order of D-04 on every route: resolve the page (or space),
 * read check (`KB_NOT_FOUND`; a trashed page is invisible to a caller who cannot write), delete or
 * write check (`KB_FORBIDDEN`), then shape and state. The space policy is read AGAIN under the
 * locks: an archive, an orphaning or a role change that lands between the snapshot and the lock wins.
 *
 * Lock order (README of 202610111900_kb_core, same as move): `lock_timeout` first, the space-tree
 * advisory lock, then (restore) the per-page advisory lock that a purge try-locks, then the page row
 * `FOR NO KEY UPDATE`. Saves and versions are leaf lockers. A lock timeout or an exhausted retry is
 * 429 `space_write_contention` (`withSpaceTransactionRetry`); at most `trashOpsInFlightPerUser`
 * deletes, restores and purges on demand of one caller are in flight per instance (429 `concurrent_writes`).
 *
 * Decisions:
 *  - Delete is ONE recursive-CTE UPDATE bounded at 64 levels: only live rows are stamped, with one
 *    `delete_batch_id` (uuid), ONE `deleted_at` per statement (UTC database clock, read once) and `deleted_by`. Children trashed
 *    earlier keep their own batch. `updated_at`, version and revision are untouched (not an edit).
 *    One `deleted` event row (the root page; `from_parent_id` is the parent it left). No save hook
 *    runs (a delete produces no revision). The same UPDATE marks every row it trashes for reindexing
 *    (`index_dirty_at` = the statement's UTC stamp, `index_attempts` = 0; ALY-54 AC-05), so the mark
 *    commits with the delete, under the space lock: the reindex sweeper deletes the chunks of the
 *    trashed pages once it selects them, after the tenant's live dirty pages (`listCandidates` ranks
 *    live before trashed, so a large trash never delays later saves; search already reads only live
 *    rows; the purge cascade removes what is left). Restore marks its batch again (Hooks below,
 *    ALY-42 AC-23); details and costs in `KbTrashRepository.softDeleteSubtree`.
 *  - Deleting a page that is already in the trash is idempotent: `deleted_count` 0 and the existing
 *    batch id (a retried request after a lost response must not fail). It is reachable only by a
 *    caller who can write and delete, so nothing is disclosed.
 *  - Open editing sessions of a trashed page are left to the idle sweeper (AC-08); a save is refused
 *    with `page.trashed` by the services and, as a backstop inside the transaction, by the registered
 *    `trashed-guard` save hook.
 *  - Restore brings back the page and, below it, only rows of ITS delete batch (walked through rows
 *    of that batch). The parent is kept when it is live, otherwise (trashed or gone) the page goes to
 *    the space root. The saved position is kept when no live sibling holds it, otherwise the page is
 *    APPENDED (`placeOrThrow` with the transparent two-phase rebalance). Descendants keep parent and
 *    position (their siblings were trashed with them and nothing live can join a trashed parent).
 *  - Caps are re-checked under the space lock, like the move obligation (move.service.ts header):
 *    depth (new parent depth + restored subtree height, `depth`), children of the new parent
 *    (`children_per_parent`) and live pages of the space (`pages_per_space`, AC-19), all
 *    `KB_LIMIT_EXCEEDED` as the route table declares; then the page limit of the plan, for the whole
 *    group (403 `PLAN_LIMIT_REACHED`, ALY-342). A page that is not in the trash is
 *    `KB_NOT_FOUND` (the route table lists no other state error).
 *  - Hooks: every restored page runs the registered save hooks with kind `untrash`, in chunks of
 *    `RESTORE_HOOK_CHUNK` pages, inside the transaction; then the restored pages are marked for
 *    reindexing in one statement (AC-56). Links are NOT re-evaluated: the `links` hook runs zero
 *    statements for `untrash` because the rows are retained across the trash (a delete removes none,
 *    a save never deletes the rows of an unreadable or trashed target) and both ends are filtered by
 *    liveness at read time, so a restored page and its inbound links are back without a re-save.
 *
 * Size and time guard of a restore: the hooks run inside the space lock and the transaction (30 s
 * timeout). A batch of more than `RESTORE_LARGE_BATCH_PAGES` (2,000) pages is time boxed: the clock is
 * checked between hook chunks and past `RESTORE_TIME_BUDGET_MS` (20 s) the restore aborts with 429
 * `space_write_contention` and rolls back completely (nothing partial; the batch stays in the trash
 * and can be retried). An expired transaction (P2028) is answered the same way (`tx-retry.ts`).
 *
 * Obligations for ALY-42.14 and ALY-42.11 (hooks registered for kind `untrash`), all DONE:
 *  - DONE in ALY-42.11: the `links` hook runs ZERO statements for `untrash` (`links/kb-links.hook.ts`:
 *    trashing keeps the link rows and both ends are filtered by liveness at read time), so the
 *    per-page call costs nothing under the space lock and no batch entry point is needed;
 *  - `daily-caps` and `agent-caps` treat `untrash` as NON revision-producing (no revision, no version,
 *    no cap count: a restore changes no content; `limits/kb-caps.hook.ts`);
 *  - restores and deletes have their own per-user buckets: `restores` (weight 4) and `deletes` (weight 2),
 *    both above a plain save (`limits/kb-rate-limiter.ts`);
 *  - total-rows backstop: the create path refuses past `totalRowsFactor` x `pagesPerSpace` rows (live and
 *    trashed) of a space, so create-delete cycles stay bounded until the purge.
 *
 * Trash list cap: `listTrash` is unpaged by contract (no field is added; a `before` cursor is an item
 * of a future contract version) and returns at most
 * `trashListMax` (1,000) batch roots, NEWEST first. Older roots are not listed but stay restorable
 * by their page reference (restore does not depend on the list) until the purge. `pages_per_space`
 * counts LIVE pages only, so create-delete cycles accumulate trashed rows until the purge: the
 * total-rows backstop per space lives in the create path (`KbPagesService`, ALY-42.14).
 */
@Injectable()
export class KbTrashService {
  private readonly inFlight = new KbInFlightCounter();

  constructor(
    private readonly pages: KbPagesRepository,
    private readonly trash: KbTrashRepository,
    private readonly resolver: KbPageResolver,
    private readonly hooks: KbSaveHookRegistry,
    /** Per-user and per-tenant rates (ALY-42.14): own buckets and weights for deletes and restores. */
    @Optional() private readonly rates: KbRateLimiter = new KbRateLimiter(),
    @Optional() limitsConfig: KbLimitsConfig = new KbLimitsConfig(),
    /** The page limit of the plan (ALY-342). Not `@Optional()`: without it the server does not start. */
    @Inject(PlanLimitsService) private readonly planLimits?: PlanLimitsService,
  ) {
    this.limits = limitsConfig.values;
  }

  private readonly limits: KbEffectiveLimits;

  // -------------------------------------------------------------------------------------------
  // delete
  // -------------------------------------------------------------------------------------------

  async delete(principal: KbPrincipal, source: SourceContext, pageRef: unknown): Promise<KbDeleteResult> {
    // (1) + (2) resolve and read (a trashed page is invisible without write); (3) canDelete.
    const page = await this.resolver.resolveReadable(principal, pageRef);
    if (!page.capabilities.delete) throw kbForbidden();
    // Own bucket and weight (ALY-42.10 obligation): a delete locks the space tree and stamps a subtree.
    await this.rates.consume(principal, "deletes", {
      source: source.source,
      weight: KB_RATE_WEIGHTS.trashDelete,
      hint: "Too many deletes. Retry shortly.",
    });
    const spaceId = page.page.spaceId;
    const pageId = page.page.id;

    return this.withSlot(principal, () =>
      withSpaceTransactionRetry(() =>
        this.pages.transaction((tx) => this.deleteUnderLock(tx, { principal, source, pageId, spaceId })),
      ),
    );
  }

  private async deleteUnderLock(
    tx: Prisma.TransactionClient,
    args: { principal: KbPrincipal; source: SourceContext; pageId: string; spaceId: string },
  ): Promise<KbDeleteResult> {
    const { principal, source, pageId, spaceId } = args;
    const tenantId = principal.tenantId;

    await this.pages.setLockTimeout(tx);
    await this.pages.lockSpaceTree(tx, spaceId);
    const locked = await this.trash.lockPageRow(tx, tenantId, pageId);
    if (!locked || locked.spaceId !== spaceId) throw kbNotFound();

    const space = await this.pages.findSpaceById(tx, tenantId, spaceId);
    if (!space) throw kbNotFound();
    const caps = capabilitiesOf(principal, space.descriptor);
    if (!caps.read) throw kbNotFound();
    if (locked.deletedAt !== null && !caps.write) throw kbNotFound();
    if (!caps.delete) throw kbForbidden();

    if (locked.deletedAt !== null) {
      return { id: pageId, deleted_count: 0, delete_batch_id: locked.deleteBatchId ?? "" };
    }

    const batchId = randomUUID();
    const count = await this.trash.softDeleteSubtree(tx, {
      tenantId,
      spaceId,
      rootId: pageId,
      actorId: source.actorUserId,
      batchId,
    });
    if (count < 1) throw new KbPageInsertConflict();

    await this.pages.insertEvent(tx, {
      id: randomUUID(),
      tenantId,
      pageId,
      type: "deleted",
      actorId: source.actorUserId,
      source: source.source,
      fromParentId: locked.parentId,
      toParentId: null,
      version: locked.version,
    });
    return { id: pageId, deleted_count: count, delete_batch_id: batchId };
  }

  // -------------------------------------------------------------------------------------------
  // restore
  // -------------------------------------------------------------------------------------------

  async restore(principal: KbPrincipal, source: SourceContext, pageRef: unknown): Promise<KbRestoreTrashResult> {
    // (1) + (2): a trashed page is visible only to a caller who can write; (3) canWrite.
    const page = await this.resolver.resolveReadable(principal, pageRef);
    if (!page.capabilities.write) throw kbForbidden();
    // (4) state on the snapshot (re-checked under the lock): only a trashed page is restorable.
    if (page.page.deletedAt === null) throw kbNotFound();
    // The restores bucket (AC-34), weight above a version restore: a restore re-checks the caps and runs
    // the hooks of up to thousands of pages under the space lock. After every authorization step.
    await this.rates.consume(principal, "restores", {
      source: source.source,
      weight: KB_RATE_WEIGHTS.trashRestore,
      hint: "Too many restores. Retry shortly.",
    });
    const spaceId = page.page.spaceId;
    const pageId = page.page.id;

    return this.withSlot(principal, () =>
      withSpaceTransactionRetry(() =>
        this.pages.transaction((tx) => this.restoreUnderLock(tx, { principal, source, pageId, spaceId }), {
          timeout: RESTORE_TX_TIMEOUT_MS,
        }),
      ),
    );
  }

  private async restoreUnderLock(
    tx: Prisma.TransactionClient,
    args: { principal: KbPrincipal; source: SourceContext; pageId: string; spaceId: string },
  ): Promise<KbRestoreTrashResult> {
    const { principal, source, pageId, spaceId } = args;
    const tenantId = principal.tenantId;
    const startedAt = Date.now();

    await this.pages.setLockTimeout(tx);
    await this.pages.lockSpaceTree(tx, spaceId);
    // The page lock a purge try-locks: a restore that holds it wins; the purge skips the page.
    await this.trash.lockPage(tx, pageId);
    const locked = await this.trash.lockPageRow(tx, tenantId, pageId);
    if (!locked || locked.spaceId !== spaceId) throw kbNotFound();

    // Policy again under the lock (archive, orphaning, lost role win over the snapshot).
    const space = await this.pages.findSpaceById(tx, tenantId, spaceId);
    if (!space) throw kbNotFound();
    const caps = capabilitiesOf(principal, space.descriptor);
    if (!caps.read) throw kbNotFound();
    if (!caps.write) throw kbForbidden();
    if (locked.deletedAt === null) throw kbNotFound();

    // Target parent: kept when live in this space, else the space root.
    let targetParentId: string | null = null;
    let baseDepth = 0;
    if (locked.parentId !== null) {
      const parent = await this.pages.findPageRow(tx, tenantId, locked.parentId);
      if (parent && parent.spaceId === spaceId && parent.deletedAt === null) {
        const depth = await this.pages.depthOf(tx, tenantId, parent.id);
        if (depth !== null) {
          targetParentId = parent.id;
          baseDepth = depth;
        }
      }
    }

    // The batch: this page and the rows of its own delete batch below it.
    const batchId = locked.deleteBatchId;
    const members =
      batchId === null
        ? [{ id: pageId, lvl: 1 }]
        : await this.trash.collectBatch(tx, { tenantId, spaceId, rootId: pageId, batchId });
    const height = members.reduce((max, m) => Math.max(max, m.lvl), 1);

    // Caps re-checked under the lock (AC-19, AC-23).
    if (baseDepth + height > this.limits.depth) {
      throw kbLimitExceeded(KB_LIMIT_NAMES.depth, {
        hint: `The tree is at most ${this.limits.depth} levels deep, restored subtree included.`,
      });
    }
    if (targetParentId !== null) {
      const children = await this.pages.countLiveChildren(tx, tenantId, spaceId, targetParentId);
      if (children >= this.limits.childrenPerParent) {
        throw kbLimitExceeded(KB_LIMIT_NAMES.children, {
          hint: `A page holds at most ${this.limits.childrenPerParent} children. Group them under another page.`,
        });
      }
    }
    const live = await this.pages.countLivePages(tx, tenantId, spaceId);
    if (live + members.length > this.limits.pagesPerSpace) {
      throw kbLimitExceeded(KB_LIMIT_NAMES.pages, {
        hint: `A space holds at most ${this.limits.pagesPerSpace} pages.`,
      });
    }

    // A restore brings pages back, so the plan needs room for the whole group (ALY-342 BR-07).
    await this.planLimits?.assertRoom(tx, { tenantId, feature: PLAN_FEATURES.MAX_KB_PAGES, increment: members.length });

    // Slot: the saved position when free among the live siblings, otherwise appended.
    let position = locked.position;
    if (await this.trash.positionTaken(tx, { tenantId, spaceId, parentId: targetParentId, position })) {
      const store = repositoryPlacementStore(this.pages, { tx, tenantId, spaceId, parentId: targetParentId });
      position = (await placeOrThrow(store, null, "restore")).position;
    }

    if (!(await this.trash.restoreRoot(tx, { tenantId, spaceId, pageId, parentId: targetParentId, position }))) {
      throw new KbPageInsertConflict();
    }
    const descendantIds = members.filter((m) => m.id !== pageId).map((m) => m.id);
    if (batchId !== null) {
      const restored = await this.trash.restoreDescendants(tx, { tenantId, spaceId, ids: descendantIds, batchId });
      if (restored !== descendantIds.length) throw new KbPageInsertConflict();
    }

    await this.pages.insertEvent(tx, {
      id: randomUUID(),
      tenantId,
      pageId,
      type: "restored",
      actorId: source.actorUserId,
      source: source.source,
      toParentId: targetParentId,
      version: locked.version,
    });

    // Save hooks per restored page (links re-evaluated), then one set-based reindex mark (AC-56).
    const allIds = [pageId, ...descendantIds];
    for (let i = 0; i < allIds.length; i += RESTORE_HOOK_CHUNK) {
      // Time box of a large batch: abort between chunks, the whole transaction rolls back.
      if (allIds.length > RESTORE_LARGE_BATCH_PAGES && i > 0 && Date.now() - startedAt > RESTORE_TIME_BUDGET_MS) {
        throw spaceWriteContention();
      }
      const rows = await this.trash.loadForHooks(tx, tenantId, allIds.slice(i, i + RESTORE_HOOK_CHUNK));
      for (const row of rows) {
        const event: KbSaveEvent = {
          pageId: row.id,
          spaceId,
          tenantId,
          contentMd: row.contentMd,
          title: row.title,
          revision: row.revision,
          version: row.version,
          sessionClosed: false,
          source,
          kind: "untrash",
        };
        await this.hooks.run(tx, event);
      }
    }
    await markPageDirty(tx, { tenantId, pageIds: allIds });

    return {
      id: pageId,
      revision: locked.revision,
      version: locked.version,
      updated_at: locked.updatedAt.toISOString(),
      restored_count: allIds.length,
      delete_batch_id: batchId ?? "",
    };
  }

  // -------------------------------------------------------------------------------------------
  // list
  // -------------------------------------------------------------------------------------------

  /** Trash of one space: writers only (a reader is KB_FORBIDDEN, an unreadable space KB_NOT_FOUND). */
  async list(principal: KbPrincipal, spaceRef: unknown): Promise<KbTrashList> {
    const space = await this.findSpace(principal, spaceRef);
    if (!space) throw kbNotFound();
    const caps = capabilitiesOf(principal, space.descriptor);
    if (!caps.read) throw kbNotFound();
    if (!caps.write) throw kbForbidden();

    const rows = await this.trash.listTrashRoots(this.trash.client, {
      tenantId: principal.tenantId,
      spaceId: space.id,
      limit: KB_LIMITS.trashListMax,
    });
    const kind = spaceKindOf(space);
    return {
      space_id: space.id,
      items: rows.map((row) => ({
        id: row.id,
        short_id: row.shortId,
        url_path: pageUrlPath(space, row.title, row.shortId),
        space_kind: kind,
        title: row.title,
        parent_id: row.parentId,
        deleted_at: row.deletedAt.toISOString(),
        deleted_by: row.deletedBy,
        delete_batch_id: row.deleteBatchId,
      })),
    };
  }

  /** Space UUID, `_company`, a project key, or `~me` (the caller's own row, when it exists). */
  private async findSpace(principal: KbPrincipal, ref: unknown): Promise<KbSpaceRecord | null> {
    if (!principal.active || typeof ref !== "string" || ref.length === 0 || ref.length > MAX_SPACE_REF_LENGTH) return null;
    if (!isStorableText(ref)) return null;
    if (ref === KB_PERSONAL_SPACE_KEY) return this.pages.findPersonalSpace(principal.tenantId, principal.userId);
    if (UUID_PATTERN.test(ref)) return this.pages.findSpaceById(this.pages.client, principal.tenantId, ref.toLowerCase());
    if (!SPACE_KEY_PATTERN.test(ref)) return null;
    return this.pages.findSpaceByKey(principal.tenantId, ref);
  }

  /**
   * The per-user in-flight slot of the trash: at most `trashOpsInFlightPerUser` deletes, restores and
   * purges on demand (`KbPurgeNowService`, ALY-158 R4) of one caller run at once on this instance;
   * beyond it 429 `concurrent_writes` with `Retry-After: 1`. Public so the purge shares the SAME counter.
   */
  withSlot<T>(principal: KbPrincipal, run: () => Promise<T>): Promise<T> {
    return this.inFlight.run(
      `${principal.tenantId}:${principal.userId}`,
      KB_LIMITS.trashOpsInFlightPerUser,
      () =>
        kbLimitExceeded(KB_LIMIT_NAMES.concurrentWrites, {
          status: 429,
          headers: { "Retry-After": "1" },
          hint: "Too many deletes or restores are in progress. Retry shortly.",
        }),
      run,
    );
  }
}
