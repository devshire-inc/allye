import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Cron } from "@nestjs/schedule";
import { LoggerService } from "../../../common/logging/logger.service.js";
import { PurgeContributorRegistry } from "../purge/purge-contributor.js";
import { KbSweeperLock } from "../sweepers/sweeper-lock.js";
import { KbTrashRepository, PURGE_LOCK_TIMEOUT } from "./kb-trash.repository.js";
import { purgeErrorCode as errorCode, purgeRows, runAfterCommit } from "./purge-rows.js";
import { KB_TRASH_RETENTION_ENV, parseTrashRetentionDays } from "./trash-config.js";

export const KB_PURGE_SWEEPER_LOCK = "kb-trash-purge";
/** Page rows deleted per exclusive transaction (deepest first; the loop outside takes the rest). */
export const KB_PURGE_PAGES_PER_BATCH = 500;
/** Purging runs (progress) one tick may complete, so a tick stays bounded (a backlog drains over ticks). */
export const KB_PURGE_RUNS_PER_TICK = 40;
/** Hard cap of exclusive transactions per tick, failed and skipped ones included (they are cheap rollbacks). */
export const KB_PURGE_ATTEMPTS_PER_TICK = 200;
/** Smallest slice a failing root is retried with (the slice halves after each failure: 500, 250, ... 25). */
export const KB_PURGE_MIN_SLICE = 25;
/** Longest per-process back-off of a failing candidate, in ticks (15 min each: 96 ticks = 24 h). */
export const KB_PURGE_MAX_BACKOFF_TICKS = 96;
/** Entries of the in-memory back-off map; past it the entry that is due soonest is evicted. */
export const KB_PURGE_BACKOFF_MAX_ENTRIES = 5_000;
/** Longest skip list sent to a pick query (back-off ids, per-run skips and skipped spaces each). */
export const KB_PURGE_MAX_SKIP_IDS = 1_000;
/** Busy outcomes of one space tolerated in a tick before the tick stops picking roots (defensive). */
export const KB_PURGE_MAX_BUSY_PER_SPACE = 3;

/** Restricts a pick to some tenants. Undefined (the production default) is the global sweep. For tests and operators only. */
export interface PurgeScope {
  tenantIds?: readonly string[];
}
const SWEEPER_TIMEOUT_MS = 60_000;

export type PurgeOutcome =
  | { kind: "idle" }
  /** A tree write or a restore holds the lock: it wins, the candidate is left for a later tick. */
  | { kind: "busy"; id: string; spaceId?: string }
  /** Restored (or otherwise no longer expired) between the pick and the locks. */
  | { kind: "stale"; id: string; spaceId?: string }
  | { kind: "failed"; id: string | null; code: string }
  | { kind: "purged"; id: string; pages: number; spaceDeleted: boolean };

export interface PurgeRunSummary {
  /** Exclusive transactions run in the tick (progress, skips and failures). */
  runs: number;
  /** The sweeper lock was held by another instance (nothing was attempted by this one). */
  lockHeld: boolean;
  pages: number;
  roots: number;
  spaces: number;
  skipped: number;
  failed: number;
  /** Failures by code (counts only), so a stuck cause is visible in the log. */
  failureCodes: Record<string, number>;
}

interface Backoff {
  failures: number;
  /** First tick number at which the candidate is tried again. */
  retryAtTick: number;
  slice: number;
}

