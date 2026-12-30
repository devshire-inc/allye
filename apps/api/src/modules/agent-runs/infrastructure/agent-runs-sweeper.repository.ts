import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { retentionDeleteRuns } from "../../live/infrastructure/live-requests-retention.js";

/**
 * Queries of the expiry, lost-subagent and retention sweeper (ALY-201.7). They are cross-user by nature (the sweeper
 * serves every tenant), so they live apart from `agent-runs.repository.ts`, whose per-user scope audit does not apply.
 * Every method is BOUNDED by `limit`, runs on the sweeper transaction `tx` and gets every time as a Date computed from
 * the injected application clock (columns are Timestamp(3) written with that clock, never the database now()).
 * Rows that are returned carry tenant and user so the sweeper can publish per run. Ids only; no content.
 */
export interface EndedRunRef {
  id: string;
  tenantId: string;
  userId: string;
}

const RUN_REF_SELECT = { id: true, tenant_id: true, user_id: true } as const;

type Tx = Prisma.TransactionClient;

/** Runs examined per `deleteHistoryBeyondPerRun` call (one DELETE each), so a call stays bounded. */
export const RUNS_PER_CALL = 20;

@Injectable()
export class AgentRunsSweeperRepository {
  /** BR-09, D-09: open runs whose hook credential is revoked, or expired (sliding or absolute) at `now`. */
  async endRunsWithDeadCredential(tx: Tx, args: { now: Date; limit: number }): Promise<EndedRunRef[]> {
    const where: Prisma.AgentRunWhereInput = {
      ended_at: null,
      hook_credential: {
        is: { OR: [{ revoked_at: { not: null } }, { expires_at: { lte: args.now } }, { absolute_expires_at: { lte: args.now } }] },
      },
    };
    return this.endMatching(tx, where, { now: args.now, reason: "revoked", limit: args.limit });
  }

  /**
   * BR-06, D-07, ALY-216 D-10: open runs silent on the SERVER receive time `received_at` (never the client `at`). A
   * `working` or `started` run ends when `received_at <= workingCutoff`; an `idle` run when `received_at <= idleCutoff`;
   * a `waiting_input` or `error` run when `received_at <= quietCutoff`.
   */
  async endSilentRuns(
    tx: Tx,
    args: { now: Date; workingCutoff: Date; quietCutoff: Date; idleCutoff: Date; limit: number },
  ): Promise<EndedRunRef[]> {
    const where: Prisma.AgentRunWhereInput = {
      ended_at: null,
      OR: [
        { state: { in: ["working", "started"] }, received_at: { lte: args.workingCutoff } },
        { state: "idle", received_at: { lte: args.idleCutoff } },
        { state: { in: ["waiting_input", "error"] }, received_at: { lte: args.quietCutoff } },
      ],
    };
    return this.endMatching(tx, where, { now: args.now, reason: "expired", limit: args.limit });
  }

  /**
   * BR-11: running subagents with `last_event_at <= silenceCutoff`, or whose run is `ended`, become `lost`
   * (`ended_at` = now, outcome untouched). Returns the number of subagents changed.
   */
  async markLostSubagents(tx: Tx, args: { now: Date; silenceCutoff: Date; limit: number }): Promise<number> {
    const where: Prisma.AgentSubagentWhereInput = {
      state: "running",
      OR: [{ last_event_at: { lte: args.silenceCutoff } }, { run: { is: { state: "ended" } } }],
    };
    const rows = await tx.agentSubagent.findMany({ where, select: { id: true }, orderBy: { last_event_at: "asc" }, take: args.limit });
    if (rows.length === 0) return 0;
    const result = await tx.agentSubagent.updateMany({
      where: { id: { in: rows.map((r) => r.id) }, ...where },
      data: { state: "lost", ended_at: args.now },
    });
    return result.count;
  }

  /**
   * BR-08: ended runs with `ended_at <= endedCutoff`; subagents and history go with them (cascade). Open runs are never matched.
   * ALY-268 AC-16: their Live requests and audit rows are removed first, in the same transaction, through the security-definer
   * retention function (the audit table has no foreign key and refuses a plain DELETE).
   */
  async deleteExpiredRuns(tx: Tx, args: { endedCutoff: Date; limit: number }): Promise<number> {
    const where: Prisma.AgentRunWhereInput = { state: "ended", ended_at: { not: null, lte: args.endedCutoff } };
    const rows = await tx.agentRun.findMany({ where, select: { id: true }, orderBy: { ended_at: "asc" }, take: args.limit });
    if (rows.length === 0) return 0;
    await retentionDeleteRuns(tx, rows.map((r) => r.id));
    const result = await tx.agentRun.deleteMany({ where: { id: { in: rows.map((r) => r.id) }, ...where } });
    return result.count;
  }

