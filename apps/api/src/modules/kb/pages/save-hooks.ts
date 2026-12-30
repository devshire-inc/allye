import { Injectable, OnApplicationBootstrap } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { SourceContext } from "../context/source-context.js";
import type { KbLinkTargets } from "../links/kb-link-targets.js";
import { NOW_UTC } from "../versions/kb-time.js";

/**
 * In-transaction save-hook registry (ALY-42 D-121, AC-56). There are no after-commit events.
 *
 * Contract:
 *  - every revision-producing write (create, save, section write, restore, redact, copy, migration
 *    create, move, rename) builds ONE `KbSaveEvent` and calls `run(tx, event)` with the transaction
 *    client of that same write, after the page row and its revision are written;
 *  - hooks run sequentially in REGISTRATION order, are awaited one at a time and share `tx`;
 *  - a hook must use `tx` only: it may not open its own transaction (`$transaction` is not part of
 *    `Prisma.TransactionClient`) nor do any I/O that outlives the transaction;
 *  - a hook that throws aborts the save: the error propagates and the caller's transaction rolls back
 *    (the later hooks do not run). Hooks must therefore be idempotent and deterministic;
 *  - the event is frozen: a hook cannot replace the channel (`source`) or the content.
 *
 * Built-in hook names are reserved (documentation only) for the slices that implement them (registered in this order by
 * their module providers; a name can be registered once):
 *   `revision-log`  ALY-42.8/.9  record content_sha256 of the revision (last 50 per page)
 *   `trashed-guard` ALY-42.10    refuse a save to a trashed page with KB_INVALID_CONTENT (`trash/trashed-guard.hook.ts`)
 *   `links`         ALY-42.11    recompute kb_links of the source page from `event.links` (AC-28; `links/kb-links.hook.ts`)
 *   `daily-caps`    ALY-42.14    200 versions per page per day (AC-34; `limits/kb-caps.hook.ts`)
 *   `agent-caps`    ALY-42.14    agent creates, moves and distinct pages per day (AC-44; same file)
 *   `reindex-mark`  ALY-42.8     `markPageDirty` / `markSubtreeDirty` below (AC-56)
 */
export type KbSaveKind =
  | "create"
  | "save"
  | "section"
  | "restore"
  | "redact"
  | "copy"
  | "migration"
  | "move"
  | "rename"
  /** A restore from the trash (ALY-42.10): the page is live again, nothing of it was edited. */
  | "untrash";

export interface KbSaveEvent {
  readonly pageId: string;
  readonly spaceId: string;
  readonly tenantId: string;
  readonly contentMd: string;
  readonly title: string;
  readonly revision: number;
  readonly version: number;
  /** The write closed the editing session (session close, a different actor or source, restore). */
  readonly sessionClosed: boolean;
  readonly source: SourceContext;
  readonly kind: KbSaveKind;
  /**
   * Link targets of `contentMd` (page UUIDs and spec ids), resolved as the author OUTSIDE the
   * transaction by `KbLinkTargetsService` (the isolated pool must never run under a page or space
   * lock). Required for every kind that carries new content (`create`, `save`, `section`,
   * `restore`, `redact`, `copy`, `migration`); `move`, `rename` and `untrash` change no content and
   * need none. The `links` hook fails the save when a content kind arrives without it.
   */
  readonly links?: KbLinkTargets;
}

export interface KbSaveHook {
  readonly name: string;
  run(tx: Prisma.TransactionClient, event: KbSaveEvent): Promise<void>;
}

@Injectable()
export class KbSaveHookRegistry implements OnApplicationBootstrap {
  private readonly hooks: KbSaveHook[] = [];
  private sealed = false;

  /** Hooks register in their module's `onModuleInit`; after bootstrap the set is fixed. */
  onApplicationBootstrap(): void {
    this.sealed = true;
  }

  register(hook: KbSaveHook): void {
    if (this.sealed) throw new Error("save hooks cannot be registered after application bootstrap");
    if (!hook.name || !hook.name.trim()) throw new Error("a save hook needs a name");
    if (this.hooks.some((h) => h.name === hook.name)) {
      throw new Error(`save hook "${hook.name}" is already registered`);
    }
    this.hooks.push(hook);
  }