/**
 * Purge of trashed pages and of the spaces of deleted projects and teams (ALY-42 AC-04, AC-24, D-15,
 * D-20, D-127).
 *
 * Retention: `KB_TRASH_RETENTION_DAYS` (default 30, `trash-config.ts`), measured from `deleted_at`
 * of the page (or `deleted_at` of the project, its team or the space row).
 *
 * One exclusive transaction (`KbSweeperLock`, `pg_try_advisory_xact_lock`) handles ONE candidate:
 *  1. bounded `lock_timeout`, pick the oldest expired trashed page that tops its expired part of
 *     the tree (global read);
 *  2. TRY-lock the space-tree advisory lock (the key every tree write takes) and the per-page lock
 *     (the one restore takes): when either is held a delete, move or RESTORE is running, so the
 *     candidate is skipped and a restore wins. After the locks the page is re-read: a restore that
 *     committed first left it live and nothing is purged;
 *  3. take a slice of at most 500 rows of its subtree, deepest first (descendants cascade; the slice
 *     is closed under descendants so the NO ACTION parent key holds), set `kb.purge = 'on'`
 *     (transaction local, in this transaction only), run every registered `PurgeContributor` in
 *     registration order, then delete the rows in one statement; `afterCommit` hooks run after commit
 *     and their failure never rolls the purge back. Steps of 3 live in `purge-rows.ts`, shared with
 *     the purge on demand (`purge-now.service.ts`); a short delete count rolls the slice back.
 * A space of a deleted project or team follows the same path for ALL its pages, and when none is
 * left the `kb_spaces` row goes too (its `proposed_space_id` references are cleared first). Only
 * PROJECT spaces are purged this way: company and personal spaces never are; an orphaned personal
 * space (D-127) keeps its content, and only its own trashed pages follow the normal retention.
 *
 * A failing candidate (for example a page that still has attachment rows before the attachments
 * contributor exists) rolls back, is counted and skipped for the run; it never blocks the others.
 * Logs carry counts and codes only. Every statement after the pick is scoped by the candidate's tenant.
 *
 * Back-off (per process, in memory): a candidate that fails (a contributor error, an expired transaction
 * P2028, a lock timeout, a count mismatch) is not retried for 2^failures ticks (capped at 96 ticks)
 * and its next slice HALVES (500, 250, ... 25), so a heavy root becomes lighter instead of timing out
 * forever and a permanently failing root cannot occupy the tick: failed attempts do not count against
 * the 40 progress runs (a separate hard cap of 200 attempts per tick bounds the cheap rollbacks).
 * A restarted process starts with an empty map (the cost is one extra failed attempt per root).
 * The map holds at most 5,000 entries (the entry due soonest is evicted); an entry is dropped when its
 * candidate is gone or stale, the halved slice is reset ONLY then (a full slice keeps the smaller size,
 * so a heavy root does not oscillate) and the failures counter steps down one per success. Only the
 * not-yet-due ids (at most 1,000) are sent to the pick query.
 *
 * Busy spaces: when a root is busy or stale its whole space is skipped for the rest of the tick (a tree
 * write or a restore is running there); more than 3 busy outcomes of one space end the root phase.
 *
 * Scope: every pick takes an optional `{ tenantIds }`. It is undefined in production (global sweep) and
 * exists so tests and operators can sweep their own tenants without picking, or failing on, rows of
 * others (the shared sweeper lock still serializes instances: a `null` result means the lock is held).
 *
 * Orphaned personal spaces (D-127): the departure never purges anything and live pages of an orphaned
 * space are never touched; the pick is by TRASHED page only and does not look at the space, so a page
 * that was already in the trash past the retention IS purged (normal trash purge still applies). Only
 * project spaces (deleted project or team) are ever purged as a space.
 *
 * Visibility: a trashed root larger than one slice is purged over several transactions, deepest
 * first, so for a short window readers who may write see a trash entry whose subtree is partly gone
 * (the pages left are still restorable as a batch member only through the root). The root is the
 * last row of its subtree to go. Hard-deleted project rows (no `projects` row) are NEVER purged: D-20
 * has no hard-delete route and a missing row has no timestamp to age; only `deleted_at` ages a space.
 * Inbox note: `kb_pages_release_refs` (page delete) updates `kb_spaces`, the capture flow locks the
 * space first and then the page (README, Inbox lock order); a 40P01 here rolls the batch back and the
 * back-off retries it, the capture flow retries once.
 *
 * Index note: the candidate pick filters on `deleted_at` without a tenant prefix and the only
 * existing index leads with `tenant_id`; a partial index on `deleted_at WHERE deleted_at IS NOT NULL`
 * needs a new migration folder (not part of this slice). The tick period (15 min) keeps the scan rare.
 */