  /** BR-08, ALY-257 D-09: history rows with `received_at <= cutoff` of ENDED runs; an open run is never swept. */
  async deleteOldHistory(tx: Tx, args: { cutoff: Date; limit: number }): Promise<number> {
    const where: Prisma.AgentRunEventWhereInput = { received_at: { lte: args.cutoff }, run: { is: { ended_at: { not: null } } } };
    const rows = await tx.agentRunEvent.findMany({ where, select: { id: true }, orderBy: { received_at: "asc" }, take: args.limit });
    if (rows.length === 0) return 0;
    const result = await tx.agentRunEvent.deleteMany({ where: { id: { in: rows.map((r) => r.id) }, ...where } });
    return result.count;
  }

  /**
   * ALY-257 D-09: history rows beyond the latest `keep` of each ENDED run (newest by `received_at`, then id); an open run is
   * excluded from the narrowing and from the DELETE. `task` rows are neither counted nor deleted (own sub-cap), mirroring
   * `trimHistory`. Narrowed first: only runs with more than `keep` non-task rows (GROUP BY run_id, served by the
   * (run_id, received_at) index), at most RUNS_PER_CALL of them. For each, ONE statement ranks that run's rows and deletes
   * the surplus oldest-first; the rank filter and the delete are the same statement. Bound parameters only.
   */
  async deleteHistoryBeyondPerRun(tx: Tx, args: { keep: number; limit: number }): Promise<number> {
    const heavy = await tx.agentRunEvent.groupBy({
      by: ["run_id"],
      where: { kind: { not: "task" }, run: { is: { ended_at: { not: null } } } },
      having: { id: { _count: { gt: args.keep } } },
      orderBy: { run_id: "asc" },
      take: RUNS_PER_CALL,
    });
    let deleted = 0;
    for (const run of heavy) {
      const remaining = args.limit - deleted;
      if (remaining <= 0) break;
      deleted += await tx.$executeRaw(Prisma.sql`
        DELETE FROM "agent_run_events" WHERE "id" IN (
          SELECT ranked."id" FROM (
            SELECT e."id", e."received_at", row_number() OVER (ORDER BY e."received_at" DESC, e."id" DESC) AS "rank"
            FROM "agent_run_events" e
            WHERE e."run_id" = ${run.run_id} AND e."kind" <> 'task'
              AND EXISTS (SELECT 1 FROM "agent_runs" r WHERE r."id" = e."run_id" AND r."ended_at" IS NOT NULL)
          ) AS ranked
          WHERE ranked."rank" > ${args.keep}
          ORDER BY ranked."received_at" ASC, ranked."id" ASC
          LIMIT ${remaining})`);
    }
    return deleted;
  }

  /** Ends one bounded batch: the update repeats the filter, so a row that changed since the read is left alone. */
  private async endMatching(
    tx: Tx,
    where: Prisma.AgentRunWhereInput,
    args: { now: Date; reason: "expired" | "revoked"; limit: number },
  ): Promise<EndedRunRef[]> {
    const rows = await tx.agentRun.findMany({ where, select: RUN_REF_SELECT, orderBy: { received_at: "asc" }, take: args.limit });
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    await tx.agentRun.updateMany({
      where: { id: { in: ids }, ...where },
      data: { state: "ended", state_since: args.now, ended_at: args.now, end_reason: args.reason },
    });
    // Only rows the update really ended count and get published (a row changed since the read is skipped by the
    // repeated filter). Re-read instead of UPDATE ... RETURNING: Date parameters of raw SQL on Timestamp(3) without
    // time zone are not guaranteed to round-trip like Prisma's own writes, and this needs none. An open row cannot match
    // (ended_at was null), so ended_at = now with this reason identifies exactly this statement's rows.
    const ended = await tx.agentRun.findMany({
      where: { id: { in: ids }, state: "ended", ended_at: args.now, end_reason: args.reason },
      select: RUN_REF_SELECT,
    });
    return ended.map((r) => ({ id: r.id, tenantId: r.tenant_id, userId: r.user_id }));
  }
}
