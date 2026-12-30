import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { MAX_TASK_ROWS_PER_RUN } from "../../agent-runs/agent-run-state-machine.js";

/**
 * Reads of GET /api/live (ALY-202.2). Every query carries tenant_id; run and event reads also carry the user id
 * of the principal (BR-01). Each method is ONE batched query whatever the number of runs or tasks (AC-14); rows of
 * any team are returned on purpose, readability is decided afterwards by ProjectAccessService. Read-only except the
 * `task` history rows of ALY-257.6 (insertTaskRows, updateTaskRow).
 */

export interface LiveRunRow {
  id: string;
  agent_kind: string;
  short_id: string | null;
  role: string | null;
  bridge_mode: string | null;
  state: string;
  state_since: Date;
  started_at: Date;
  last_event_at: Date;
  ended_at: Date | null;
  end_reason: string | null;
  current_tool: string | null;
  note_code: string | null;
  spec_id: string | null;
  task_id: string | null;
  binding_source: string | null;
  gates: unknown;
  // ALY-262 AC-08: session label, its source and the working directory basename (texts, nulled when Detailed Live goes off).
  label: string | null;
  label_source: string | null;
  cwd_base: string | null;
  /** ALY-262 AC-13: state transitions of the run (a counter, never text). */
  state_flips: number;
  /** ALY-262 AC-16: the pull request number (metadata, never text). */
  pr_number: number | null;
  /** ALY-262 AC-11: the run-level trail `{items, verbs}` as stored. */
  activity: unknown;
  hook_credential: { device_name: string } | null;
}

export interface LiveSubagentRow {
  id: string;
  run_id: string;
  client_agent_id: string;
  /** ALY-262.7: the step segment of the agent id (0 first); (run_id, client_agent_id, segment) is unique. */
  segment: number;
  agent_type: string;
  role: string | null;
  task_id: string | null;
  state: string;
  outcome: string | null;
  outcome_code: string | null;
  started_at: Date;
  ended_at: Date | null;
  last_tool: string | null;
  last_event_at: Date;
  // ALY-257: crew-step texts and chips, stored once on the subagent and joined at read (never in a history payload).
  description: string | null;
  summary: string | null;
  attempt: number | null;
  next_step: string | null;
  checks_ok: number | null;
  checks_run: number | null;
  find_critical: number | null;
  find_high: number | null;
  find_medium: number | null;
  find_low: number | null;
  find_info: number | null;
  gate: string | null;
  /** ALY-262 AC-05: `{items: [{at, text}], verbs}` as stored; only `items` is ever served. */
  activity: unknown;
  /** ALY-262 AC-12: the stop phase of a stage or publish step. */
  phase: string | null;
}

/** ALY-257 D-12: one spec a run worked on. */
export interface LiveRunSpecRow {
  run_id: string;
  spec_id: string;
  last_seen_at: Date;
}

export interface LiveEventRow {
  id: string;
  run_id: string;
  kind: string;
  payload: unknown;
  occurred_at: Date;
  received_at: Date;
}

export interface LiveTaskRefRow {
  id: string;
  key: string;
  spec_id: string;
}

export interface LiveSpecRow {
  id: string;
  tenant_id: string;
  deleted_at: Date | null;
  key: string;
  title: string;
  project: { key: string; team_id: string; deleted_at: Date | null; team: { deleted_at: Date | null } };
  epic: { key: string; title: string } | null;
  apps: { app: { name: string } }[];
}

export interface LiveSpecTaskRow {
  id: string;
  spec_id: string;
  key: string;
  title: string;
  status: string;
  position: number;
  pr_url: string | null;
  refs: string[];
  depends_on: { depends_on: { key: string; status: string } }[];
}

export const LIVE_EVENTS_LIMIT = 50;

/** Columns of a run read by the snapshot and by the single-run reads of the sink. */
const RUN_SELECT = {
  id: true,
  agent_kind: true,
  short_id: true,
  role: true,
  bridge_mode: true,
  state: true,
  state_since: true,
  started_at: true,
  last_event_at: true,
  ended_at: true,
  end_reason: true,
  current_tool: true,
  note_code: true,
  spec_id: true,
  task_id: true,
  binding_source: true,
  gates: true,
  label: true,
  label_source: true,
  cwd_base: true,
  state_flips: true,
  pr_number: true,
  activity: true,
  hook_credential: { select: { device_name: true } },
} as const;



