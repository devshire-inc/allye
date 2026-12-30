import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { AGENT_ACTIVITY_MAX_ITEMS, AGENT_ACTIVITY_VERB_CEILING, AGENT_CMD_END_TOMBSTONE_MAX } from "../agent-run-vocabulary.js";

/** Every query below carries tenant_id AND user_id (BR-02, AC-25); the scope architecture test enforces it. */

export interface AgentRunRecord {
  id: string;
  /** The credential that last reported on the run (BR-09: the sweeper ends runs by their CURRENT credential). */
  hookCredentialId: string;
  shortId: string;
  state: string;
  stateSince: Date;
  /** Bounded to Number.MAX_SAFE_INTEGER; the column is a bigint, never serialized as one. */
  lastSeq: number;
  lastEventAt: Date;
  receivedAt: Date;
  currentTool: string | null;
  noteCode: string | null;
  projectId: string | null;
  specId: string | null;
  taskId: string | null;
  teamId: string | null;
  /** BR-05: source of the stored binding (skill > mcp > env > branch), null while unbound. */
  bindingSource: string | null;
  /** ALY-202.10: bridge|session and the bridge mode of the latest accepted bind that carried them. */
  role: string | null;
  bridgeMode: string | null;
  endedAt: Date | null;
  endReason: string | null;
  gates: string[];
  /** BR-07: start and count of the run's current hourly event window, read and written under the run lock. */
  eventWindowStartedAt: Date;
  eventWindowCount: number;
}

export interface SubagentRecord {
  id: string;
  clientAgentId: string;
  /** ALY-262.7 D-05, D-16: the step segment of the agent id (0 first); (run, clientAgentId, segment) is the unique key. */
  segment: number;
  agentType: string;
  role: string | null;
  state: string;
  outcome: string | null;
  endedAt: Date | null;
  lastTool: string | null;
  lastEventAt: Date;
  taskId: string | null;
  outcomeCode: string | null;
  description: string | null;
}

/** ALY-257: the counters of a `sub_stop`, stored as the column groups checks_* and find_* (all-or-nothing). */
export interface SubagentChecks {
  ok: number;
  run: number;
}
export interface SubagentFindings {
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
}

export interface NewSubagent {
  id: string;
  clientAgentId: string;
  /** ALY-262.7: 0..7 (DB CHECK); the insert skips a duplicate (run, clientAgentId, segment). */
  segment: number;
  agentType: string;
  role: string | null;
  state: string;
  startedAt: Date;
  outcome: string | null;
  endedAt: Date | null;
  lastTool: string | null;
  lastEventAt: Date;
  /** Resolved task id (never a key); null when `sub.task` was absent, missing or unreadable. */
  taskId: string | null;
  /** ALY-257: the crew-step fields; texts are already scrubbed, counters already range-checked. */
  outcomeCode?: string | null;
  description?: string | null;
  summary?: string | null;
  attempt?: number | null;
  nextStep?: string | null;
  checks?: SubagentChecks | null;
  findings?: SubagentFindings | null;
  gate?: string | null;
  phase?: string | null;
}

export interface SubagentPatch {
  /** ALY-257 AC-18: apply the patch only while the row is still running (the first sub_stop wins, atomically). */
  onlyIfRunning?: boolean;
  taskId?: string | null;
  outcomeCode?: string | null;
  description?: string | null;
  summary?: string | null;
  attempt?: number | null;
  nextStep?: string | null;
  checks?: SubagentChecks | null;
  findings?: SubagentFindings | null;
  gate?: string | null;
  phase?: string | null;
  state?: string;
  outcome?: string | null;
  endedAt?: Date | null;
  lastTool?: string | null;
  lastEventAt?: Date;
}

/** ALY-262 AC-03, AC-10: one accepted activity phrase, already scrubbed, with its verb (D-06 vocabulary or Other). */
export interface ActivityPhrase {
  at: string;
  text: string;
  verb: string;
  /** ALY-268 AC-01: the hook `tool_use_id` of the call, stored on the item so a later `cmd_end` can close it. */
  tu?: string;
}

/** ALY-268 AC-02: an end to apply to one activity item (matched by `tu`) or, when none matches yet, to remember. */
export interface ActivityEnd {
  tu: string;
  /** ISO-8601 UTC time of the end. */
  end: string;
  ok: boolean | null;
  /** The tombstone is kept until this ISO-8601 UTC time (ingest time + 120 s, from the injected clock). */
  until: string;
  /** Ingest time (ISO-8601 UTC), the reference of "expired". */
  now: string;
}

/** ALY-268 AC-02: an item with a `tu` and no `end`, started at or before `end`, is open at that time. */
function hasOpenItem(activity: Prisma.Sql, end: string): Prisma.Sql {
  return Prisma.sql`EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(${activity}->'items', '[]'::jsonb)) AS o(value)
          WHERE o.value->>'tu' IS NOT NULL AND o.value->'end' IS NULL AND (o.value->>'at')::timestamptz <= ${end}::timestamptz)`;
}

function closeItem(end: string): Prisma.Sql {
  return Prisma.sql`CASE WHEN x.value->>'tu' IS NOT NULL AND x.value->'end' IS NULL AND (x.value->>'at')::timestamptz <= ${end}::timestamptz
                 THEN x.value || jsonb_build_object('end', ${end}::text, 'ok', 'null'::jsonb) ELSE x.value END`;
}

