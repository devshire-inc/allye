import { randomUUID } from "node:crypto";
import { Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { MissionRefResolver } from "../context/mission-ref.resolver.js";
import type { SourceContext } from "../context/source-context.js";
import type { KbMutationResult } from "../kb.contract.js";
import { kbForbidden, kbInvalidContent, kbLimitExceeded, kbNotFound } from "../kb.errors.js";
import { KbInFlightCounter } from "../limits/kb-in-flight.js";
import { KB_LIMIT_NAMES, KB_LIMITS } from "../limits/kb-limits.js";
import { KbLimitsConfig } from "../limits/kb-limits-config.js";
import type { KbEffectiveLimits } from "../limits/kb-limits-config.js";
import { KbRateLimiter } from "../limits/kb-rate-limiter.js";
import { KbPageResolver, ResolvedPage } from "../pages/kb-page-resolver.js";
import { KbPagesRepository, LockedMovePage } from "../pages/kb-pages.repository.js";
import { withSpaceTransactionRetry } from "../pages/tx-retry.js";
import { KbSaveEvent, KbSaveHookRegistry, markPageDirty, markSubtreeDirty } from "../pages/save-hooks.js";
import { capabilitiesOf } from "../policy/kb-policy.js";
import type { KbPrincipal } from "../policy/kb-policy.types.js";
import { placeOrThrow, repositoryPlacementStore } from "./positions.js";
import type { PlacementAnchor } from "./positions.js";

export interface MovePageInput {
  /** `string` (UUID or short id) or `null` for the space root; `undefined` is refused (the contract requires it). */
  parent?: unknown;
  before?: unknown;
  after?: unknown;
  mission_ref?: unknown;
}

interface MoveArgs {
  principal: KbPrincipal;
  source: SourceContext;
  page: ResolvedPage;
  parentId: string | null;
  anchor: PlacementAnchor | null;
}

/**
 * Move and reorder of a page inside its space (ALY-42 BR-06, AC-18, AC-19, D-11).
 *
 * Order (D-04): resolve the page and every id of the body, read check on each (KB_NOT_FOUND),
 * write check on the moved page's space (KB_FORBIDDEN), then the rules (KB_INVALID_CONTENT). The
 * rules are checked twice: on the resolved snapshot (cheap, no lock) and again under the locks
 * from fresh rows, because the snapshot may be stale.
 *
 * Locks: bounded `lock_timeout` first, then the space-tree advisory lock (the space id comes from
 * the resolved snapshot and is immutable, a trigger refuses its change), and only then the moved
 * PAGE row (`FOR NO KEY UPDATE`, like a save): space, then page, the README contract. A move
 * therefore never holds a page row while it waits for the tree lock, and a rebalance (which
 * renumbers sibling rows under the tree lock) cannot deadlock with another move; saves lock a
 * single page row and are leaf lockers. Cycle, depth and sibling facts are read after both locks,
 * so two opposite moves in the same space are serialized and the second one sees the first one's
 * result. A locked row whose space differs from the snapshot is KB_NOT_FOUND. The database cycle
 * trigger is the backstop.
 *
 * Decisions:
 *  - A move changes `parent_id` and `position` only. `updated_at`, `updated_by`, `version` and
 *    `revision` are unchanged (a move is a tree change, not an edit; AC-18 forbids touching
 *    `updated_at` on a rebalance and a move of an already ordered page would otherwise look like
 *    a content edit to the history and to stale-save checks). The response carries the page's
 *    current `{id, revision, version, updated_at}`. No version row and no revision-log row.
 *  - Audit: one `moved` row in `kb_page_events` (actor, source, from and to parent) which the
 *    agent daily move cap of ALY-42.14 counts (`agent-caps` hook, `moved` events); the save hooks run with kind `move` in the same
 *    transaction and the page's whole live subtree is marked for reindexing (AC-56). There are no
 *    after-commit events (D-121).
 *  - Reindex marking: only a change of PARENT marks the moved page's live subtree dirty (AC-56:
 *    the indexed breadcrumb of every descendant changes). A pure reorder inside the same parent
 *    changes neither the page's nor a descendant's indexed text or breadcrumb (position is not
 *    part of the indexed context), so nothing is marked and no `index_attempts` is reset.
 *  - OBLIGATION ON ALY-42.10 (trash/restore): restoring a page (or a batch) into a subtree or a
 *    sibling set MUST re-run, under the space-tree lock, the depth (moved subtree height included),
 *    children-cap and sibling position checks of this service; a restore must not bypass them.
 *  - A move that leaves the page exactly where it is (same parent, same place) is a no-op: no
 *    write, no event, no reindex mark.
 *  - `before`/`after` naming the moved page itself, a trashed page, a page of another parent or
 *    of another space is `page.position_not_sibling`; both together is `page.position_before_and_after`.
 *    Neither appends the page as the last child of the parent.
 *  - Depth counts the moved subtree: depth(parent) + height(subtree) must stay within the depth
 *    cap, answered KB_INVALID_CONTENT `page.move_depth` (AC-19). The children cap of the target
 *    parent is KB_LIMIT_EXCEEDED `children_per_parent`. The 10,000 pages cap does not apply to a move.
 */
@Injectable()
export class KbMoveService {
  private readonly moving = new KbInFlightCounter();

  constructor(
    private readonly repository: KbPagesRepository,
    private readonly resolver: KbPageResolver,
    private readonly hooks: KbSaveHookRegistry,
    private readonly missionRefs: MissionRefResolver,
    /** Per-user and per-tenant rates (ALY-42.14). */
    @Optional() private readonly rates: KbRateLimiter = new KbRateLimiter(),
    @Optional() limitsConfig: KbLimitsConfig = new KbLimitsConfig(),
  ) {
    this.limits = limitsConfig.values;
  }

  private readonly limits: KbEffectiveLimits;

  async move(principal: KbPrincipal, source: SourceContext, pageRef: unknown, input: MovePageInput): Promise<KbMutationResult> {
    // (1) + (2): resolve and read-check the page and every id of the body, no side effect.
    const page = await this.resolver.resolveReadable(principal, pageRef);
    const parent = isAbsent(input.parent) ? null : await this.resolver.resolveReadable(principal, input.parent);
    const before = isAbsent(input.before) ? null : await this.resolver.resolveReadable(principal, input.before);
    const after = isAbsent(input.after) ? null : await this.resolver.resolveReadable(principal, input.after);

    // (3)
    if (!page.capabilities.write) throw kbForbidden();
    // Rate of moves (AC-34): after the authorization order, before the rules and the locks.
    await this.rates.consume(principal, "moves", { source: source.source, hint: "Too many moves. Retry shortly." });

    // (4) rules on the snapshot
    if (input.parent === undefined) throw kbInvalidContent("page.invalid_parent");
    if (before && after) throw kbInvalidContent("page.position_before_and_after");
    if (page.page.deletedAt !== null) throw kbInvalidContent("page.trashed", "The page is in the trash; restore it first.");
    const spaceId = page.page.spaceId;
    if (parent) {
      if (parent.page.id === page.page.id) throw kbInvalidContent("page.parent_self");
      if (parent.page.spaceId !== spaceId) throw kbInvalidContent("page.parent_other_space");
      if (parent.page.deletedAt !== null) throw kbInvalidContent("page.parent_trashed");
    }
    const parentId = parent?.page.id ?? null;
    for (const sibling of [before, after]) {
      if (!sibling) continue;
      if (
        sibling.page.id === page.page.id ||
        sibling.page.spaceId !== spaceId ||
        sibling.page.parentId !== parentId ||
        sibling.page.deletedAt !== null
      ) {
        throw kbInvalidContent("page.position_not_sibling");
      }
    }
    const anchor: PlacementAnchor | null = after
      ? { kind: "after", pageId: after.page.id }
      : before
        ? { kind: "before", pageId: before.page.id }
        : null;

    const sourceWithRef = await this.missionRefs.withMissionRef(source, principal, input.mission_ref);

    const result = await this.withMoveSlot(principal, () =>
      withSpaceTransactionRetry(() =>
        this.repository.transaction((tx) =>
          this.moveUnderLock(tx, { principal, source: sourceWithRef, page, parentId, anchor }),
        ),
      ),
    );
    return {
      id: result.id,
      revision: result.revision,
      version: result.version,
      updated_at: result.updatedAt.toISOString(),
    };
  }

  private async moveUnderLock(
    tx: Prisma.TransactionClient,
    args: MoveArgs,
  ): Promise<{ id: string; revision: number; version: number; updatedAt: Date }> {
    const { principal, source, page, parentId, anchor } = args;
    const tenantId = principal.tenantId;
    const pageId = page.page.id;
    const spaceId = page.page.spaceId;

    // Bounded wait for every lock below; first statement of the transaction.
    await this.repository.setLockTimeout(tx);
    // Lock order: the space-tree lock (space id from the snapshot: immutable), THEN the page row.
    await this.repository.lockSpaceTree(tx, spaceId);
    const locked = await this.repository.lockPageForMove(tx, tenantId, pageId);
    if (!locked || locked.spaceId !== spaceId) throw kbNotFound();

    // Re-read the policy under the lock: an archive, an orphaning or a lost role wins over the snapshot.
    const space = await this.repository.findSpaceById(tx, tenantId, spaceId);
    if (!space) throw kbNotFound();
    const capabilities = capabilitiesOf(principal, space.descriptor);
    if (!capabilities.read) throw kbNotFound();
    if (!capabilities.write) throw kbForbidden();
    if (locked.deletedAt !== null) throw kbInvalidContent("page.trashed", "The page is in the trash; restore it first.");

    await this.assertTarget(tx, tenantId, locked, spaceId, parentId);

    const store = repositoryPlacementStore(this.repository, {
      tx,
      tenantId,
      spaceId,
      parentId,
      excludeId: pageId,
    });

    if (parentId === locked.parentId && (await this.alreadyThere(store, anchor, locked.position))) {
      return { id: pageId, revision: locked.revision, version: locked.version, updatedAt: locked.updatedAt };
    }

    const { position } = await placeOrThrow(store, anchor, "move");
    const moved = await this.repository.setParentAndPosition(tx, { tenantId, pageId, parentId, position });
    if (!moved) throw kbNotFound();

    await this.repository.insertEvent(tx, {
      id: randomUUID(),
      tenantId,
      pageId,
      type: "moved",
      actorId: source.actorUserId,
      source: source.source,
      fromParentId: locked.parentId,
      toParentId: parentId,
      version: locked.version,
    });
    const event: KbSaveEvent = {
      pageId,
      spaceId,
      tenantId,
      contentMd: locked.contentMd,
      title: locked.title,
      revision: locked.revision,
      version: locked.version,
      sessionClosed: false,
      source,
      kind: "move",
    };
    await this.hooks.run(tx, event);
    // AC-56: a move marks the page; a changed parent also changes the indexed breadcrumb of the whole subtree,
    // a reorder inside the same parent does not (so descendants are not touched).
    if (parentId !== locked.parentId) await markSubtreeDirty(tx, { tenantId, spaceId, rootPageId: pageId });
    else await markPageDirty(tx, { tenantId, pageIds: [pageId] });

    return { id: pageId, revision: locked.revision, version: locked.version, updatedAt: locked.updatedAt };
  }

  /** Fresh-row checks of the target parent under the tree lock: space, trash, cycle, depth, children cap. */
  private async assertTarget(
    tx: Prisma.TransactionClient,
    tenantId: string,
    locked: LockedMovePage,
    spaceId: string,
    parentId: string | null,
  ): Promise<void> {
    let baseDepth = 0;
    if (parentId !== null) {
      if (parentId === locked.id) throw kbInvalidContent("page.parent_self");
      const row = await this.repository.findPageRow(tx, tenantId, parentId);
      if (!row) throw kbInvalidContent("page.invalid_parent");
      if (row.spaceId !== spaceId) throw kbInvalidContent("page.parent_other_space");
      if (row.deletedAt !== null) throw kbInvalidContent("page.parent_trashed");
      // Cycle: the moved page must not be the target parent or one of its ancestors.
      const chain = await this.repository.ancestry(tx, tenantId, parentId, locked.id);
      if (!chain) throw kbInvalidContent("page.invalid_parent");
      if (chain.contains) throw kbInvalidContent("page.parent_cycle");
      baseDepth = chain.depth;
    }
    const height = await this.repository.subtreeHeight(tx, tenantId, spaceId, locked.id);
    if (baseDepth + height > this.limits.depth) {
      throw kbInvalidContent("page.move_depth", `The tree is at most ${this.limits.depth} levels deep, moved subtree included.`);
    }
    if (parentId !== null && parentId !== locked.parentId) {
      const children = await this.repository.countLiveChildren(tx, tenantId, spaceId, parentId);
      if (children >= this.limits.childrenPerParent) {
        throw kbLimitExceeded(KB_LIMIT_NAMES.children, {
          hint: `A page holds at most ${this.limits.childrenPerParent} children. Group them under another page.`,
        });
      }
    }
  }

  /**
   * Same parent: is the page already exactly where the request puts it? Positions are unique among
   * live siblings, so comparing the page's own position with its neighbours (itself excluded) is exact.
   */
  private async alreadyThere(
    store: ReturnType<typeof repositoryPlacementStore>,
    anchor: PlacementAnchor | null,
    own: string,
  ): Promise<boolean> {
    if (anchor === null) {
      const last = await store.last();
      return last === null || last < own;
    }
    const anchorPosition = await store.readAnchor(anchor.pageId);
    if (anchor.kind === "after") {
      const next = await store.neighbor(anchorPosition, "above");
      return own > anchorPosition && (next === null || own < next);
    }
    const previous = await store.neighbor(anchorPosition, "below");
    return own < anchorPosition && (previous === null || own > previous);
  }

  /** At most `movesInFlightPerUser` moves of one caller per instance (429 `concurrent_writes`). */
  private withMoveSlot<T>(principal: KbPrincipal, run: () => Promise<T>): Promise<T> {
    return this.moving.run(
      `${principal.tenantId}:${principal.userId}`,
      KB_LIMITS.movesInFlightPerUser,
      () =>
        kbLimitExceeded(KB_LIMIT_NAMES.concurrentWrites, {
          status: 429,
          headers: { "Retry-After": "1" },
          hint: "Too many page moves are in progress. Retry shortly.",
        }),
      run,
    );
  }
}

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null;
}