/** ALY-257 D-07, D-12: a run's spec set is its bound spec or any agent_run_specs row. */
function inSpecSet(specId: string): Prisma.AgentRunWhereInput {
  return { OR: [{ spec_id: specId }, { run_specs: { some: { spec_id: specId } } }] };
}

@Injectable()
export class LiveRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Team ids of the user in the tenant, read now (a team left is seen at once, whatever the token says). */
  async findTeamIds(tenantId: string, userId: string): Promise<string[]> {
    const rows = await this.prisma.teamMember.findMany({
      where: { user_id: userId, team: { tenant_id: tenantId, deleted_at: null } },
      select: { team_id: true },
    });
    return rows.map((row) => row.team_id);
  }

  /** The caller's own runs: open ones plus those ended since `endedSince`. */
  findRuns(tenantId: string, userId: string, endedSince: Date): Promise<LiveRunRow[]> {
    return this.prisma.agentRun.findMany({
      where: {
        tenant_id: tenantId,
        user_id: userId,
        OR: [{ ended_at: null }, { ended_at: { gte: endedSince } }],
      },
      select: RUN_SELECT,
      orderBy: [{ last_event_at: "desc" }, { id: "asc" }],
    });
  }

  /**
   * Distinct users with at least one open run (not ended) whose spec set contains the spec (ALY-257 D-07, D-12: the bound spec or an agent_run_specs row), in id order, at most `take`. Used only
   * by the task-progress push; the spec id comes from the trusted publisher call. Uses the agent_runs.spec_id and
   * agent_run_specs indexes; DISTINCT in the database, so one user with many runs cannot starve the others.
   */
  async findOpenRunUserIds(tenantId: string, specId: string, take: number): Promise<string[]> {
    const rows = await this.prisma.agentRun.groupBy({
      by: ["user_id"],
      where: { tenant_id: tenantId, ...inSpecSet(specId), ended_at: null, state: { not: "ended" } },
      orderBy: { user_id: "asc" },
      take,
    });
    return rows.map((row) => row.user_id);
  }

  /** Ids of one user's open runs whose spec set (bound spec or agent_run_specs) contains the spec, in id order, at most `take`. */
  async findOpenRunIdsOfUser(tenantId: string, specId: string, userId: string, take: number): Promise<string[]> {
    const rows = await this.prisma.agentRun.findMany({
      where: { tenant_id: tenantId, ...inSpecSet(specId), user_id: userId, ended_at: null, state: { not: "ended" } },
      select: { id: true },
      orderBy: { id: "asc" },
      take,
    });
    return rows.map((row) => row.id);
  }

  /**
   * ALY-257 D-07, AC-09: writes `task` rows to one OPEN run of the caller and trims the run's task rows to the
   * sub-cap, in one transaction. The run is locked (FOR UPDATE, tenant + user + id, open only) first, so a run that
   * ended or is foreign writes nothing and two writers of one run are serialized.
   *
   * Order scheme (contract C6, the events cursor is the tuple (received_at, id)): per run, stamps are strictly
   * increasing in insertion order. base = GREATEST(real now, newest received_at of the run + 1 ms); rows of one batch
   * get base, base + 1 ms, ... Stamps follow the real clock (never future-dated beyond the run's own newest row plus
   * the batch size), so a cursor on an earlier row can never skip a later pass.
   */
  async insertTaskRows(
    tenantId: string,
    userId: string,
    runId: string,
    rows: Array<{ id: string; payload: Record<string, string> }>,
    now: Date,
  ): Promise<void> {
    if (rows.length === 0) return;
    await this.prisma.$transaction(async (tx) => {
      if (!(await this.lockOpenRun(tx, tenantId, userId, runId))) return;
      const base = await this.nextStamp(tx, tenantId, userId, runId, now);
      await tx.agentRunEvent.createMany({
        data: rows.map((row, index) => ({
          id: row.id,
          tenant_id: tenantId,
          user_id: userId,
          run_id: runId,
          kind: "task",
          payload: row.payload,
          occurred_at: now,
          received_at: new Date(base + index),
        })),
      });
      await tx.$executeRaw(Prisma.sql`
        DELETE FROM agent_run_events
        WHERE tenant_id = ${tenantId} AND user_id = ${userId} AND run_id = ${runId} AND kind = 'task'
          AND id IN (
            SELECT id FROM agent_run_events
            WHERE tenant_id = ${tenantId} AND user_id = ${userId} AND run_id = ${runId} AND kind = 'task'
            ORDER BY received_at DESC, id DESC
            OFFSET ${MAX_TASK_ROWS_PER_RUN}::bigint
          )`);
    });
  }

  /**
   * ALY-257 AC-20: moves a still-existing `task` row of the caller's run to the coalesced payload AND bumps its
   * received_at to the next monotonic stamp of the run (same scheme as insertTaskRows), so a client whose cursor
   * already passed the row sees the new `to`. Returns rows touched (0: trimmed meanwhile or run closed).
   */
  async updateTaskRow(
    tenantId: string,
    userId: string,
    runId: string,
    eventId: string,
    payload: Record<string, string>,
    now: Date,
  ): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      if (!(await this.lockOpenRun(tx, tenantId, userId, runId))) return 0;
      const base = await this.nextStamp(tx, tenantId, userId, runId, now);
      const result = await tx.agentRunEvent.updateMany({
        where: { id: eventId, tenant_id: tenantId, user_id: userId, run_id: runId, kind: "task" },
        data: { payload, received_at: new Date(base) },
      });
      return result.count;
    });
  }

  /** Locks the caller's OPEN run for the transaction; false when it is ended, missing or foreign. */
  private async lockOpenRun(tx: Prisma.TransactionClient, tenantId: string, userId: string, runId: string): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM agent_runs
      WHERE tenant_id = ${tenantId} AND user_id = ${userId} AND id = ${runId} AND ended_at IS NULL AND state <> 'ended'
      FOR UPDATE`);
    return rows.length > 0;
  }

  /** First stamp (ms) strictly after every event of the run and not before the real clock. */
  private async nextStamp(tx: Prisma.TransactionClient, tenantId: string, userId: string, runId: string, now: Date): Promise<number> {
    const newest = await tx.agentRunEvent.findFirst({
      where: { tenant_id: tenantId, user_id: userId, run_id: runId },
      orderBy: { received_at: "desc" },
      select: { received_at: true },
    });
    return Math.max(now.getTime(), newest ? newest.received_at.getTime() + 1 : 0);
  }

  /** One run of the caller by id: tenant, user and run id are all in the filter, so a foreign id reads nothing. */
  async findRun(tenantId: string, userId: string, runId: string): Promise<LiveRunRow | null> {
    const rows = await this.prisma.agentRun.findMany({
      where: { tenant_id: tenantId, user_id: userId, id: runId },
      select: RUN_SELECT,
      take: 1,
    });
    return rows[0] ?? null;
  }

  /**
   * ALY-216 BR-03: the caller's run when it is open and, when `subagentId` is given, that subagent belongs to it.
   * One query (tenant, user and run id in the filter, the subagent as a relation filter); a foreign id reads nothing.
   */
  findOpenToolRun(tenantId: string, userId: string, runId: string, subagentId: string | null): Promise<{ id: string } | null> {
    return this.prisma.agentRun.findFirst({
      where: {
        tenant_id: tenantId,
        user_id: userId,
        id: runId,
        ended_at: null,
        state: { not: "ended" },
        ...(subagentId !== null && { subagents: { some: { id: subagentId, tenant_id: tenantId } } }),
      },
      select: { id: true },
    });
  }

  /** One history row of the caller's run (tenant, user and run id in the filter). */
  async findEvent(tenantId: string, userId: string, runId: string, eventId: string): Promise<LiveEventRow | null> {
    const rows = await this.prisma.agentRunEvent.findMany({
      where: { tenant_id: tenantId, user_id: userId, run_id: runId, id: eventId },
      select: { id: true, run_id: true, kind: true, payload: true, occurred_at: true, received_at: true },
      take: 1,
    });
    return rows[0] ?? null;
  }

  findSubagents(tenantId: string, runIds: string[]): Promise<LiveSubagentRow[]> {
    return this.prisma.agentSubagent.findMany({
      where: { tenant_id: tenantId, run_id: { in: runIds } },
      select: {
        id: true,
        run_id: true,
        client_agent_id: true,
        segment: true,
        agent_type: true,
        role: true,
        task_id: true,
        state: true,
        outcome: true,
        outcome_code: true,
        started_at: true,
        ended_at: true,
        last_tool: true,
        last_event_at: true,
        description: true,
        summary: true,
        attempt: true,
        next_step: true,
        checks_ok: true,
        checks_run: true,
        find_critical: true,
        find_high: true,
        find_medium: true,
        find_low: true,
        find_info: true,
        gate: true,
        activity: true,
        phase: true,
      },
      orderBy: [{ started_at: "asc" }, { id: "asc" }],
    });
  }

  /** The latest rows of history of the caller's runs in `runIds` (D-10). */
  findRecentEvents(tenantId: string, userId: string, runIds: string[]): Promise<LiveEventRow[]> {
    return this.prisma.agentRunEvent.findMany({
      where: { tenant_id: tenantId, user_id: userId, run_id: { in: runIds } },
      select: { id: true, run_id: true, kind: true, payload: true, occurred_at: true, received_at: true },
      orderBy: [{ received_at: "desc" }, { id: "desc" }],
      take: LIVE_EVENTS_LIMIT,
    });
  }

  /**
   * ALY-257 D-08: one keyset page of the caller's run history, newest first by the tuple (received_at, id). `before`
   * is compared by value (never looked up), so it stays valid after its row is deleted. Tenant, user and run are in
   * every filter; all values are bound parameters.
   */
  findEventsPage(
    tenantId: string,
    userId: string,
    runId: string,
    before: { receivedAt: Date; id: string } | null,
    take: number,
  ): Promise<LiveEventRow[]> {
    return this.prisma.agentRunEvent.findMany({
      where: {
        tenant_id: tenantId,
        user_id: userId,
        run_id: runId,
        ...(before && {
          OR: [{ received_at: { lt: before.receivedAt } }, { received_at: before.receivedAt, id: { lt: before.id } }],
        }),
      },
      select: { id: true, run_id: true, kind: true, payload: true, occurred_at: true, received_at: true },
      orderBy: [{ received_at: "desc" }, { id: "desc" }],
      take,
    });
  }

  /** ALY-257 D-12: the specs the given runs worked on, one batched read scoped by the runs' tenant. */
  findRunSpecs(tenantId: string, runIds: string[]): Promise<LiveRunSpecRow[]> {
    return this.prisma.agentRunSpec.findMany({
      where: { run_id: { in: runIds }, run: { tenant_id: tenantId } },
      select: { run_id: true, spec_id: true, last_seen_at: true },
    });
  }

  findTaskRefs(tenantId: string, taskIds: string[]): Promise<LiveTaskRefRow[]> {
    return this.prisma.task.findMany({
      where: { tenant_id: tenantId, id: { in: taskIds } },
      select: { id: true, key: true, spec_id: true },
    });
  }

  findSpecs(tenantId: string, specIds: string[]): Promise<LiveSpecRow[]> {
    return this.prisma.spec.findMany({
      where: { tenant_id: tenantId, id: { in: specIds } },
      select: {
        id: true,
        tenant_id: true,
        deleted_at: true,
        key: true,
        title: true,
        project: { select: { key: true, team_id: true, deleted_at: true, team: { select: { deleted_at: true } } } },
        epic: { select: { key: true, title: true } },
        apps: { select: { app: { select: { name: true } } } },
      },
    });
  }

  /** Every task of the given specs with the key and status of each dependency (cross-spec ones included). */
  findSpecTasks(tenantId: string, specIds: string[]): Promise<LiveSpecTaskRow[]> {
    return this.prisma.task.findMany({
      where: { tenant_id: tenantId, spec_id: { in: specIds } },
      select: {
        id: true,
        spec_id: true,
        key: true,
        title: true,
        status: true,
        position: true,
        pr_url: true,
        refs: true,
        depends_on: { select: { depends_on: { select: { key: true, status: true } } } },
      },
      orderBy: [{ position: "asc" }, { id: "asc" }],
    });
  }
}