/** The shared middle of `endRunActivityItem` / `endSubagentActivityItem`: items with the end set, and the tombstones to keep. */
function endChain(e: ActivityEnd): Prisma.Sql {
  const okJson = JSON.stringify(e.ok);
  return Prisma.sql`
      has_item AS (
        SELECT EXISTS (SELECT 1 FROM cur c CROSS JOIN LATERAL jsonb_array_elements(c.items) AS i(value) WHERE i.value->>'tu' = ${e.tu}) AS v
      ),
      items_new AS (
        SELECT COALESCE(jsonb_agg(
                 CASE WHEN x.value->>'tu' = ${e.tu} AND x.value->'end' IS NULL
                      THEN x.value || jsonb_build_object('end', ${e.end}::text, 'ok', ${okJson}::jsonb)
                      ELSE x.value END ORDER BY x.ord), '[]'::jsonb) AS v
        FROM cur c CROSS JOIN LATERAL jsonb_array_elements(c.items) WITH ORDINALITY AS x(value, ord)
      ),
      tombs_live AS (
        SELECT t.value, t.ord FROM cur c CROSS JOIN LATERAL jsonb_array_elements(c.tombs) WITH ORDINALITY AS t(value, ord)
        WHERE (t.value->>'until')::timestamptz > ${e.now}::timestamptz
        UNION ALL
        SELECT jsonb_build_object('tu', ${e.tu}::text, 'end', ${e.end}::text, 'ok', ${okJson}::jsonb, 'until', ${e.until}::text), 1000000
        WHERE NOT (SELECT v FROM has_item)
          AND NOT EXISTS (
            SELECT 1 FROM cur c CROSS JOIN LATERAL jsonb_array_elements(c.tombs) AS t(value)
            WHERE t.value->>'tu' = ${e.tu} AND (t.value->>'until')::timestamptz > ${e.now}::timestamptz)
      ),
      tombs_new AS (
        SELECT COALESCE(jsonb_agg(n.value ORDER BY n.ord), '[]'::jsonb) AS v
        FROM (SELECT value, ord FROM tombs_live ORDER BY ord DESC LIMIT ${AGENT_CMD_END_TOMBSTONE_MAX}) AS n
      )`;
}

function endTombstonesKey(): Prisma.Sql {
  return Prisma.sql`|| CASE WHEN jsonb_array_length((SELECT v FROM tombs_new)) > 0
                              THEN jsonb_build_object('tombstones', (SELECT v FROM tombs_new)) ELSE '{}'::jsonb END`;
}

/**
 * ALY-268 AC-02: the CTE tail shared by both activity appends. `kept` is the rows to add; this attaches a live tombstone
 * to an arriving item (it then carries `end` and `ok`), and gives every other arriving item with a `tu` the `end` of the
 * next kept item (a newer phrase of the same agent closes it, ok null). `tombs_out` is what is left of the tombstones.
 */
function tombstoneMerge(nowIso: string): Prisma.Sql {
  return Prisma.sql`
      kept_t AS (
        SELECT k.ev_at, k.text, k.verb, k.ord, k.tu, t.value AS tomb,
               lead(k.ev_at) OVER (ORDER BY k.ord) AS next_at
        FROM kept k
        LEFT JOIN LATERAL (
          SELECT tb.value FROM cur c CROSS JOIN LATERAL jsonb_array_elements(c.tombs) AS tb(value)
          WHERE k.tu IS NOT NULL AND tb.value->>'tu' = k.tu
            AND (tb.value->>'until')::timestamptz > ${nowIso}::timestamptz
          LIMIT 1
        ) t ON true
      ),
      tombs_out AS (
        SELECT COALESCE(jsonb_agg(tb.value ORDER BY tb.ord), '[]'::jsonb) AS t
        FROM cur c CROSS JOIN LATERAL jsonb_array_elements(c.tombs) WITH ORDINALITY AS tb(value, ord)
        WHERE (tb.value->>'until')::timestamptz > ${nowIso}::timestamptz
          AND NOT EXISTS (SELECT 1 FROM kept_t k WHERE k.tomb IS NOT NULL AND k.tu = tb.value->>'tu')
      )`;
}

/** The two item expressions of a statement using `tombstoneMerge`: an existing item closed by the first kept one, and a new item. */
const CLOSED_OLD_ITEM = Prisma.sql`CASE WHEN x.value->>'tu' IS NOT NULL AND x.value->'end' IS NULL AND (SELECT min(k.ev_at) FROM kept_t k) IS NOT NULL
                 THEN x.value || jsonb_build_object('end', (SELECT k.ev_at FROM kept_t k ORDER BY k.ord LIMIT 1), 'ok', 'null'::jsonb)
                 ELSE x.value END`;
const NEW_ITEM = Prisma.sql`jsonb_build_object('at', k.ev_at, 'text', k.text)
                 || CASE WHEN k.tu IS NOT NULL THEN jsonb_build_object('tu', k.tu) ELSE '{}'::jsonb END
                 || CASE WHEN k.tomb IS NOT NULL THEN jsonb_build_object('end', k.tomb->>'end', 'ok', k.tomb->'ok')
                         WHEN k.tu IS NOT NULL AND k.next_at IS NOT NULL THEN jsonb_build_object('end', k.next_at, 'ok', 'null'::jsonb)
                         ELSE '{}'::jsonb END`;
const TOMBS_KEY = Prisma.sql`|| CASE WHEN jsonb_array_length((SELECT t FROM tombs_out)) > 0
                                   THEN jsonb_build_object('tombstones', (SELECT t FROM tombs_out)) ELSE '{}'::jsonb END`;

export interface NewHistoryRow {
  id: string;
  kind: string;
  payload: Prisma.InputJsonObject;
  occurredAt: Date;
}

export interface SupersededRun {
  id: string;
  shortId: string;
  fromState: string;
}

export interface NewAgentRun {
  id: string;
  hookCredentialId: string;
  agentKind: string;
  clientSessionHash: string;
  shortId: string;
  now: Date;
}

export interface AgentRunProgress {
  /** Set only when an accepted batch comes from a different credential than the stored one. */
  hookCredentialId?: string;
  state?: string;
  stateSince?: Date;
  lastSeq?: number;
  lastEventAt?: Date;
  receivedAt?: Date;
  currentTool?: string | null;
  noteCode?: string | null;
  endedAt?: Date | null;
  endReason?: string | null;
  gates?: string[];
  /** ALY-262 AC-13: the number of real working<->idle changes of the batch, added to the column in the same UPDATE. */
  stateFlips?: number;
  /** ALY-262 AC-16: the pull request number, written with the gates set. */
  pr?: number;
  eventWindowStartedAt?: Date;
  eventWindowCount?: number;
  /** BR-05: the resolved binding, written together as one set. */
  specId?: string | null;
  taskId?: string | null;
  projectId?: string | null;
  teamId?: string | null;
  bindingSource?: string | null;
  role?: string;
  bridgeMode?: string;
}