@Injectable()
export class KbPurgeSweeper {
  private tickNo = 0;
  private readonly backoff = new Map<string, Backoff>();

  constructor(
    private readonly lock: KbSweeperLock,
    private readonly repository: KbTrashRepository,
    private readonly contributors: PurgeContributorRegistry,
    private readonly config: ConfigService,
  ) {}

  /** The retention in days, read at call time (a config change applies at the next tick). */
  retentionDays(): number {
    return parseTrashRetentionDays(this.config.get<string | number | undefined>(KB_TRASH_RETENTION_ENV));
  }

  /** Purges one slice of the next expired trashed page. `null` when another instance holds the sweeper lock. */
  async purgeNextRoot(
    skip: readonly string[] = [],
    options: PurgeScope & { skipSpaces?: readonly string[] } = {},
  ): Promise<PurgeOutcome | null> {
    const seen: { id: string | null } = { id: null };
    const retentionDays = this.retentionDays();
    let purgedIds: string[] = [];
    try {
      const outcome = await this.lock.runExclusive<PurgeOutcome>(
        KB_PURGE_SWEEPER_LOCK,
        async (tx) => {
          await this.repository.setLockTimeout(tx, PURGE_LOCK_TIMEOUT);
          const root = await this.repository.nextExpiredRoot(tx, {
            retentionDays,
            skip,
            ...(options.skipSpaces && options.skipSpaces.length > 0 ? { skipSpaces: options.skipSpaces } : {}),
            ...(options.tenantIds ? { tenantIds: options.tenantIds } : {}),
          });
          if (!root) return { kind: "idle" };
          seen.id = root.id;
          if (!(await this.repository.tryLockSpaceTree(tx, root.spaceId))) return { kind: "busy", id: root.id, spaceId: root.spaceId };
          if (!(await this.repository.tryLockPage(tx, root.id))) return { kind: "busy", id: root.id, spaceId: root.spaceId };
          // A restore that committed before the locks left the page live: nothing to purge.
          if (!(await this.repository.isExpiredTrashed(tx, { tenantId: root.tenantId, pageId: root.id, retentionDays }))) {
            return { kind: "stale", id: root.id, spaceId: root.spaceId };
          }
          const ids = await this.repository.collectSubtreeSlice(tx, {
            tenantId: root.tenantId,
            spaceId: root.spaceId,
            rootId: root.id,
            limit: this.sliceFor(root.id),
          });
          if (ids.length === 0) return { kind: "stale", id: root.id, spaceId: root.spaceId };
          await purgeRows(this.repository, this.contributors, tx, { tenantId: root.tenantId, spaceId: root.spaceId, ids, trashedOnly: true });
          purgedIds = ids;
          return { kind: "purged", id: root.id, pages: ids.length, spaceDeleted: false };
        },
        { timeoutMs: SWEEPER_TIMEOUT_MS },
      );
      if (outcome === null) return null;
      if (outcome.kind === "purged") await this.afterCommit(purgedIds);
      return outcome;
    } catch (error) {
      return { kind: "failed", id: seen.id, code: errorCode(error) };
    }
  }

