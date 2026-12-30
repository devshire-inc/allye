import { Injectable, OnModuleInit, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { kbLimitExceeded } from "../kb.errors.js";
import { KbSaveEvent, KbSaveHook, KbSaveHookRegistry, KbSaveKind } from "../pages/save-hooks.js";
import { KbLimitsConfig } from "./kb-limits-config.js";
import { KB_LIMIT_NAMES } from "./kb-limits.js";

/**
 * Daily caps as SAVE HOOKS (ALY-42 D-19, D-121, BR-12, AC-34, AC-44). There are no counters: every
 * number is counted from `kb_page_versions` and `kb_page_events` inside the write's own transaction,
 * AFTER the write (the new row is already in the table), so the verdict is exact across instances and
 * a refusal rolls the whole write back (the hook registry contract: a throwing hook aborts the save).
 * `pages/versions` services are untouched: caps are registered like any other hook, after
 * `trashed-guard` and before `links`.
 *
 * AGENT CAPS ARE STRICT UNDER CONCURRENCY. Counting alone is a check-then-act race between two
 * transactions of one actor in different spaces/pages (each sees cap-1 and both commit). So for the
 * agent source the hook takes `pg_advisory_xact_lock(hashtextextended('kb-agent-caps:{tenant}:{actor}', 0))`
 * BEFORE counting; the lock is held to commit, so the second transaction counts after the first
 * committed. LOCK ORDER (documented here only, no migration): the page lock / space-tree lock a write
 * already holds comes FIRST, the actor lock LAST, and nothing is locked after it; the hook is the last
 * locking step of a transaction (links and dirty marks take row locks of the same page only), so no cycle
 * is possible. Not needed for the per-page daily cap (the page lock serializes writers of a page).
 * The per-user daily BYTES cap takes no lock: it bounds growth, it is not a quota.
 *
 * ATTRIBUTION (D-21): see source-context.ts. Caps count what is committed (a refused write rolls back and counts nothing), an
 * actor id is the user, not the client (a user with several delegation clients shares one agent budget).
 *
 * UTC DAY. "Today" is the UTC calendar day of the injected clock (`Date.now` in production). Row
 * timestamps come from the database clock (`NOW_UTC`); the two clocks can disagree by their skew, which
 * only matters for a write within that skew of 00:00 UTC.
 *
 * Statement cost (all use existing indexes, no migration):
 *  - versions per page per day: `kb_page_versions` by `page_id` (leading column of the unique
 *    `(page_id, version)` index) with `version > latest - (cap + 1)` AND `started_at` in the day: today's
 *    rows are always among the last cap + 1 versions (a refused write rolls back), so the scan is at most
 *    cap + 1 index entries whatever the page's history;
 *  - user bytes per day: the user's rows of today through `(tenant_id, actor_id, last_save_at)` (started
 *    today implies last saved today), newest first, at most `BYTES_SCAN_ROWS` rows, sizes by
 *    `pg_column_size(content_md)` (stored size, no detoast); past the scan bound the cap is judged on the
 *    most recent rows, so it can only be reached sooner, never missed;
 *  - agent creates / moves: `kb_page_events (tenant_id, actor_id, source, at)` range scan, `type` filtered;
 *  - agent distinct pages: `kb_page_versions (tenant_id, actor_id, last_save_at)` range, `source` filtered,
 *    run ONLY when the page is new to the actor's set today (a one-row probe by `page_id` first).
 *    NOTE FOR THE FINAL MIGRATION (not added here): `(page_id, started_at)` on `kb_page_versions` would
 *    make the first query O(rows of today) for pages with a long history.
 *
 * WHAT COUNTS (decisions):
 *  - versions per page per day counts NEW rows created today by `started_at`: every source, restores
 *    (`restored_from` rows), merged saves, section writes and the saves that follow an owner close each
 *    create a row; a save that CONTINUES the open session updates a row and adds none (so the 201st row
 *    is the refused one: exactly the cap is accepted). The MIGRATION source is NOT exempt (AC-34 exempts
 *    it from per-user RATES only); its imported versions carry historical timestamps, so they do not
 *    fall into today by construction. A redaction creates no row and is exempt (a security operation
 *    must always be possible).
 *  - agent creates: `created` events of the actor with source agent today; agent moves: `moved` events
 *    (a reorder inside one parent is a move: it writes an event).
 *  - agent DISTINCT pages written or restored: distinct `page_id` of version rows with source agent and
 *    `actor_id` whose `last_save_at` is today (a continued session counts the day it was last saved), so a
 *    create, a save, a section write and a version restore (`restored_from` row) all count, once per page.
 *    `mission_ref` is never read: rotating references cannot raise any cap (D-21).
 *  - `untrash` (restoring a page from the trash) is NOT revision-producing: it adds no version, no
 *    revision and no cap count (obligation recorded by ALY-42.10). The trash routes are not delegated to
 *    the MCP (AC-36), so the agent source cannot reach them; AC-44 "restores pages" is the version restore.
 */
const VERSION_ROW_KINDS: ReadonlySet<KbSaveKind> = new Set<KbSaveKind>([
  "create",
  "save",
  "section",
  "restore",
  "copy",
  "migration",
]);
const AGENT_PAGE_KINDS: ReadonlySet<KbSaveKind> = new Set<KbSaveKind>(["create", "copy", "save", "section", "restore"]);
const AGENT_CREATE_KINDS: ReadonlySet<KbSaveKind> = new Set<KbSaveKind>(["create", "copy"]);

const DAY_MS = 24 * 60 * 60 * 1000;
/** Newest rows of a user summed by the daily bytes cap (bounds the statement; see header). */
export const BYTES_SCAN_ROWS = 5_000;

export type KbClock = () => number;

/** `[start, end)` of the UTC calendar day of `nowMs`. */
export function utcDayWindow(nowMs: number): { start: Date; end: Date } {
  const start = Math.floor(nowMs / DAY_MS) * DAY_MS;
  return { start: new Date(start), end: new Date(start + DAY_MS) };
}

function capReached(limit: string, cap: number, hint: string) {
  return kbLimitExceeded(limit, { hint, details: { cap } });
}

/** `daily-caps`: version rows per page per UTC day (AC-34). */
export class KbDailyCapsHook implements KbSaveHook {
  readonly name = "daily-caps";

  constructor(
    private readonly cap: () => number,
    private readonly clock: KbClock = Date.now,
    /** Per-user bytes of version rows per UTC day; omitted = no bytes cap (hand-built tests). */
    private readonly bytesCap: (() => number) | null = null,
  ) {}

  async run(tx: Prisma.TransactionClient, event: KbSaveEvent): Promise<void> {
    if (!VERSION_ROW_KINDS.has(event.kind)) return;
    const cap = this.cap();
    const { start, end } = utcDayWindow(this.clock());
    // Rows of today are among the last cap + 1 versions of the page: bound the index scan by version.
    const floor = event.version - (cap + 1);
    const rows = await tx.$queryRaw<Array<{ n: number }>>(Prisma.sql`
      SELECT COUNT(*)::int AS n
        FROM kb_page_versions
       WHERE page_id = ${event.pageId} AND tenant_id = ${event.tenantId}
         AND version > ${floor}
         AND started_at >= ${start} AND started_at < ${end}`);
    if ((rows[0]?.n ?? 0) > cap) {
      throw capReached(
        KB_LIMIT_NAMES.versionsPerPagePerDay,
        cap,
        `A page keeps at most ${cap} new versions per day. Try again tomorrow.`,
      );
    }
    if (this.bytesCap) {
      const limit = this.bytesCap();
      const sums = await tx.$queryRaw<Array<{ bytes: bigint | number }>>(Prisma.sql`
        SELECT COALESCE(SUM(b), 0)::bigint AS bytes
          FROM (SELECT pg_column_size(content_md) AS b
                  FROM kb_page_versions
                 WHERE tenant_id = ${event.tenantId} AND actor_id = ${event.source.actorUserId}
                   AND last_save_at >= ${start} AND last_save_at < ${end}
                   AND started_at >= ${start} AND started_at < ${end}
                 ORDER BY last_save_at DESC
                 LIMIT ${BYTES_SCAN_ROWS}) recent`);
      if (Number(sums[0]?.bytes ?? 0) > limit) {
        throw capReached(
          KB_LIMIT_NAMES.versionBytesPerDay,
          limit,
          "Too much content was saved today by this account. Try again tomorrow.",
        );
      }
    }
  }
}

/** `agent-caps`: creates, moves and distinct pages written or restored per agent actor per UTC day (AC-44). */
export class KbAgentCapsHook implements KbSaveHook {
  readonly name = "agent-caps";

  constructor(
    private readonly caps: () => { creates: number; moves: number; pages: number },
    private readonly clock: KbClock = Date.now,
  ) {}

  async run(tx: Prisma.TransactionClient, event: KbSaveEvent): Promise<void> {
    if (event.source.source !== "agent") return;
    const counts =
      AGENT_CREATE_KINDS.has(event.kind) || event.kind === "move" || AGENT_PAGE_KINDS.has(event.kind);
    if (!counts) return;
    const caps = this.caps();
    const { start, end } = utcDayWindow(this.clock());
    const actorId = event.source.actorUserId;
    // Serialize the actor's cap decisions across transactions and spaces (see the header: strict caps).
    await tx.$executeRaw(Prisma.sql`
      SELECT pg_advisory_xact_lock(hashtextextended(${`kb-agent-caps:${event.tenantId}:${actorId}`}::text, 0))`);

    if (AGENT_CREATE_KINDS.has(event.kind)) {
      const n = await this.countEvents(tx, event.tenantId, actorId, "created", start, end);
      if (n > caps.creates) {
        throw capReached(
          KB_LIMIT_NAMES.agentCreatesPerDay,
          caps.creates,
          `An agent creates at most ${caps.creates} pages per day. A person can create more, or try again tomorrow.`,
        );
      }
    }
    if (event.kind === "move") {
      const n = await this.countEvents(tx, event.tenantId, actorId, "moved", start, end);
      if (n > caps.moves) {
        throw capReached(
          KB_LIMIT_NAMES.agentMovesPerDay,
          caps.moves,
          `An agent moves at most ${caps.moves} pages per day. A person can move more, or try again tomorrow.`,
        );
      }
    }
    if (AGENT_PAGE_KINDS.has(event.kind)) {
      // Probe first: when this page already has another agent row of the actor today the set did not grow.
      const known = await tx.$queryRaw<Array<{ one: number }>>(Prisma.sql`
        SELECT 1 AS one FROM kb_page_versions
         WHERE page_id = ${event.pageId} AND tenant_id = ${event.tenantId}
           AND actor_id = ${actorId} AND source = 'agent'::"KbSource"
           AND version <> ${event.version}
           AND last_save_at >= ${start} AND last_save_at < ${end}
         LIMIT 1`);
      if (known.length > 0) return;
      const rows = await tx.$queryRaw<Array<{ n: number }>>(Prisma.sql`
        SELECT COUNT(DISTINCT page_id)::int AS n
          FROM kb_page_versions
         WHERE tenant_id = ${event.tenantId} AND actor_id = ${actorId} AND source = 'agent'::"KbSource"
           AND last_save_at >= ${start} AND last_save_at < ${end}`);
      if ((rows[0]?.n ?? 0) > caps.pages) {
        throw capReached(
          KB_LIMIT_NAMES.agentPagesPerDay,
          caps.pages,
          `An agent writes or restores at most ${caps.pages} different pages per day. A person can keep editing, or try again tomorrow.`,
        );
      }
    }
  }

  private async countEvents(
    tx: Prisma.TransactionClient,
    tenantId: string,
    actorId: string,
    type: string,
    start: Date,
    end: Date,
  ): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ n: number }>>(Prisma.sql`
      SELECT COUNT(*)::int AS n
        FROM kb_page_events
       WHERE tenant_id = ${tenantId} AND actor_id = ${actorId} AND source = 'agent'::"KbSource"
         AND type = ${type} AND at >= ${start} AND at < ${end}`);
    return rows[0]?.n ?? 0;
  }
}

/** Registers both hooks before the registry seals at application bootstrap. */
@Injectable()
export class KbCapsHooksRegistrar implements OnModuleInit {
  constructor(
    private readonly hooks: KbSaveHookRegistry,
    @Optional() private readonly limits: KbLimitsConfig = new KbLimitsConfig(),
  ) {}

  onModuleInit(): void {
    const v = this.limits.values;
    this.hooks.register(new KbDailyCapsHook(() => v.versionsPerPagePerDay, Date.now, () => v.versionBytesPerUserPerDay));
    this.hooks.register(
      new KbAgentCapsHook(() => ({ creates: v.agentCreatesPerDay, moves: v.agentMovesPerDay, pages: v.agentPagesPerDay })),
    );
  }
}