export type AgentRunsTx = Prisma.TransactionClient;

export const toSafeNumber = (value: bigint): number =>
  value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);

/** ALY-257 D-24: `agent_run_specs.last_seen_at` moves at most once per run and spec in this window. */
export const RUN_SPEC_TOUCH_INTERVAL_MS = 60_000;

/** Runs proven to belong to (tenant, user) inside a given transaction: locked, created, or checked. */
const OWNED_RUNS = new WeakMap<object, Set<string>>();

function markOwned(tx: object, runId: string): void {
  const set = OWNED_RUNS.get(tx) ?? new Set<string>();
  set.add(runId);
  OWNED_RUNS.set(tx, set);
}

@Injectable()
export class AgentRunsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The child tables carry the run id without a tenant/user constraint, so every insert into them first
   * proves the run belongs to (tenantId, userId). A run locked or created in this transaction is already proven
   * (no statement); anything else is checked with one count.
   */
  private async ensureRunOwned(tx: AgentRunsTx, tenantId: string, userId: string, runId: string): Promise<void> {
    if (OWNED_RUNS.get(tx)?.has(runId)) return;
    const found = await tx.agentRun.count({ where: { id: runId, tenant_id: tenantId, user_id: userId } });
    if (found !== 1) throw new Error("agent run not owned");
    markOwned(tx, runId);
  }

  /**
   * ALY-257 AC-17, D-23: makes sure the user's settings row exists (defaults: Detailed Live on), then takes it
   * FOR SHARE until the transaction ends and returns the flag as of that lock. The PATCH (which updates the row and
   * purges the stored texts) conflicts with the share lock, so text writes and the purge serialise through the row.
   */
  async lockDetailedLive(tx: AgentRunsTx, tenantId: string, userId: string): Promise<boolean> {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO user_settings (id, user_id, theme, detailed_live, created_at, updated_at)
      VALUES (gen_random_uuid()::text, ${userId}, 'system', true, now(), now())
      ON CONFLICT (user_id) DO NOTHING`);
    // The settings row is per user (no tenant column); the scope CTE carries both ids like lockUserRunCreation.
    const rows = await tx.$queryRaw<{ detailed_live: boolean }[]>(Prisma.sql`
      WITH scope AS (SELECT ${tenantId}::text AS tenant_id, ${userId}::text AS user_id)
      SELECT us.detailed_live FROM user_settings us, scope
      WHERE us.user_id = scope.user_id AND scope.tenant_id IS NOT NULL
      FOR SHARE OF us`);
    return rows.length === 0 ? true : rows[0].detailed_live;
  }

  /** One transaction per batch (D-05 of the ingest): the callback receives the transaction client. */
  withTransaction<T>(tenantId: string, userId: string, fn: (tx: AgentRunsTx) => Promise<T>): Promise<T> {
    void tenantId;
    void userId;
    // ReadCommitted: the run row lock (FOR UPDATE) serializes batches, no snapshot is needed. The explicit
    // timeout bounds a batch that waits on a contended row instead of using Prisma's 5 s default.
    return this.prisma.$transaction((tx) => fn(tx), {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      timeout: 15_000,
    });
  }

  /** Locks the run of the session (SELECT ... FOR UPDATE) and returns it, or null when it does not exist. */
  async lockRun(
    tx: AgentRunsTx,
    tenantId: string,
    userId: string,
    agentKind: string,
    clientSessionHash: string,
  ): Promise<AgentRunRecord | null> {
    const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM agent_runs
      WHERE tenant_id = ${tenantId} AND user_id = ${userId}
        AND agent_kind = ${agentKind} AND client_session_hash = ${clientSessionHash}
      FOR UPDATE`);
    if (locked.length === 0) return null;
    const row = await tx.agentRun.findFirst({ where: { id: locked[0].id, tenant_id: tenantId, user_id: userId } });
    if (!row) return null;
    markOwned(tx, row.id);
    return {
      id: row.id,
      hookCredentialId: row.hook_credential_id,
      shortId: row.short_id,
      state: row.state,
      stateSince: row.state_since,
      lastSeq: toSafeNumber(row.last_seq),
      lastEventAt: row.last_event_at,
      receivedAt: row.received_at,
      currentTool: row.current_tool,
      noteCode: row.note_code,
      projectId: row.project_id,
      specId: row.spec_id,
      taskId: row.task_id,
      teamId: row.team_id,
      bindingSource: row.binding_source,
      role: row.role,
      bridgeMode: row.bridge_mode,
      endedAt: row.ended_at,
      endReason: row.end_reason,
      gates: Array.isArray(row.gates) ? row.gates.filter((g): g is string => typeof g === "string") : [],
      eventWindowStartedAt: row.event_window_started_at,
      eventWindowCount: row.event_window_count,
    };
  }

  /** Short ids of the user's open runs, for the D-03 collision check. */
  async findOpenShortIds(tx: AgentRunsTx, tenantId: string, userId: string, excludeRunId?: string): Promise<string[]> {
    const rows = await tx.agentRun.findMany({
      where: { tenant_id: tenantId, user_id: userId, ended_at: null, ...(excludeRunId && { id: { not: excludeRunId } }) },
      select: { short_id: true },
    });
    return rows.map((r) => r.short_id);
  }

  /** INSERT ... ON CONFLICT DO NOTHING on the unique key; true when this call created the row. */
  async insertRunIfAbsent(tx: AgentRunsTx, tenantId: string, userId: string, run: NewAgentRun): Promise<boolean> {
    const result = await tx.agentRun.createMany({
      data: [
        {
          id: run.id,
          tenant_id: tenantId,
          user_id: userId,
          hook_credential_id: run.hookCredentialId,
          agent_kind: run.agentKind,
          client_session_hash: run.clientSessionHash,
          short_id: run.shortId,
          state: "started",
          state_since: run.now,
          started_at: run.now,
          last_event_at: run.now,
          received_at: run.now,
          gates: [],
          last_seq: BigInt(0),
          event_window_started_at: run.now,
          event_window_count: 0,
          created_at: run.now,
        },
      ],
      skipDuplicates: true,
    });
    if (result.count === 1) markOwned(tx, run.id);
    return result.count === 1;
  }

  async updateProgress(
    tx: AgentRunsTx,
    tenantId: string,
    userId: string,
    runId: string,
    progress: AgentRunProgress,
  ): Promise<void> {
    await tx.agentRun.updateMany({
      where: { id: runId, tenant_id: tenantId, user_id: userId },
      data: {
        ...(progress.hookCredentialId !== undefined && { hook_credential_id: progress.hookCredentialId }),
        ...(progress.state !== undefined && { state: progress.state }),
        ...(progress.stateSince !== undefined && { state_since: progress.stateSince }),
        ...(progress.lastSeq !== undefined && { last_seq: BigInt(progress.lastSeq) }),
        ...(progress.lastEventAt !== undefined && { last_event_at: progress.lastEventAt }),
        ...(progress.receivedAt !== undefined && { received_at: progress.receivedAt }),
        ...(progress.currentTool !== undefined && { current_tool: progress.currentTool }),
        ...(progress.noteCode !== undefined && { note_code: progress.noteCode }),
        ...(progress.endedAt !== undefined && { ended_at: progress.endedAt }),
        ...(progress.endReason !== undefined && { end_reason: progress.endReason }),
        ...(progress.gates !== undefined && { gates: progress.gates }),
        ...(progress.pr !== undefined && { pr_number: progress.pr }),
        ...(progress.stateFlips !== undefined && progress.stateFlips > 0 && { state_flips: { increment: progress.stateFlips } }),
        ...(progress.eventWindowStartedAt !== undefined && { event_window_started_at: progress.eventWindowStartedAt }),
        ...(progress.eventWindowCount !== undefined && { event_window_count: progress.eventWindowCount }),
        ...(progress.specId !== undefined && { spec_id: progress.specId }),
        ...(progress.taskId !== undefined && { task_id: progress.taskId }),
        ...(progress.projectId !== undefined && { project_id: progress.projectId }),
        ...(progress.teamId !== undefined && { team_id: progress.teamId }),
        ...(progress.bindingSource !== undefined && { binding_source: progress.bindingSource }),
        ...(progress.role !== undefined && { role: progress.role }),
        ...(progress.bridgeMode !== undefined && { bridge_mode: progress.bridgeMode }),
      },
    });
  }

  /**
   * BR-07: serializes the run creations of one user until the transaction ends (the cast makes the void result
   * readable; the WHERE only keeps the key non-null).
   */
  async lockUserRunCreation(tx: AgentRunsTx, tenantId: string, userId: string): Promise<void> {
    await tx.$queryRaw(Prisma.sql`
      WITH scope AS (SELECT ${tenantId}::text AS tenant_id, ${userId}::text AS user_id)
      SELECT (pg_advisory_xact_lock(hashtextextended(tenant_id || ':' || user_id, 0)))::text AS locked
      FROM scope
      WHERE tenant_id IS NOT NULL AND user_id IS NOT NULL`);
  }

  /**
   * BR-07, AC-09: ends the user's oldest (least recently active) idle, waiting_input or error open run as
   * `superseded`. Null when none is eligible. The guarded UPDATE waits for a concurrent batch that holds the
   * row and then re-checks eligibility, so a run that became active meanwhile is skipped (next candidate).
   */
  async supersedeOldestEligible(
    tx: AgentRunsTx,
    tenantId: string,
    userId: string,
    now: Date,
    excludeRunId?: string,
  ): Promise<SupersededRun | null> {
    const eligible = ["idle", "waiting_input", "error"];
    // The batch's own run is never its own victim (defence in depth).
    const skipped: string[] = excludeRunId ? [excludeRunId] : [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const victim = await tx.agentRun.findFirst({
        where: { tenant_id: tenantId, user_id: userId, ended_at: null, state: { in: eligible }, id: { notIn: skipped } },
        orderBy: [{ last_event_at: "asc" }, { id: "asc" }],
        select: { id: true, short_id: true, state: true },
      });
      if (!victim) return null;
      const updated = await tx.agentRun.updateMany({
        where: { id: victim.id, tenant_id: tenantId, user_id: userId, ended_at: null, state: { in: eligible } },
        data: { state: "ended", state_since: now, ended_at: now, end_reason: "superseded" },
      });
      if (updated.count === 1) return { id: victim.id, shortId: victim.short_id, fromState: victim.state };
      skipped.push(victim.id);
    }
    return null;
  }

  /** The step segments of a run (at most the 128 row cap plus a few rows of a racing batch), segment ascending per agent id. */
  async listSubagents(tx: AgentRunsTx, tenantId: string, userId: string, runId: string): Promise<SubagentRecord[]> {
    const rows = await tx.agentSubagent.findMany({
      where: { run_id: runId, tenant_id: tenantId, run: { user_id: userId } },
      orderBy: [{ client_agent_id: "asc" }, { segment: "asc" }],
      take: 136,
    });
    return rows.map((r) => ({
      id: r.id,
      clientAgentId: r.client_agent_id,
      segment: r.segment,
      agentType: r.agent_type,
      role: r.role,
      state: r.state,
      outcome: r.outcome,
      endedAt: r.ended_at,
      lastTool: r.last_tool,
      lastEventAt: r.last_event_at,
      taskId: r.task_id,
      outcomeCode: r.outcome_code,
      description: r.description,
    }));
  }

  async insertSubagents(
    tx: AgentRunsTx,
    tenantId: string,
    userId: string,
    runId: string,
    subagents: NewSubagent[],
  ): Promise<void> {
    await this.ensureRunOwned(tx, tenantId, userId, runId);
    await tx.agentSubagent.createMany({
      data: subagents.map((s) => ({
        id: s.id,
        run_id: runId,
        tenant_id: tenantId,
        client_agent_id: s.clientAgentId,
        segment: s.segment,
        agent_type: s.agentType,
        role: s.role,
        state: s.state,
        started_at: s.startedAt,
        outcome: s.outcome,
        ended_at: s.endedAt,
        last_tool: s.lastTool,
        last_event_at: s.lastEventAt,
        task_id: s.taskId,
        outcome_code: s.outcomeCode ?? null,
        description: s.description ?? null,
        summary: s.summary ?? null,
        attempt: s.attempt ?? null,
        next_step: s.nextStep ?? null,
        checks_ok: s.checks?.ok ?? null,
        checks_run: s.checks?.run ?? null,
        find_critical: s.findings?.critical ?? null,
        find_high: s.findings?.high ?? null,
        find_medium: s.findings?.medium ?? null,
        find_low: s.findings?.low ?? null,
        find_info: s.findings?.info ?? null,
        gate: s.gate ?? null,
        phase: s.phase ?? null,
      })),
      skipDuplicates: true,
    });
  }

  async updateSubagent(
    tx: AgentRunsTx,
    tenantId: string,
    userId: string,
    runId: string,
    subagentId: string,
    patch: SubagentPatch,
  ): Promise<void> {
    await tx.agentSubagent.updateMany({
      where: {
        id: subagentId,
        run_id: runId,
        tenant_id: tenantId,
        run: { user_id: userId },
        ...(patch.onlyIfRunning && { state: "running" }),
      },
      data: {
        ...(patch.taskId !== undefined && { task_id: patch.taskId }),
        ...(patch.outcomeCode !== undefined && { outcome_code: patch.outcomeCode }),
        ...(patch.description !== undefined && { description: patch.description }),
        ...(patch.summary !== undefined && { summary: patch.summary }),
        ...(patch.attempt !== undefined && { attempt: patch.attempt }),
        ...(patch.nextStep !== undefined && { next_step: patch.nextStep }),
        ...(patch.checks !== undefined && {
          checks_ok: patch.checks?.ok ?? null,
          checks_run: patch.checks?.run ?? null,
        }),
        ...(patch.findings !== undefined && {
          find_critical: patch.findings?.critical ?? null,
          find_high: patch.findings?.high ?? null,
          find_medium: patch.findings?.medium ?? null,
          find_low: patch.findings?.low ?? null,
          find_info: patch.findings?.info ?? null,
        }),
        ...(patch.gate !== undefined && { gate: patch.gate }),
        ...(patch.phase !== undefined && { phase: patch.phase }),
        ...(patch.state !== undefined && { state: patch.state }),
        ...(patch.outcome !== undefined && { outcome: patch.outcome }),
        ...(patch.endedAt !== undefined && { ended_at: patch.endedAt }),
        ...(patch.lastTool !== undefined && { last_tool: patch.lastTool }),
        ...(patch.lastEventAt !== undefined && { last_event_at: patch.lastEventAt }),
      },
    });
  }

  /**
   * ALY-262.9 AC-14, BR-04: sets the step's task id in ONE conditional update, only while the step has none (first
   * accepted value wins). Named by server id, run, tenant and user; the id was resolved with the run owner's read check.
   */
  async fillSubagentTask(
    tx: AgentRunsTx,
    tenantId: string,
    userId: string,
    runId: string,
    subagentId: string,
    taskId: string,
  ): Promise<void> {
    await tx.agentSubagent.updateMany({
      where: { id: subagentId, run_id: runId, tenant_id: tenantId, run: { user_id: userId }, task_id: null },
      data: { task_id: taskId },
    });
  }

  /**
   * ALY-262 AC-06, D-03: sets the step description in ONE conditional update, only while the step has none. The row is
   * named by its server id AND the run (and tenant and user), so a sub id of another run can never be filled.
   */
  async fillSubagentDescription(
    tx: AgentRunsTx,
    tenantId: string,
    userId: string,
    runId: string,
    subagentId: string,
    description: string,
  ): Promise<void> {
    await tx.agentSubagent.updateMany({
      where: { id: subagentId, run_id: runId, tenant_id: tenantId, run: { user_id: userId }, description: null },
      data: { description },
    });
  }

  /**
   * ALY-262 AC-07, D-04, D-15: stores the session label, its source and the working directory basename on the run in
   * ONE conditional update: it replaces a stored value only by the same or a better source (explicit beats ai), so a
   * concurrent or replayed batch can never downgrade it. The where names tenant and user.
   */
  async setRunLabel(
    tx: AgentRunsTx,
    tenantId: string,
    userId: string,
    runId: string,
    label: { text: string; source: "explicit" | "ai"; cwdBase: string | null },
  ): Promise<void> {
    await tx.agentRun.updateMany({
      where: {
        id: runId,
        tenant_id: tenantId,
        user_id: userId,
        OR: [
          { label_source: null },
          { label_source: label.source },
          ...(label.source === "explicit" ? [{ label_source: "ai" }] : []),
        ],
      },
      data: { label: label.text, label_source: label.source, ...(label.cwdBase !== null && { cwd_base: label.cwdBase }) },
    });
  }

  /**
   * ALY-262 AC-03, AC-10, D-06, D-11: appends the phrases of one batch, in order, to the step's `activity` in ONE
   * statement (no read-modify-write): a phrase equal to the one before it (the last stored item for the first) is
   * collapsed, only the newest AGENT_ACTIVITY_MAX_ITEMS items are kept (a batch of more than that included), and the
   * verb counts are updated from the phrases that were kept (first-occurrence order, each capped at the ceiling).
   * Runs under the run lock the batch already holds; a no-op when the row is not this user's.
   */
  async appendSubagentActivity(
    tx: AgentRunsTx,
    tenantId: string,
    userId: string,
    runId: string,
    subagentId: string,
    phrases: ActivityPhrase[],
    receivedAt?: Date,
  ): Promise<void> {
    if (phrases.length === 0) return;
    const json = JSON.stringify(phrases);
    const nowIso = (receivedAt ?? new Date()).toISOString();
    await tx.$executeRaw(Prisma.sql`
      WITH cur AS (
        SELECT COALESCE(s.activity->'items', '[]'::jsonb) AS items,
               COALESCE(s.activity->'verbs', '[]'::jsonb) AS verbs,
               COALESCE(s.activity->'tombstones', '[]'::jsonb) AS tombs,
               s.activity->'items'->-1->>'text' AS last_text
        FROM agent_subagents s
        JOIN agent_runs r ON r.id = s.run_id
        WHERE s.id = ${subagentId} AND s.run_id = ${runId} AND s.tenant_id = ${tenantId}
          AND r.tenant_id = ${tenantId} AND r.user_id = ${userId}
      ),
      incoming AS (
        SELECT e.value->>'at' AS ev_at, e.value->>'text' AS text, e.value->>'verb' AS verb, e.value->>'tu' AS tu, e.ord
        FROM jsonb_array_elements(${json}::jsonb) WITH ORDINALITY AS e(value, ord)
      ),
      seq AS (
        SELECT i.ev_at, i.text, i.verb, i.tu, i.ord, lag(i.text, 1, c.last_text) OVER (ORDER BY i.ord) AS prev
        FROM incoming i CROSS JOIN cur c
      ),
      kept AS (
        SELECT ev_at, text, verb, tu, ord FROM seq WHERE text IS DISTINCT FROM prev
      ),
      ${tombstoneMerge(nowIso)},
      counts AS (
        SELECT verb, count(*) AS n, min(ord) AS first_ord FROM kept GROUP BY verb
      ),
      old_verbs AS (
        SELECT v.value->>'verb' AS verb,
               LEAST(${AGENT_ACTIVITY_VERB_CEILING}::bigint, (v.value->>'n')::bigint + COALESCE(k.n, 0)) AS n,
               v.ord AS ord
        FROM cur c
        CROSS JOIN LATERAL jsonb_array_elements(c.verbs) WITH ORDINALITY AS v(value, ord)
        LEFT JOIN counts k ON k.verb = v.value->>'verb'
      ),
      all_verbs AS (
        SELECT verb, n, ord FROM old_verbs
        UNION ALL
        SELECT k.verb, LEAST(${AGENT_ACTIVITY_VERB_CEILING}::bigint, k.n), 1000000 + k.first_ord
        FROM counts k WHERE k.verb NOT IN (SELECT verb FROM old_verbs)
      ),
      all_items AS (
        SELECT ${CLOSED_OLD_ITEM} AS item, x.ord AS ord
        FROM cur c CROSS JOIN LATERAL jsonb_array_elements(c.items) WITH ORDINALITY AS x(value, ord)
        UNION ALL
        SELECT ${NEW_ITEM}, 1000000 + k.ord FROM kept_t k
      ),
      newest AS (
        SELECT item, ord FROM all_items ORDER BY ord DESC LIMIT ${AGENT_ACTIVITY_MAX_ITEMS}
      )
      UPDATE agent_subagents
      SET activity = jsonb_build_object(
        'items', COALESCE((SELECT jsonb_agg(item ORDER BY ord) FROM newest), '[]'::jsonb),
        'verbs', COALESCE((SELECT jsonb_agg(jsonb_build_object('verb', verb, 'n', n) ORDER BY ord) FROM all_verbs), '[]'::jsonb)
      ) ${TOMBS_KEY}
      WHERE id = ${subagentId} AND run_id = ${runId} AND tenant_id = ${tenantId}
        AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = ${runId} AND r.tenant_id = ${tenantId} AND r.user_id = ${userId})`);
  }

  /**
   * ALY-262.8 AC-11, D-06: appends the main-session phrases of one batch, in order, to the run's `activity` in ONE
   * statement under the run lock the batch holds. Same shape, cap (newest AGENT_ACTIVITY_MAX_ITEMS), verb counts and
   * consecutive-duplicate collapse as a step, plus at most one phrase per second: a phrase is kept only when its text
   * differs from the last KEPT item (stored one for the first) AND its own `at` is at least one second after that
   * item's `at` (event times only, no wall clock). The batch is walked in order by a recursive CTE, so a dropped phrase
   * never moves the reference. The where names tenant AND user.
   */
  async appendRunActivity(
    tx: AgentRunsTx,
    tenantId: string,
    userId: string,
    runId: string,
    phrases: ActivityPhrase[],
    receivedAt?: Date,
  ): Promise<void> {
    if (phrases.length === 0) return;
    const json = JSON.stringify(phrases);
    const nowIso = (receivedAt ?? new Date()).toISOString();
    await tx.$executeRaw(Prisma.sql`
      WITH RECURSIVE cur AS (
        SELECT COALESCE(r.activity->'items', '[]'::jsonb) AS items,
               COALESCE(r.activity->'verbs', '[]'::jsonb) AS verbs,
               COALESCE(r.activity->'tombstones', '[]'::jsonb) AS tombs,
               r.activity->'items'->-1->>'text' AS last_text,
               (r.activity->'items'->-1->>'at')::timestamptz AS last_at
        FROM agent_runs r
        WHERE r.id = ${runId} AND r.tenant_id = ${tenantId} AND r.user_id = ${userId}
      ),
      incoming AS (
        SELECT e.value->>'at' AS ev_at, e.value->>'text' AS text, e.value->>'verb' AS verb, e.value->>'tu' AS tu, e.ord
        FROM jsonb_array_elements(${json}::jsonb) WITH ORDINALITY AS e(value, ord)
      ),
      walk AS (
        SELECT i.ord, i.ev_at, i.text, i.verb, i.tu, k.keep,
               CASE WHEN k.keep THEN i.text ELSE c.last_text END AS last_text,
               CASE WHEN k.keep THEN i.ev_at::timestamptz ELSE c.last_at END AS last_at
        FROM incoming i
        CROSS JOIN cur c
        CROSS JOIN LATERAL (
          SELECT (i.text IS DISTINCT FROM c.last_text
                  AND (c.last_at IS NULL OR i.ev_at::timestamptz - c.last_at >= interval '1 second')) AS keep
        ) k
        WHERE i.ord = 1
        UNION ALL
        SELECT i.ord, i.ev_at, i.text, i.verb, i.tu, k.keep,
               CASE WHEN k.keep THEN i.text ELSE w.last_text END,
               CASE WHEN k.keep THEN i.ev_at::timestamptz ELSE w.last_at END
        FROM walk w
        JOIN incoming i ON i.ord = w.ord + 1
        CROSS JOIN LATERAL (
          SELECT (i.text IS DISTINCT FROM w.last_text
                  AND (w.last_at IS NULL OR i.ev_at::timestamptz - w.last_at >= interval '1 second')) AS keep
        ) k
      ),
      kept AS (
        SELECT ev_at, text, verb, tu, ord FROM walk WHERE keep
      ),
      ${tombstoneMerge(nowIso)},
      counts AS (
        SELECT verb, count(*) AS n, min(ord) AS first_ord FROM kept GROUP BY verb
      ),
      old_verbs AS (
        SELECT v.value->>'verb' AS verb,
               LEAST(${AGENT_ACTIVITY_VERB_CEILING}::bigint, (v.value->>'n')::bigint + COALESCE(k.n, 0)) AS n,
               v.ord AS ord
        FROM cur c
        CROSS JOIN LATERAL jsonb_array_elements(c.verbs) WITH ORDINALITY AS v(value, ord)
        LEFT JOIN counts k ON k.verb = v.value->>'verb'
      ),
      all_verbs AS (
        SELECT verb, n, ord FROM old_verbs
        UNION ALL
        SELECT k.verb, LEAST(${AGENT_ACTIVITY_VERB_CEILING}::bigint, k.n), 1000000 + k.first_ord
        FROM counts k WHERE k.verb NOT IN (SELECT verb FROM old_verbs)
      ),
      all_items AS (
        SELECT ${CLOSED_OLD_ITEM} AS item, x.ord AS ord
        FROM cur c CROSS JOIN LATERAL jsonb_array_elements(c.items) WITH ORDINALITY AS x(value, ord)
        UNION ALL
        SELECT ${NEW_ITEM}, 1000000 + k.ord FROM kept_t k
      ),
      newest AS (
        SELECT item, ord FROM all_items ORDER BY ord DESC LIMIT ${AGENT_ACTIVITY_MAX_ITEMS}
      )
      UPDATE agent_runs
      SET activity = jsonb_build_object(
        'items', COALESCE((SELECT jsonb_agg(item ORDER BY ord) FROM newest), '[]'::jsonb),
        'verbs', COALESCE((SELECT jsonb_agg(jsonb_build_object('verb', verb, 'n', n) ORDER BY ord) FROM all_verbs), '[]'::jsonb)
      ) ${TOMBS_KEY}
      WHERE id = ${runId} AND tenant_id = ${tenantId} AND user_id = ${userId}`);
  }

  /**
   * ALY-268 AC-02: sets `end` and `ok` on the item of the run's activity that carries `e.tu` and has no end yet (a repeated
   * end is ignored); when no item carries the tu yet, keeps a tombstone `{tu, end, ok, until}` inside the same jsonb (live ones
   * only, newest AGENT_CMD_END_TOMBSTONE_MAX) for the item to pick up when it arrives. ONE statement, under the run lock.
   */
  async endRunActivityItem(tx: AgentRunsTx, tenantId: string, userId: string, runId: string, e: ActivityEnd): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      WITH cur AS (
        SELECT COALESCE(activity->'items', '[]'::jsonb) AS items,
               COALESCE(activity->'verbs', '[]'::jsonb) AS verbs,
               COALESCE(activity->'tombstones', '[]'::jsonb) AS tombs
        FROM agent_runs
        WHERE id = ${runId} AND tenant_id = ${tenantId} AND user_id = ${userId}
      ),
      ${endChain(e)}
      UPDATE agent_runs
      SET activity = jsonb_build_object('items', (SELECT v FROM items_new), 'verbs', (SELECT verbs FROM cur))
        ${endTombstonesKey()}
      WHERE id = ${runId} AND tenant_id = ${tenantId} AND user_id = ${userId}`);
  }

  /** ALY-268 AC-02: the same for the activity of one step (the row is named by tenant, run, id and the owning user). */
  async endSubagentActivityItem(
    tx: AgentRunsTx,
    tenantId: string,
    userId: string,
    runId: string,
    subagentId: string,
    e: ActivityEnd,
  ): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      WITH cur AS (
        SELECT COALESCE(s.activity->'items', '[]'::jsonb) AS items,
               COALESCE(s.activity->'verbs', '[]'::jsonb) AS verbs,
               COALESCE(s.activity->'tombstones', '[]'::jsonb) AS tombs
        FROM agent_subagents s
        JOIN agent_runs r ON r.id = s.run_id
        WHERE s.id = ${subagentId} AND s.run_id = ${runId} AND s.tenant_id = ${tenantId}
          AND r.tenant_id = ${tenantId} AND r.user_id = ${userId}
      ),
      ${endChain(e)}
      UPDATE agent_subagents
      SET activity = jsonb_build_object('items', (SELECT v FROM items_new), 'verbs', (SELECT verbs FROM cur))
        ${endTombstonesKey()}
      WHERE id = ${subagentId} AND run_id = ${runId} AND tenant_id = ${tenantId}
        AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = ${runId} AND r.tenant_id = ${tenantId} AND r.user_id = ${userId})`);
  }

  /**
   * ALY-268 AC-02: closes the open items (a `tu`, no `end`, started at or before `end`) of the run AND of every step of it
   * with `end` and `ok` null, in ONE statement. A no-op without one. Stop, session end and a state flip out of working.
   */
  async closeRunOpenActivity(tx: AgentRunsTx, tenantId: string, userId: string, runId: string, end: string): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      WITH closed_run AS (
        UPDATE agent_runs
        SET activity = jsonb_set(activity, '{items}', (
          SELECT jsonb_agg(${closeItem(end)} ORDER BY x.ord)
          FROM jsonb_array_elements(activity->'items') WITH ORDINALITY AS x(value, ord)))
        WHERE id = ${runId} AND tenant_id = ${tenantId} AND user_id = ${userId}
          AND ${hasOpenItem(Prisma.sql`activity`, end)}
        RETURNING id
      )
      UPDATE agent_subagents
      SET activity = jsonb_set(activity, '{items}', (
        SELECT jsonb_agg(${closeItem(end)} ORDER BY x.ord)
        FROM jsonb_array_elements(activity->'items') WITH ORDINALITY AS x(value, ord)))
      WHERE run_id = ${runId} AND tenant_id = ${tenantId}
        AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = ${runId} AND r.tenant_id = ${tenantId} AND r.user_id = ${userId})
        AND ${hasOpenItem(Prisma.sql`activity`, end)}`);
  }

  /** ALY-268 AC-02: the same for one step (a SubagentStop). */
  async closeSubagentOpenActivity(
    tx: AgentRunsTx,
    tenantId: string,
    userId: string,
    runId: string,
    subagentId: string,
    end: string,
  ): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      UPDATE agent_subagents
      SET activity = jsonb_set(activity, '{items}', (
        SELECT jsonb_agg(${closeItem(end)} ORDER BY x.ord)
        FROM jsonb_array_elements(activity->'items') WITH ORDINALITY AS x(value, ord)))
      WHERE id = ${subagentId} AND run_id = ${runId} AND tenant_id = ${tenantId}
        AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = ${runId} AND r.tenant_id = ${tenantId} AND r.user_id = ${userId})
        AND ${hasOpenItem(Prisma.sql`activity`, end)}`);
  }

  async insertHistory(
    tx: AgentRunsTx,
    tenantId: string,
    userId: string,
    runId: string,
    receivedAt: Date,
    rows: NewHistoryRow[],
  ): Promise<void> {
    await this.ensureRunOwned(tx, tenantId, userId, runId);
    // The order of history rows is server-assigned (receivedAt + row index in ms); occurred_at is the
    // client's `at` and never decides which rows are the oldest.
    await tx.agentRunEvent.createMany({
      data: rows.map((r, index) => ({
        id: r.id,
        tenant_id: tenantId,
        user_id: userId,
        run_id: runId,
        kind: r.kind,
        payload: r.payload,
        occurred_at: r.occurredAt,
        received_at: new Date(receivedAt.getTime() + index),
      })),
    });
  }

  /**
   * ALY-257 D-12, D-24: puts the specs in the run's spec set. A new pair is inserted (first_seen = last_seen = now); an
   * existing one moves its last_seen_at only when it is older than RUN_SPEC_TOUCH_INTERVAL_MS before `now` (the
   * throttle is in the write, so it holds across replicas). The ids come from the binding resolver (tenant-scoped,
   * readable, live); `now` is the injected application clock.
   * Accepted risk (ALY-257): a spec hard-deleted between that resolution and this insert fails the FK and the
   * batch; the hook retries and the key is then unresolved. No spec existence read here (it would need a user_id scope).
   */
  async touchRunSpecs(tx: AgentRunsTx, tenantId: string, userId: string, runId: string, specIds: string[], now: Date): Promise<void> {
    if (specIds.length === 0) return;
    await this.ensureRunOwned(tx, tenantId, userId, runId);
    await tx.agentRunSpec.createMany({
      data: specIds.map((spec_id) => ({ run_id: runId, spec_id, first_seen_at: now, last_seen_at: now })),
      skipDuplicates: true,
    });
    await tx.agentRunSpec.updateMany({
      where: {
        run_id: runId,
        spec_id: { in: specIds },
        last_seen_at: { lt: new Date(now.getTime() - RUN_SPEC_TOUCH_INTERVAL_MS) },
        run: { tenant_id: tenantId, user_id: userId },
      },
      data: { last_seen_at: now },
    });
  }

  /**
   * ALY-262 AC-02, D-10: bypass of the touch throttle. A spec of `specIds` whose last_seen_at is older than the newest
   * touch of the run moves to `now` even inside the throttle window, so a run that went A, B, A lists A first. A spec
   * that already is the newest touch keeps its value (the flat window still applies to it). Runs under the run lock the
   * batch already holds; the ids are the same readable, resolved ones given to touchRunSpecs.
   */
  async bumpSupersededRunSpecs(tx: AgentRunsTx, tenantId: string, userId: string, runId: string, specIds: string[], now: Date): Promise<void> {
    if (specIds.length === 0) return;
    await this.ensureRunOwned(tx, tenantId, userId, runId);
    const newest = await tx.agentRunSpec.aggregate({
      where: { run_id: runId, run: { tenant_id: tenantId, user_id: userId } },
      _max: { last_seen_at: true },
    });
    const newestAt = newest._max.last_seen_at;
    if (!newestAt) return;
    await tx.agentRunSpec.updateMany({
      where: {
        run_id: runId,
        spec_id: { in: specIds },
        AND: [{ last_seen_at: { lt: newestAt } }, { last_seen_at: { lt: now } }],
        run: { tenant_id: tenantId, user_id: userId },
      },
      data: { last_seen_at: now },
    });
  }

  /**
   * AC-23, BR-10: keeps the newest `keep` history rows of a run, deleting the older ones. ALY-257 AC-20: `task` rows
   * are neither counted nor deleted here (they have their own sub-cap), so a task flood never evicts state rows.
   */
  async trimHistory(tx: AgentRunsTx, tenantId: string, userId: string, runId: string, keep: number): Promise<void> {
    await tx.$executeRaw(Prisma.sql`
      DELETE FROM agent_run_events
      WHERE tenant_id = ${tenantId} AND user_id = ${userId} AND run_id = ${runId} AND kind <> 'task'
        AND id IN (
          SELECT id FROM agent_run_events
          WHERE tenant_id = ${tenantId} AND user_id = ${userId} AND run_id = ${runId} AND kind <> 'task'
          ORDER BY received_at DESC, id DESC
          OFFSET ${keep}::bigint
        )`);
  }
}