  /** The same for the next space of a project or team deleted longer ago than the retention. */
  async purgeNextSpace(skip: readonly string[] = [], options: PurgeScope = {}): Promise<PurgeOutcome | null> {
    const seen: { id: string | null } = { id: null };
    const retentionDays = this.retentionDays();
    let purgedIds: string[] = [];
    try {
      const outcome = await this.lock.runExclusive<PurgeOutcome>(
        KB_PURGE_SWEEPER_LOCK,
        async (tx) => {
          await this.repository.setLockTimeout(tx, PURGE_LOCK_TIMEOUT);
          const space = await this.repository.nextExpiredSpace(tx, {
            retentionDays,
            skip,
            ...(options.tenantIds ? { tenantIds: options.tenantIds } : {}),
          });
          if (!space) return { kind: "idle" };
          seen.id = space.id;
          if (!(await this.repository.tryLockSpaceTree(tx, space.id))) return { kind: "busy", id: space.id };
          if (!(await this.repository.isExpiredSpace(tx, { tenantId: space.tenantId, spaceId: space.id, retentionDays }))) {
            return { kind: "stale", id: space.id };
          }
          const ids = await this.repository.collectSpaceSlice(tx, {
            tenantId: space.tenantId,
            spaceId: space.id,
            limit: this.sliceFor(space.id),
          });
          if (ids.length > 0) {
            await purgeRows(this.repository, this.contributors, tx, { tenantId: space.tenantId, spaceId: space.id, ids, trashedOnly: false });
            purgedIds = ids;
          }
          let spaceDeleted = false;
          if (!(await this.repository.spaceHasPages(tx, space.tenantId, space.id))) {
            await this.repository.enablePurgeFlag(tx);
            await this.repository.releaseSpaceReferences(tx, space.tenantId, space.id);
            spaceDeleted = await this.repository.deleteSpace(tx, space.tenantId, space.id);
          }
          return { kind: "purged", id: space.id, pages: ids.length, spaceDeleted };
        },
        { timeoutMs: SWEEPER_TIMEOUT_MS },
      );
      if (outcome === null) return null;
      if (outcome.kind === "purged") await this.afterCommit(purgedIds);
      return outcome;
    } catch (error) {
      return { kind: "failed", id: seen.id, code: errorCode(error) };
    }
  }

  /** Bounded drain: trashed pages first, then spaces of deleted projects and teams. */
  async runOnce(options: PurgeScope = {}): Promise<PurgeRunSummary> {
    this.tickNo += 1;
    const summary: PurgeRunSummary = {
      runs: 0,
      lockHeld: false,
      pages: 0,
      roots: 0,
      spaces: 0,
      skipped: 0,
      failed: 0,
      failureCodes: {},
    };
    // Only candidates that are NOT yet due are sent to the pick (bounded); due ones are simply eligible.
    const notDue = [...this.backoff.entries()]
      .filter(([, b]) => b.retryAtTick > this.tickNo)
      .sort((a, b) => b[1].retryAtTick - a[1].retryAtTick)
      .map(([id]) => id)
      .slice(0, KB_PURGE_MAX_SKIP_IDS);
    const skipRoots: string[] = [...notDue];
    const skipSpacePurges: string[] = [...notDue];
    const skipSpaces: string[] = []; // spaces whose roots are not picked again in this tick
    const busyBySpace = new Map<string, number>();
    const add = (list: string[], id: string) => {
      if (list.length < KB_PURGE_MAX_SKIP_IDS && !list.includes(id)) list.push(id);
    };
    let progress = 0;
    const fail = (id: string | null, code: string, skip: string[]): boolean => {
      summary.failed += 1;
      summary.failureCodes[code] = (summary.failureCodes[code] ?? 0) + 1;
      this.logFailure(code);
      if (!id) return false; // a failure before any pick (database down): stop the tick
      this.recordFailure(id);
      add(skip, id);
      return true;
    };
    while (progress < KB_PURGE_RUNS_PER_TICK && summary.runs < KB_PURGE_ATTEMPTS_PER_TICK) {
      summary.runs += 1;
      const root = await this.purgeNextRoot(skipRoots, { ...options, skipSpaces });
      if (root === null) {
        summary.lockHeld = true; // another instance is sweeping
        break;
      }
      if (root.kind === "purged") {
        summary.pages += root.pages;
        summary.roots += 1;
        progress += 1;
        this.recordSuccess(root.id, root.pages, false);
        continue;
      }
      if (root.kind === "busy" || root.kind === "stale") {
        summary.skipped += 1;
        add(skipRoots, root.id);
        if (root.kind === "stale") this.backoff.delete(root.id);
        if (root.spaceId) {
          // the whole space is left for the rest of the tick (a tree write or a restore is running there)
          add(skipSpaces, root.spaceId);
          const busy = (busyBySpace.get(root.spaceId) ?? 0) + 1;
          busyBySpace.set(root.spaceId, busy);
          if (busy > KB_PURGE_MAX_BUSY_PER_SPACE) break;
        }
        continue;
      }
      if (root.kind === "failed") {
        if (fail(root.id, root.code, skipRoots)) continue;
        break;
      }
      const space = await this.purgeNextSpace(skipSpacePurges, options);
      if (space === null) {
        summary.lockHeld = true;
        break;
      }
      if (space.kind === "idle") break;
      if (space.kind === "purged") {
        summary.pages += space.pages;
        if (space.spaceDeleted) summary.spaces += 1;
        progress += 1;
        this.recordSuccess(space.id, space.pages, space.spaceDeleted);
        continue;
      }
      if (space.kind === "failed") {
        if (fail(space.id, space.code, skipSpacePurges)) continue;
        break;
      }
      summary.skipped += 1;
      add(skipSpacePurges, space.id);
      if (space.kind === "stale") this.backoff.delete(space.id);
    }
    return summary;
  }

