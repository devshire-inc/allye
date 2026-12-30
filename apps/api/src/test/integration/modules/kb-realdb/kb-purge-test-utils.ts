import type { PrismaClient } from "@prisma/client";
import { KbPurgeSweeper, PurgeOutcome, PurgeRunSummary } from "../../../../modules/kb/trash/purge.sweeper.js";

/**
 * Helpers of the kb-realdb trash and purge specs. CI runs plain `jest` (parallel workers), so every
 * spec creates its OWN tenant(s) and picks with `{ tenantIds }`, and a `null` answer (the shared
 * sweeper lock is held by another worker) is retried after a short delay instead of ending a drain.
 */

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const MAX_LOCK_RETRIES = 40;

export interface PurgeUntilArgs {
  sweeper: KbPurgeSweeper;
  tenantIds: string[];
  /** `roots` (default) picks trashed pages, `spaces` picks spaces of deleted projects and teams. */
  mode?: "roots" | "spaces";
  /** Stops after the first outcome the predicate accepts (that outcome is included). Default: until idle. */
  until?: (outcome: PurgeOutcome) => boolean;
  /** Ids already known to be stuck. */
  skip?: string[];
  maxRuns?: number;
}

/**
 * Runs purge picks scoped to the tenants until the target outcome is seen or the scope is idle.
 * Non-purged candidates (busy, stale, failed) are pushed to the skip list so they are not picked
 * again; a `null` (lock held elsewhere) is retried with a short delay, bounded.
 */
export async function purgeUntil(args: PurgeUntilArgs): Promise<PurgeOutcome[]> {
  const { sweeper, tenantIds } = args;
  const outcomes: PurgeOutcome[] = [];
  const skip = [...(args.skip ?? [])];
  let retries = 0;
  for (let runs = 0; runs < (args.maxRuns ?? 60); ) {
    const out =
      args.mode === "spaces"
        ? await sweeper.purgeNextSpace(skip, { tenantIds })
        : await sweeper.purgeNextRoot(skip, { tenantIds });
    if (out === null) {
      if (++retries > MAX_LOCK_RETRIES) throw new Error("the kb purge sweeper lock stayed held by another worker");
      await sleep(100 + retries * 50);
      continue;
    }
    runs += 1;
    if (out.kind === "idle") break;
    outcomes.push(out);
    if (out.kind !== "purged") skip.push(out.id ?? "");
    if (args.until?.(out)) break;
  }
  return outcomes;
}

/** One scoped pick, retried while the sweeper lock is held elsewhere. */
export async function purgeNextRootScoped(sweeper: KbPurgeSweeper, tenantIds: string[], skip: string[] = []): Promise<PurgeOutcome> {
  for (let attempt = 1; attempt <= MAX_LOCK_RETRIES; attempt++) {
    const out = await sweeper.purgeNextRoot(skip, { tenantIds });
    if (out !== null) return out;
    await sleep(100 + attempt * 50);
  }
  throw new Error("the kb purge sweeper lock stayed held by another worker");
}

/** One scoped tick, retried while the sweeper lock is held elsewhere. */
export async function runOnceScoped(sweeper: KbPurgeSweeper, tenantIds: string[]): Promise<PurgeRunSummary> {
  for (let attempt = 1; attempt <= MAX_LOCK_RETRIES; attempt++) {
    const summary = await sweeper.runOnce({ tenantIds });
    if (!summary.lockHeld) return summary;
    await sleep(100 + attempt * 50);
  }
  throw new Error("the kb purge sweeper lock stayed held by another worker");
}

/**
 * A one-shot latch between a held operation and the test: the held side calls `enter()` once it holds
 * its locks and then awaits `opened`; the test awaits `entered`, starts the other side and calls
 * `release()`. Releasing twice is harmless (an `afterEach` may release whatever a failed test left held).
 */
export interface Gate {
  entered: Promise<void>;
  enter(): void;
  opened: Promise<void>;
  release(): void;
}

export function gate(): Gate {
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => (enter = resolve));
  let release!: () => void;
  const opened = new Promise<void>((resolve) => (release = resolve));
  return { entered, enter, opened, release };
}

/**
 * Sessions queued (not granted) on the space-tree lock of `spaceId`: the transaction advisory lock of
 * `KbPagesRepository.lockSpaceTree`, `hashtextextended(spaceId, 0)`, which pg_locks shows as classid =
 * high half, objid = low half, objsubid = 1. Specs use random space ids, so another worker's waiter
 * never matches.
 */
export async function spaceTreeWaiters(db: Pick<PrismaClient, "$queryRaw">, spaceId: string): Promise<number> {
  const rows = await db.$queryRaw<Array<{ n: number }>>`
    SELECT count(*)::int AS n FROM pg_locks l
     WHERE l.locktype = 'advisory' AND NOT l.granted AND l.objsubid = 1
       AND l.classid = ((hashtextextended(${spaceId}::text, 0) >> 32) & 4294967295)::oid
       AND l.objid = (hashtextextended(${spaceId}::text, 0) & 4294967295)::oid`;
  return rows[0]?.n ?? 0;
}

/**
 * Polls until a session queues on the space-tree lock of `spaceId` (true) or `stop()` says the other
 * side already settled without queueing (false). The caller then releases its held side at once, well
 * within the 2 s `lock_timeout` of the queued one (ALY-158 R8). `maxPolls` only guards against a hang:
 * nothing asserts how long the wait took.
 */
export async function waitForSpaceTreeWaiter(
  db: Pick<PrismaClient, "$queryRaw">,
  spaceId: string,
  stop: () => boolean,
  maxPolls = 500,
): Promise<boolean> {
  for (let poll = 0; poll < maxPolls && !stop(); poll++) {
    if ((await spaceTreeWaiters(db, spaceId)) > 0) return true;
    await sleep(20);
  }
  return false;
}

/**
 * Is the kb_core MIGRATION (triggers, partial indexes, CHECKs) present? The ALY-42.16 harness applies the
 * objects `prisma db push` cannot create (kb-db.harness.ts), so this is `true` on the CI database and
 * `false` only without a database (the specs are skipped then anyway). Synchronous: jest registers `it`
 * / `it.skip` before any async hook runs.
 */
export { kbCoreMigrationApplied } from "./kb-db.harness.js";
