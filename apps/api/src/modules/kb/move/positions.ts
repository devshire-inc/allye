import { InternalServerErrorException } from "@nestjs/common";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { isPositionExhausted, planRebalance, positionAfter, positionBetween } from "../domain/kb-position.js";
import type { PositionResult } from "../domain/kb-position.js";
import { kbInvalidContent, kbLimitExceeded } from "../kb.errors.js";
import { KB_LIMIT_NAMES } from "../limits/kb-limits.js";
import type { KbPagesDb, KbPagesRepository } from "../pages/kb-pages.repository.js";

/**
 * Placement of a page among its siblings with transparent rebalance (ALY-42 D-11, AC-18).
 *
 * Shared by create (ALY-42.18) and move: the CALLER holds the space-tree lock, so reading the
 * neighbours and renumbering cannot interleave with another tree write. When the fractional key
 * between two neighbours is longer than the cap, the live siblings are renumbered in two phases
 * (temporary unique values, then final values: the partial unique indexes are not deferrable) and
 * the placement is computed once more; `updated_at` is never touched by a rebalance.
 */

export interface PlacementAnchor {
  kind: "after" | "before";
  /** UUID of a sibling (already resolved inside the tenant). */
  pageId: string;
}

/** The reads and the one write placement needs, bound to ONE sibling set under the lock. */
export interface PlacementStore {
  /** Position of the anchor sibling; throws the `page.position_not_sibling` rule when it is not a live sibling. */
  readAnchor(pageId: string): Promise<string>;
  /** Nearest live sibling position strictly above/below `position` (the moved page excluded). */
  neighbor(position: string, direction: "above" | "below"): Promise<string | null>;
  /** Greatest live sibling position (the moved page excluded). */
  last(): Promise<string | null>;
  /** Renumbers every live sibling (two phases) and returns how many were renumbered. */
  renumber(): Promise<number>;
}

export type PlacementOutcome =
  | { ok: true; position: string; rebalanced: boolean }
  | { ok: false; reason: "length" | "invalid"; rebalanced: boolean };

async function compute(store: PlacementStore, anchor: PlacementAnchor | null): Promise<PositionResult> {
  if (anchor === null) return positionAfter(await store.last());
  const position = await store.readAnchor(anchor.pageId);
  if (anchor.kind === "after") return positionBetween(position, await store.neighbor(position, "above"));
  return positionBetween(await store.neighbor(position, "below"), position);
}

/** Pure of any database: the store is the only I/O. At most ONE rebalance, then it gives up. */
export async function placeBetweenSiblings(store: PlacementStore, anchor: PlacementAnchor | null): Promise<PlacementOutcome> {
  let rebalanced = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await compute(store, anchor);
    if (!isPositionExhausted(result)) return { ok: true, position: result, rebalanced };
    // A malformed stored key is corrupt data, not a lack of room: renumbering would hide it.
    if (result.reason === "invalid" || attempt === 1) return { ok: false, reason: result.reason, rebalanced };
    await store.renumber();
    rebalanced = true;
  }
  return { ok: false, reason: "length", rebalanced };
}

export interface RepositoryPlacementContext {
  tx: KbPagesDb;
  tenantId: string;
  spaceId: string;
  parentId: string | null;
  /** The page being moved: never its own neighbour and never an anchor. */
  excludeId?: string;
}

export function repositoryPlacementStore(repository: KbPagesRepository, ctx: RepositoryPlacementContext): PlacementStore {
  const { tx, tenantId, spaceId, parentId, excludeId } = ctx;
  return {
    async readAnchor(pageId) {
      const row = await repository.findPageRow(tx, tenantId, pageId);
      if (!row || row.spaceId !== spaceId || row.parentId !== parentId || row.deletedAt !== null || row.id === excludeId) {
        throw kbInvalidContent("page.position_not_sibling");
      }
      return row.position;
    },
    neighbor(position, direction) {
      return excludeId === undefined
        ? repository.neighborPosition(tx, tenantId, spaceId, parentId, position, direction)
        : repository.neighborPosition(tx, tenantId, spaceId, parentId, position, direction, excludeId);
    },
    last() {
      return excludeId === undefined
        ? repository.lastPosition(tx, tenantId, spaceId, parentId)
        : repository.lastPosition(tx, tenantId, spaceId, parentId, excludeId);
    },
    async renumber() {
      const ids = await repository.listSiblingIds(tx, tenantId, spaceId, parentId);
      await repository.renumberSiblings(tx, { tenantId, spaceId, steps: planRebalance(ids) });
      // Counts only: no id, title or position is logged.
      LoggerService.logInfo("kb siblings rebalanced", {
        service: "KbPlacement",
        method: "renumber",
        data: { count: ids.length },
      });
      return ids.length;
    },
  };
}

/**
 * Placement answered as the HTTP errors of the kb layer: a malformed stored neighbour is a logged
 * 500 (never a limit), a key that still does not fit after one rebalance is `position_length`.
 */
export async function placeOrThrow(
  store: PlacementStore,
  anchor: PlacementAnchor | null,
  method: string,
  hint = "The order of the siblings has no room left here. Reorder the siblings.",
): Promise<{ position: string; rebalanced: boolean }> {
  const outcome = await placeBetweenSiblings(store, anchor);
  if (outcome.ok) return { position: outcome.position, rebalanced: outcome.rebalanced };
  if (outcome.reason === "invalid") {
    LoggerService.logError("kb page position neighbour invalid", {
      service: "KbPagesService",
      method,
      data: { code: "KB_POSITION_INVALID" },
    });
    throw new InternalServerErrorException("kb.position_invalid");
  }
  throw kbLimitExceeded(KB_LIMIT_NAMES.position, { hint });
}