  async run(tx: Prisma.TransactionClient, event: KbSaveEvent): Promise<void> {
    // Shallow clones, frozen: a hook can neither replace nor mutate the channel or the event.
    const frozen = Object.freeze({ ...event, source: Object.freeze({ ...event.source }) });
    for (const hook of this.hooks) {
      await hook.run(tx, frozen);
    }
  }
}

/**
 * Subtree walks are bounded by the same 64 ancestors the database cycle trigger accepts, not by the
 * configurable depth cap (D-19, default 8): a raised cap must never leave a descendant unmarked.
 */
export const KB_SUBTREE_MAX_DEPTH = 64;

/**
 * AC-56: `index_dirty_at` = the UTC database clock (`NOW_UTC`) and `index_attempts = 0` so the reindex sweeper picks the pages up.
 * Runs on the caller's transaction. `updated_at` is deliberately untouched (indexing state is not
 * an edit). The helpers are set-based: one statement each.
 */
export async function markPageDirty(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  args: { tenantId: string; pageIds: readonly string[] },
): Promise<number> {
  if (args.pageIds.length === 0) return 0;
  return tx.$executeRaw(Prisma.sql`
    UPDATE kb_pages
       SET index_dirty_at = ${NOW_UTC}, index_attempts = 0
     WHERE tenant_id = ${args.tenantId} AND id = ANY(${[...args.pageIds]}::text[])`);
}

/**
 * ALY-54 D-02 (AC-09, BR-04): the mark of an AGENT save, on every save inside the save transaction, so
 * the next reindex tick indexes the new text without waiting for the session to close. Only a CLEAN page
 * is marked (`index_dirty_at` = `NOW_UTC`, `index_attempts = 0`); a page that is already dirty keeps both,
 * so repeated agent saves never reset the backoff or the attempts cap (ALY-43 D-40, D-42). Nothing is
 * lost: the save bumps the revision under the page lock, so a reindex that read the older text is
 * superseded (revision compare-and-clear) and the page stays dirty for the next tick.
 *
 * Edge (accepted, D-02): an agent that keeps writing one page while reindexes of it run makes those runs
 * superseded; every MAX_CONSECUTIVE_SUPERSEDED (5) of them counts as one failed attempt (reindex.service.ts),
 * and this mark never resets attempts. Attempts can reach 2 (a 60 s backoff) and grow while the writes go on,
 * so the 90 s bound of AC-09 may be missed then. The session close (idle 300 s, `markPageDirty`) still resets them.
 */
export async function markPageDirtyPreservingBackoff(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  args: { tenantId: string; pageIds: readonly string[] },
): Promise<number> {
  if (args.pageIds.length === 0) return 0;
  return tx.$executeRaw(Prisma.sql`
    UPDATE kb_pages
       SET index_dirty_at = ${NOW_UTC}, index_attempts = 0
     WHERE tenant_id = ${args.tenantId} AND id = ANY(${[...args.pageIds]}::text[])
       AND index_dirty_at IS NULL`);
}

/** A page and every non-trashed descendant (move or rename of a page with children). */
export async function markSubtreeDirty(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  args: { tenantId: string; spaceId: string; rootPageId: string },
): Promise<number> {
  return tx.$executeRaw(Prisma.sql`
    WITH RECURSIVE subtree(id, depth) AS (
      SELECT p.id, 0
        FROM kb_pages p
       WHERE p.tenant_id = ${args.tenantId} AND p.space_id = ${args.spaceId} AND p.id = ${args.rootPageId}
      UNION ALL
      SELECT c.id, s.depth + 1
        FROM kb_pages c
        JOIN subtree s ON c.parent_id = s.id
       WHERE c.tenant_id = ${args.tenantId} AND c.space_id = ${args.spaceId}
         AND c.deleted_at IS NULL AND s.depth < ${KB_SUBTREE_MAX_DEPTH}
    )
    UPDATE kb_pages
       SET index_dirty_at = ${NOW_UTC}, index_attempts = 0
     WHERE tenant_id = ${args.tenantId} AND id IN (SELECT id FROM subtree)`);
}

/** Every non-trashed page of a space (project rename: the project name is part of the indexed context). */
export async function markSpaceDirty(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  args: { tenantId: string; spaceId: string },
): Promise<number> {
  return tx.$executeRaw(Prisma.sql`
    UPDATE kb_pages
       SET index_dirty_at = ${NOW_UTC}, index_attempts = 0
     WHERE tenant_id = ${args.tenantId} AND space_id = ${args.spaceId} AND deleted_at IS NULL`);
}