  /** Slice size of a candidate: the full batch, or the halved size kept until the candidate is gone. */
  private sliceFor(id: string): number {
    return this.backoff.get(id)?.slice ?? KB_PURGE_PAGES_PER_BATCH;
  }

  private recordFailure(id: string): void {
    const previous = this.backoff.get(id);
    const failures = (previous?.failures ?? 0) + 1;
    const delay = Math.min(2 ** failures, KB_PURGE_MAX_BACKOFF_TICKS);
    if (!previous && this.backoff.size >= KB_PURGE_BACKOFF_MAX_ENTRIES) this.evictOne();
    this.backoff.set(id, {
      failures,
      retryAtTick: this.tickNo + delay,
      slice: Math.max(KB_PURGE_MIN_SLICE, Math.floor((previous?.slice ?? KB_PURGE_PAGES_PER_BATCH) / 2)),
    });
  }

  /**
   * A purge that made progress. The halved slice is reset ONLY when the candidate is gone (it purged
   * fewer rows than its slice, or the space row was deleted); a full slice keeps the smaller size so a
   * heavy root does not oscillate between 500 and 250. The failures counter steps down one per success.
   */
  private recordSuccess(id: string, pages: number, spaceDeleted: boolean): void {
    const entry = this.backoff.get(id);
    if (!entry) return;
    if (spaceDeleted || pages < entry.slice) {
      this.backoff.delete(id);
      return;
    }
    this.backoff.set(id, { ...entry, failures: Math.max(0, entry.failures - 1), retryAtTick: this.tickNo });
  }

  /** Cap of the map: drops the entry that would be retried soonest (it loses only its slice memory). */
  private evictOne(): void {
    let victim: string | null = null;
    let soonest = Infinity;
    for (const [id, entry] of this.backoff) {
      if (entry.retryAtTick < soonest) {
        soonest = entry.retryAtTick;
        victim = id;
      }
    }
    if (victim !== null) this.backoff.delete(victim);
  }

  /** Entries of the back-off map (tests and the tick log). */
  backoffSize(): number {
    return this.backoff.size;
  }

  /** Every 15 minutes. Never throws out of the timer; logs counts and codes only. */
  @Cron("*/15 * * * *")
  async tick(): Promise<void> {
    try {
      const summary = await this.runOnce();
      if (summary.pages > 0 || summary.spaces > 0 || summary.skipped > 0 || summary.failed > 0) {
        LoggerService.logInfo("kb purge sweeper run", {
          service: "KbPurgeSweeper",
          method: "tick",
          data: { ...summary, backedOff: this.backoff.size },
        });
      }
    } catch (error) {
      this.logFailure(errorCode(error));
    }
  }

  /** Contributor `afterCommit` hooks (`purge-rows.ts`); a failure is logged as `AFTER_COMMIT_<code>` and never undoes the purge. */
  private afterCommit(ids: readonly string[]): Promise<void> {
    return runAfterCommit(this.contributors, ids, (code) => this.logFailure(code));
  }

  private logFailure(code: string): void {
    try {
      LoggerService.logError("kb purge sweeper failed", {
        service: "KbPurgeSweeper",
        method: "purge",
        data: { code },
      });
    } catch {
      // logging must never throw out of the timer
    }
  }
}
