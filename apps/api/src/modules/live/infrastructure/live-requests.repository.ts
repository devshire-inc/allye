import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../../database/prisma.service.js";
import { retentionDeleteRuns } from "./live-requests-retention.js";

/**
 * Persistence of Live requests (ALY-268.1; AC-12, AC-16, BR-04, D-07, D-13, D-17). Prisma queries only, no business logic.
 *
 * - live_requests: create, read and ONE conditional state transition. Every timestamp is the database clock
 *   (`timezone('utc', now())`, the columns are `timestamp` in UTC); no JS Date is ever sent. A request's texts (phrase,
 *   questions) are nulled by the same UPDATE that makes it leave `pending`.
 * - live_request_audit: append-only. The repository has appendAudit and listAudit and nothing else; the database refuses UPDATE,
 *   direct DELETE and TRUNCATE (trigger). Rows leave only through retentionDeleteRun / live_requests_retention_delete_run.
 * - Raw SQL only because of the database clock, the per-run sequence and the conditional UPDATE ... RETURNING; every value is
 *   a bound parameter, every statement names the tenant.
 */

export const LIVE_REQUEST_STATES = ["pending", "answered", "delivered", "undelivered", "terminal", "expired"] as const;
export type LiveRequestState = (typeof LIVE_REQUEST_STATES)[number];
export type LiveRequestKind = "question" | "permission";
export type LiveRequestRisk = "normal" | "high";
export type LiveAuditEvent = "opened" | "answered" | "delivered" | "undelivered" | "terminal" | "expired";

/** The state machine: a request leaves `pending` once, an answered one is delivered or undelivered; the rest are final. */
export const LIVE_REQUEST_TRANSITIONS: Readonly<Record<LiveRequestState, readonly LiveRequestState[]>> = {
  pending: ["answered", "terminal", "expired"],
  answered: ["delivered", "undelivered"],
  delivered: [],
  undelivered: [],
  terminal: [],
  expired: [],
};

export interface LiveRequestRow {
  id: string;
  tenant_id: string;
  run_id: string;
  user_id: string;
  credential_id: string;
  kind: LiveRequestKind;
  tu: string | null;
  h: string | null;
  hash: string;
  risk: LiveRequestRisk;
  tool: string;
  phrase: string | null;
  questions: unknown;
  state: LiveRequestState;
  answerable: boolean;
  decision: unknown;
  nonce_failures: number;
  expires_at: Date;
  created_at: Date;
  resolved_at: Date | null;
  delivered_at: Date | null;
  /** ALY-289: the option ids the hook offered (a JSON array of ids, no text), or null. Written once at insert. */
  options: unknown;
  options_partial: boolean;
}

export interface NewLiveRequest {
  id: string;
  tenantId: string;
  runId: string;
  userId: string;
  credentialId: string;
  kind: LiveRequestKind;
  tu: string | null;
  h: string | null;
  hash: string;
  risk: LiveRequestRisk;
  tool: string;
  phrase: string | null;
  questions: unknown;
  answerable: boolean;
  /** Lifetime in seconds; expires_at = database now + ttl. */
  ttlSeconds: number;
  /**
   * The run's last accepted event seq at the open (ALY-268.5, AC-11). Kept as `decision.openSeq` while the request is pending so
   * a later `left_waiting_input` event ends it only when its seq is greater. The first transition replaces the decision.
   */
  openSeq?: number;
  /** The plugin's own ordering point (ALY-268.12), kept as `decision.openAfter` beside openSeq while pending; never exposed. */
  openAfter?: number;
  /** ALY-289: the option ids the hook offered (ids only, never text); null or omitted when the hook sent none. */
  options?: readonly string[] | null;
  /** ALY-289: true when the terminal shows something the hook does not offer. */
  optionsPartial?: boolean;
}

export interface LiveAuditEntry {
  id: string;
  tenantId: string;
  requestId: string;
  runId: string;
  event: LiveAuditEvent;
  actorKind: string;
  actorUserId: string | null;
  clientKind: string | null;
  /** Informational only (never trusted). */
  device: string | null;
  latencyMs: number | null;
  tool: string;
  risk: LiveRequestRisk;
  inputHash: string;
  phraseHash: string | null;
  decisionSummary: string | null;
  credentialId: string | null;
  /** ALY-289: the chosen option id and its scope; only on an `answered` row (closed sets, enforced by CHECKs). */
  optionId?: string | null;
  optionScope?: string | null;
  /** ALY-289: the deciding token's auth_time (epoch seconds); only on an `answered` row, never served on a wire shape. */
  authTime?: number | null;
}

export interface LiveAuditRow {
  id: string;
  tenant_id: string;
  request_id: string;
  run_id: string;
  seq: number;
  event: LiveAuditEvent;
  actor_kind: string;
  actor_user_id: string | null;
  client_kind: string | null;
  device: string | null;
  latency_ms: number | null;
  tool: string;
  risk: LiveRequestRisk;
  input_hash: string;
  phrase_hash: string | null;
  decision_summary: string | null;
  credential_id: string | null;
  at: Date;
}

export interface TransitionArgs {
  tenantId: string;
  id: string;
  /** The row must be in one of these states (the conditional part of the UPDATE). */
  from: readonly LiveRequestState[];
  to: LiveRequestState;
  /** Stored as the decision (or the expiry/terminal reason); kept as is when omitted. */
  decision?: Record<string, unknown> | null;
  /** Require `expires_at > now()` by the database clock (a decision never lands on an expired row). */
  requireUnexpired?: boolean;
  /** Require `expires_at <= now() - N seconds` by the database clock (the undelivered deadline). */
  expiredForSeconds?: number;
  /** Require `expires_at <= now()` by the database clock (expiry by time; a still-live request is never expired by it). */
  requirePastExpiry?: boolean;
  /** Require `nonce_failures < N` (a locked request is never answered, even by a racing correct nonce). */
  maxNonceFailures?: number;
}

/** A request row read for `wait`: `past_expiry` is `expires_at <= now()` by the database clock. */
export type LiveRequestWaitRow = LiveRequestRow & { past_expiry: boolean };

/** Where a system sweep finds a request; the transition itself names tenant and id. */
export interface LiveRequestRef {
  tenant_id: string;
  id: string;
}

type Client = PrismaService | Prisma.TransactionClient;

/** What the open path needs to know about a user's recent requests (all by the database clock). */
export interface OpenLimitsSnapshot {
  /** Requests the user opened in the last `opensWindowSeconds`. */
  opensInWindow: number;
  /** Seconds since the oldest of those (0 when none). */
  oldestOpenAgeSeconds: number;
  /** Answerable requests still pending (unexpired) on the run and for the user. */
  pendingOnRun: number;
  pendingForUser: number;
  /** Seconds until the soonest of those pending requests expires (0 when none). */
  soonestPendingExpirySeconds: number;
  /** Answerable requests of the user that expired in the last `unseenWindowSeconds`. */
  recentlyExpired: number;
  /**
   * ALY-274 the database-clock instant of the newest counted unseen expiry (`resolved_at` of a swept one, `expires_at` of a
   * pending one past its expiry), or null when none. The circuit-trip reset clears only what was confirmed at or before it.
   */
  newestUnseenExpiryAt?: Date | null;
}

/** The database clock as the `timestamp` (UTC) the columns hold. */
const DB_NOW = Prisma.sql`timezone('utc', now())`;
const COLUMNS = Prisma.sql`id, tenant_id, run_id, user_id, credential_id, kind, tu, h, hash, risk, tool, phrase, questions, state,
      answerable, decision, nonce_failures, expires_at, created_at, resolved_at, delivered_at, options, options_partial`;

/**
 * The free text a person typed lives in `decision` as `message` (permission) and `answers[*].other`
 * (question). This builds the SQL expression that is `expr` without those two keys, keeping behavior, picks, q, reason and
 * any summary. Purge inventory of every text column / jsonb text key: live_requests.phrase, live_requests.questions,
 * live_requests.decision.message, live_requests.decision.answers[].other.
 */
export const LIVE_TEXT_COLUMNS = ["phrase", "questions"] as const;
export const LIVE_DECISION_TEXT_KEYS = ["message", "answers[].other"] as const;
export function stripDecisionText(expr: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(CASE
      WHEN ${expr} IS NULL OR jsonb_typeof(${expr}) <> 'object' THEN ${expr}
      WHEN jsonb_typeof(${expr} -> 'answers') = 'array'
        THEN jsonb_set(${expr} - 'message', '{answers}',
               COALESCE((SELECT jsonb_agg(CASE WHEN jsonb_typeof(a) = 'object' THEN a - 'other' ELSE a END)
                           FROM jsonb_array_elements(${expr} -> 'answers') AS a), '[]'::jsonb))
      ELSE ${expr} - 'message'
    END)`;
}

/**
 * Rows that may still hold a request text: the exact predicate of the partial index `live_requests_stale_text_idx`
 * (db/migrations/202610301200_live_requests/00_schema.sql). Keep both byte-for-byte equivalent: the planner only uses the index
 * when the statement's WHERE implies the index predicate. Already-clean rows are outside the index, so the 24 h backstops
 * never rescan history. `decision::text LIKE '%"other"%'` is the immutable stand-in for answers[*].other (a jsonb path
 * function is only STABLE and cannot be indexed); after the strip no free text is left in `decision`, so it cannot match.
 */
export const LIVE_STALE_TEXT_PREDICATE = Prisma.sql`(phrase IS NOT NULL OR questions IS NOT NULL OR jsonb_exists(decision, 'message') OR decision::text LIKE '%"other"%')`;

/** Rows per sweeper tick and statement for the 24 h backstops; a backlog drains over the next ticks. */
export const LIVE_STALE_TEXT_BATCH = 500;

@Injectable()
export class LiveRequestsRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Inserts a `pending` request; created_at and expires_at come from the database clock. */
  async createRequest(input: NewLiveRequest, client: Client = this.prisma): Promise<LiveRequestRow> {
    const rows = await client.$queryRaw<LiveRequestRow[]>(Prisma.sql`
      INSERT INTO live_requests (id, tenant_id, run_id, user_id, credential_id, kind, tu, h, hash, risk, tool, phrase, questions,
                                 state, answerable, decision, options, options_partial, expires_at, created_at)
      VALUES (${input.id}, ${input.tenantId}, ${input.runId}, ${input.userId}, ${input.credentialId}, ${input.kind}, ${input.tu},
              ${input.h}, ${input.hash}, ${input.risk}, ${input.tool}, ${input.phrase}, ${jsonOrNull(input.questions)}::jsonb,
              'pending', ${input.answerable}, ${jsonOrNull(input.openSeq === undefined ? null : input.openAfter === undefined ? { openSeq: input.openSeq } : { openSeq: input.openSeq, openAfter: input.openAfter })}::jsonb,
              ${jsonOrNull(input.options)}::jsonb, ${input.optionsPartial === true},
              ${DB_NOW} + make_interval(secs => ${input.ttlSeconds}), ${DB_NOW})
      RETURNING ${COLUMNS}`);
    return rows[0];
  }

  /** The run when it exists, is not ended and belongs to the user and tenant; null otherwise (a foreign run is not found). */
  async findOpenRun(
    tenantId: string,
    userId: string,
    runId: string,
    client: Client = this.prisma,
  ): Promise<{ id: string; last_seq: number } | null> {
    const rows = await client.$queryRaw<{ id: string; last_seq: number }[]>(
      Prisma.sql`SELECT id, last_seq::float8 AS last_seq FROM agent_runs WHERE id = ${runId} AND tenant_id = ${tenantId} AND user_id = ${userId} AND ended_at IS NULL FOR KEY SHARE`,
    );
    return rows[0] ?? null;
  }

  /**
   * ALY-268.13: the caller's own OPEN run for a session hash (sha256 of the session id, as the ingest stores it), or null.
   * Scoped by tenant AND user AND the credential that last ingested the run (agent_runs.hook_credential_id), open only. Several
   * open runs can share a hash only across agent kinds (the unique key is tenant, user, kind, hash): the most recently active one
   * wins (last_event_at, then id). One statement, same lock as findOpenRun, so every miss looks the same (no existence disclosure).
   */
  async findOpenRunBySession(
    tenantId: string,
    userId: string,
    credentialId: string,
    sessionHash: string,
    client: Client = this.prisma,
  ): Promise<{ id: string; last_seq: number } | null> {
    const rows = await client.$queryRaw<{ id: string; last_seq: number }[]>(
      Prisma.sql`SELECT id, last_seq::float8 AS last_seq FROM agent_runs WHERE tenant_id = ${tenantId} AND user_id = ${userId} AND hook_credential_id = ${credentialId} AND client_session_hash = ${sessionHash} AND ended_at IS NULL ORDER BY last_event_at DESC, id DESC LIMIT 1 FOR KEY SHARE`,
    );
    return rows[0] ?? null;
  }

  /**
   * The owner's Detailed Live flag as of a FOR SHARE lock on the settings row, on the open transaction's
   * client. Same statements and lock order as the ingest's lockDetailedLive: run row (findOpenRun, FOR KEY SHARE) first, then this
   * row, then the request insert. upsertWithDetailedLive takes the runs FOR UPDATE, then updates this row (conflicts with the
   * share lock), then purges, so an open either commits before the purge (the purge sees its row) or reads the new value.
   * The default row is created first (ON CONFLICT DO NOTHING) so a user without a settings row is serialized too. No row = on.
   */
  async lockDetailedLive(userId: string, tx: Client): Promise<boolean> {
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO user_settings (id, user_id, theme, detailed_live, created_at, updated_at)
      VALUES (gen_random_uuid()::text, ${userId}, 'system', true, now(), now())
      ON CONFLICT (user_id) DO NOTHING`);
    const rows = await tx.$queryRaw<{ detailed_live: boolean }[]>(
      Prisma.sql`SELECT detailed_live FROM user_settings WHERE user_id = ${userId} FOR SHARE`,
    );
    return rows.length === 0 ? true : rows[0].detailed_live;
  }

  /**
   * Runs `fn` in a transaction holding a per-user advisory lock, so the caps and the rate limit are checked and the row
   * inserted without a concurrent open of the same user slipping between them.
   */
  withUserOpenLock<T>(tenantId: string, userId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      // executeRaw: the lock function returns void, which queryRaw cannot deserialize
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`live-request-open:${tenantId}:${userId}`}, 0))`);
      return fn(tx);
    });
  }

  /** Counts for the open limits and the circuit breaker (AC-04, AC-05); one statement, database clock. */
  async openLimits(
    tenantId: string,
    userId: string,
    runId: string,
    windows: { opensSeconds: number; unseenSeconds: number },
    client: Client = this.prisma,
  ): Promise<OpenLimitsSnapshot> {
    const rows = await client.$queryRaw<
      {
        opens: number;
        oldest_open_age: number | null;
        pending_run: number;
        pending_user: number;
        soonest_expiry: number | null;
        expired: number;
        newest_expired: Date | null;
      }[]
    >(Prisma.sql`
      SELECT count(*) FILTER (WHERE created_at > ${DB_NOW} - make_interval(secs => ${windows.opensSeconds}))::int AS opens,
             EXTRACT(EPOCH FROM (${DB_NOW} - min(created_at) FILTER (WHERE created_at > ${DB_NOW} - make_interval(secs => ${windows.opensSeconds}))))::float AS oldest_open_age,
             count(*) FILTER (WHERE state = 'pending' AND answerable AND expires_at > ${DB_NOW} AND run_id = ${runId})::int AS pending_run,
             count(*) FILTER (WHERE state = 'pending' AND answerable AND expires_at > ${DB_NOW})::int AS pending_user,
             EXTRACT(EPOCH FROM (min(expires_at) FILTER (WHERE state = 'pending' AND answerable AND expires_at > ${DB_NOW}) - ${DB_NOW}))::float AS soonest_expiry,
             count(*) FILTER (WHERE answerable AND ((state = 'expired' AND resolved_at > ${DB_NOW} - make_interval(secs => ${windows.unseenSeconds}))
                                                   OR (state = 'pending' AND expires_at <= ${DB_NOW} AND expires_at > ${DB_NOW} - make_interval(secs => ${windows.unseenSeconds}))))::int AS expired,
             max(CASE WHEN state = 'expired' THEN resolved_at ELSE expires_at END) FILTER (WHERE answerable AND ((state = 'expired' AND resolved_at > ${DB_NOW} - make_interval(secs => ${windows.unseenSeconds}))
                                                   OR (state = 'pending' AND expires_at <= ${DB_NOW} AND expires_at > ${DB_NOW} - make_interval(secs => ${windows.unseenSeconds})))) AS newest_expired
        FROM live_requests
       WHERE tenant_id = ${tenantId} AND user_id = ${userId}
         AND created_at > ${DB_NOW} - make_interval(secs => ${Math.max(windows.opensSeconds, windows.unseenSeconds) + 200})`);
    const row = rows[0];
    return {
      opensInWindow: row?.opens ?? 0,
      oldestOpenAgeSeconds: row?.oldest_open_age ?? 0,
      pendingOnRun: row?.pending_run ?? 0,
      pendingForUser: row?.pending_user ?? 0,
      soonestPendingExpirySeconds: row?.soonest_expiry ?? 0,
      recentlyExpired: row?.expired ?? 0,
      newestUnseenExpiryAt: row?.newest_expired ? new Date(row.newest_expired) : null,
    };
  }

  /** True when one of the user's push subscriptions had a successful send or heartbeat within `withinSeconds` (database clock). */
  async hasRecentPushSuccess(userId: string, withinSeconds: number, client: Client = this.prisma): Promise<boolean> {
    const rows = await client.$queryRaw<{ ok: boolean }[]>(Prisma.sql`
      SELECT EXISTS (SELECT 1 FROM live_push_subscriptions
                      WHERE user_id = ${userId} AND last_ok_at IS NOT NULL
                        AND last_ok_at > ${DB_NOW} - make_interval(secs => ${withinSeconds})) AS ok`);
    return rows[0]?.ok === true;
  }

  async findById(tenantId: string, id: string, client: Client = this.prisma): Promise<LiveRequestRow | null> {
    const rows = await client.$queryRaw<LiveRequestRow[]>(
      Prisma.sql`SELECT ${COLUMNS} FROM live_requests WHERE tenant_id = ${tenantId} AND id = ${id}`,
    );
    return rows[0] ?? null;
  }

  /** `wait`: the row plus whether it is past its expiry by the database clock (one short query per poll, no transaction). */
  async findForWait(tenantId: string, id: string, client: Client = this.prisma): Promise<LiveRequestWaitRow | null> {
    const rows = await client.$queryRaw<LiveRequestWaitRow[]>(Prisma.sql`
      SELECT ${COLUMNS}, (expires_at <= ${DB_NOW}) AS past_expiry
        FROM live_requests WHERE tenant_id = ${tenantId} AND id = ${id}`);
    return rows[0] ?? null;
  }

  /**
   * The pending requests of a run (terminal detection). The tenant and user come from the run row itself, so a request is only
   * ever matched with the run that owns it.
   */
  async findPendingByRun(runId: string, client: Client = this.prisma): Promise<LiveRequestRow[]> {
    return client.$queryRaw<LiveRequestRow[]>(Prisma.sql`
      SELECT ${COLUMNS} FROM live_requests
       WHERE run_id = ${runId} AND state = 'pending'
         AND (tenant_id, user_id) IN (SELECT tenant_id, user_id FROM agent_runs WHERE id = ${runId})
       ORDER BY created_at ASC`);
  }

  // ─── Sweeper reads (system-wide by design: the transition that follows names tenant and id; database clock only) ───

  /** Pending requests past `expires_at`. */
  async listExpiredPending(limit: number, client: Client = this.prisma): Promise<LiveRequestRef[]> {
    return client.$queryRaw<LiveRequestRef[]>(Prisma.sql`
      SELECT tenant_id, id FROM live_requests
       WHERE state = 'pending' AND expires_at <= ${DB_NOW}
       ORDER BY expires_at ASC LIMIT ${limit}`);
  }

  /** Answered requests with no ack whose deadline (expires_at + grace) has passed. */
  async listUnackedAnswered(graceSeconds: number, limit: number, client: Client = this.prisma): Promise<LiveRequestRef[]> {
    return client.$queryRaw<LiveRequestRef[]>(Prisma.sql`
      SELECT tenant_id, id FROM live_requests
       WHERE state = 'answered' AND expires_at <= ${DB_NOW} - make_interval(secs => ${graceSeconds})
       ORDER BY expires_at ASC LIMIT ${limit}`);
  }

  /**
   * AC-24 backstop: nulls the texts of requests created more than `ageSeconds` ago that still have them, at most
   * LIVE_STALE_TEXT_BATCH per call (oldest first; `= ANY(ARRAY(...))` makes the planner use the primary key for the outer
   * UPDATE instead of scanning the table). Its WHERE implies the partial index predicate, and the UPDATE removes the
   * row from it, so a second call touches nothing.
   */
  async nullStaleTexts(ageSeconds: number, client: Client = this.prisma): Promise<number> {
    return client.$executeRaw(Prisma.sql`
      UPDATE live_requests SET phrase = NULL, questions = NULL
       WHERE id = ANY(ARRAY(SELECT id FROM live_requests
                     WHERE (phrase IS NOT NULL OR questions IS NOT NULL)
                       AND created_at <= ${DB_NOW} - make_interval(secs => ${ageSeconds})
                     ORDER BY created_at ASC LIMIT ${LIVE_STALE_TEXT_BATCH}))`);
  }

  /**
   * Backstop: strips `decision.message` and `decision.answers[*].other` from requests created more than `ageSeconds`
   * ago, in any state (the other decision keys stay), at most LIVE_STALE_TEXT_BATCH per call (oldest first). It uses the
   * same predicate as the partial index; only rows that would change are touched (and counted), so it is idempotent and a
   * row the strip cannot change never fills the batch.
   */
  async stripStaleDecisionTexts(ageSeconds: number, client: Client = this.prisma): Promise<number> {
    return client.$executeRaw(Prisma.sql`
      UPDATE live_requests SET decision = ${stripDecisionText(Prisma.sql`decision`)}
       WHERE id = ANY(ARRAY(SELECT id FROM live_requests
                     WHERE ${LIVE_STALE_TEXT_PREDICATE}
                       AND decision IS NOT NULL
                       AND created_at <= ${DB_NOW} - make_interval(secs => ${ageSeconds})
                       AND decision IS DISTINCT FROM ${stripDecisionText(Prisma.sql`decision`)}
                     ORDER BY created_at ASC LIMIT ${LIVE_STALE_TEXT_BATCH}))`);
  }

  /** The (tenant, user) pairs that hold a pending request with texts (their Detailed Live setting is checked by the caller). */
  async listPendingTextOwners(limit: number, client: Client = this.prisma): Promise<Array<{ tenant_id: string; user_id: string }>> {
    return client.$queryRaw<Array<{ tenant_id: string; user_id: string }>>(Prisma.sql`
      SELECT DISTINCT tenant_id, user_id FROM live_requests
       WHERE state = 'pending' AND (phrase IS NOT NULL OR questions IS NOT NULL)
       LIMIT ${limit}`);
  }

  /** Detailed Live is off for the owner: the pending requests lose their texts. */
  async nullPendingTexts(tenantId: string, userId: string, client: Client = this.prisma): Promise<number> {
    return client.$executeRaw(Prisma.sql`
      UPDATE live_requests SET phrase = NULL, questions = NULL, answerable = FALSE
       WHERE tenant_id = ${tenantId} AND user_id = ${userId} AND state = 'pending'
         AND (phrase IS NOT NULL OR questions IS NOT NULL OR answerable)`);
  }

  /** The requests of one run owned by the user (ownership is proven through the run), newest first. */
  async listByRun(tenantId: string, userId: string, runId: string, client: Client = this.prisma): Promise<LiveRequestRow[]> {
    return client.$queryRaw<LiveRequestRow[]>(Prisma.sql`
      SELECT ${COLUMNS} FROM live_requests
       WHERE tenant_id = ${tenantId} AND user_id = ${userId} AND run_id = ${runId}
       ORDER BY created_at DESC, id DESC`);
  }

  /** True when the run exists (any state) and belongs to the user and tenant: the owner read's 404 gate (AC-15). */
  async ownsRun(tenantId: string, userId: string, runId: string, client: Client = this.prisma): Promise<boolean> {
    const rows = await client.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT id FROM agent_runs WHERE id = ${runId} AND tenant_id = ${tenantId} AND user_id = ${userId}`,
    );
    return rows.length > 0;
  }

  /** The newest `limit` requests of one run owned by the user (tenant, user and run all in the predicate), newest first. */
  async listRecentByRun(tenantId: string, userId: string, runId: string, limit: number, client: Client = this.prisma): Promise<LiveRequestRow[]> {
    return client.$queryRaw<LiveRequestRow[]>(Prisma.sql`
      SELECT ${COLUMNS} FROM live_requests
       WHERE tenant_id = ${tenantId} AND user_id = ${userId} AND run_id = ${runId}
       ORDER BY created_at DESC, id DESC
       LIMIT ${limit}`);
  }

  /**
   * The audit rows of the given requests in ONE statement (no N+1): oldest first per request, at most `perRequest` each. Ownership
   * is proven through the run (tenant and user), like listAudit.
   */
  async listAuditForRequests(
    tenantId: string,
    userId: string,
    runId: string,
    requestIds: readonly string[],
    perRequest: number,
    client: Client = this.prisma,
  ): Promise<LiveAuditRow[]> {
    if (requestIds.length === 0) return [];
    return client.$queryRaw<LiveAuditRow[]>(Prisma.sql`
      SELECT id, tenant_id, request_id, run_id, seq, event, actor_kind, actor_user_id, client_kind, device, latency_ms, tool, risk,
             input_hash, phrase_hash, decision_summary, credential_id, at
        FROM (
          SELECT a.*, row_number() OVER (PARTITION BY a.request_id ORDER BY a.seq ASC) AS rn
            FROM live_request_audit a
            JOIN agent_runs r ON r.id = a.run_id
           WHERE a.tenant_id = ${tenantId} AND r.tenant_id = ${tenantId} AND r.user_id = ${userId} AND a.run_id = ${runId}
             AND a.request_id IN (${Prisma.join([...requestIds])})
        ) ranked
       WHERE rn <= ${perRequest}
       ORDER BY request_id, seq ASC`);
  }

  /** Idempotent open: the pending, unexpired request of the run for the same (tu, kind), if any. */
  async findPendingByKey(
    tenantId: string,
    runId: string,
    tu: string | null,
    kind: LiveRequestKind,
    client: Client = this.prisma,
  ): Promise<LiveRequestRow | null> {
    const rows = await client.$queryRaw<LiveRequestRow[]>(Prisma.sql`
      SELECT ${COLUMNS} FROM live_requests
       WHERE tenant_id = ${tenantId} AND run_id = ${runId} AND kind = ${kind} AND tu IS NOT DISTINCT FROM ${tu}
         AND state = 'pending' AND expires_at > ${DB_NOW}
       ORDER BY created_at DESC LIMIT 1`);
    return rows[0] ?? null;
  }

  /**
   * THE state transition (D-17): one conditional UPDATE ... WHERE state IN (from) [AND expires_at > now()] RETURNING.
   * Returns the new row, or null when nothing matched (the race loser, an expired row, a row in another state). Leaving
   * `pending` nulls phrase and questions in the same statement; resolved_at / delivered_at are the database clock.
   */
  async transition(args: TransitionArgs, client: Client = this.prisma): Promise<LiveRequestRow | null> {
    for (const from of args.from) {
      if (!LIVE_REQUEST_TRANSITIONS[from]?.includes(args.to)) throw new Error(`live request transition ${from} -> ${args.to} is not allowed`);
    }
    const expiryGuard = args.requireUnexpired ? Prisma.sql`AND expires_at > ${DB_NOW}` : Prisma.empty;
    const nonceGuard = args.maxNonceFailures === undefined ? Prisma.empty : Prisma.sql`AND nonce_failures < ${args.maxNonceFailures}`;
    const pastExpiryGuard = args.requirePastExpiry ? Prisma.sql`AND expires_at <= ${DB_NOW}` : Prisma.empty;
    const deadlineGuard =
      args.expiredForSeconds === undefined ? Prisma.empty : Prisma.sql`AND expires_at <= ${DB_NOW} - make_interval(secs => ${args.expiredForSeconds})`;
    const rows = await client.$queryRaw<LiveRequestRow[]>(Prisma.sql`
      UPDATE live_requests SET
             state = ${args.to}::text,
             decision = CASE WHEN ${args.to}::text IN ('delivered', 'undelivered')
                             THEN ${stripDecisionText(Prisma.sql`COALESCE(${jsonOrNull(args.decision)}::jsonb, decision)`)}
                             ELSE COALESCE(${jsonOrNull(args.decision)}::jsonb, decision) END,
             phrase = CASE WHEN state = 'pending' THEN NULL ELSE phrase END,
             questions = CASE WHEN state = 'pending' THEN NULL ELSE questions END,
             resolved_at = CASE WHEN ${args.to}::text IN ('answered', 'terminal', 'expired') THEN ${DB_NOW} ELSE resolved_at END,
             delivered_at = CASE WHEN ${args.to}::text = 'delivered' THEN ${DB_NOW} ELSE delivered_at END
       WHERE id = ${args.id} AND tenant_id = ${args.tenantId} AND state IN (${Prisma.join([...args.from])})
             ${expiryGuard} ${pastExpiryGuard} ${deadlineGuard} ${nonceGuard}
       RETURNING ${COLUMNS}`);
    return rows[0] ?? null;
  }

  /**
   * Transition + audit in ONE transaction (D-17, AC-12): `transitionWithAudit(args, buildAudit) -> row | null`.
   * Runs the conditional UPDATE and, only when it matched a row, appends the audit row built from the new row on the same tx
   * client; an audit failure rolls the transition back, a lost race (null) writes no audit. Callers publish events AFTER it
   * returns (after commit). Reused by ack, cancel and undelivered (268.4) and by the answer, expiry and cancel paths later.
   */
  transitionWithAudit(args: TransitionArgs, buildAudit: (row: LiveRequestRow) => LiveAuditEntry): Promise<LiveRequestRow | null> {
    return this.prisma.$transaction(async (tx) => {
      const row = await this.transition(args, tx);
      if (!row) return null;
      await this.appendAudit(buildAudit(row), tx);
      return row;
    });
  }

  /**
   * Counts one nonce mismatch with ONE conditional UPDATE ... RETURNING (atomic; concurrent mismatches get distinct counts).
   * Returns the new count, or null when the request is not pending or already holds `max` failures (locked).
   */
  async recordNonceFailure(tenantId: string, id: string, max = 3, client: Client = this.prisma): Promise<number | null> {
    const rows = await client.$queryRaw<{ nonce_failures: number }[]>(Prisma.sql`
      UPDATE live_requests SET nonce_failures = nonce_failures + 1
       WHERE id = ${id} AND tenant_id = ${tenantId} AND state = 'pending' AND nonce_failures < ${max}
       RETURNING nonce_failures`);
    return rows[0]?.nonce_failures ?? null;
  }

  /** AC-05: the user's decisions in the last `withinSeconds` (audit `answered` rows, database clock) and the age of the oldest. */
  async countRecentAnswers(
    tenantId: string,
    userId: string,
    withinSeconds: number,
    client: Client = this.prisma,
  ): Promise<{ count: number; oldestAgeSeconds: number }> {
    const rows = await client.$queryRaw<{ n: number; oldest: number | null }[]>(Prisma.sql`
      SELECT count(*)::int AS n, EXTRACT(EPOCH FROM (${DB_NOW} - min(at)))::float AS oldest
        FROM live_request_audit
       WHERE tenant_id = ${tenantId} AND actor_user_id = ${userId} AND event = 'answered'
         AND at > ${DB_NOW} - make_interval(secs => ${withinSeconds})`);
    return { count: rows[0]?.n ?? 0, oldestAgeSeconds: rows[0]?.oldest ?? 0 };
  }

  /**
   * Appends one audit row with the next per-run `seq` (1, 2, ...). A per-run advisory lock serializes the sequence; the unique
   * (run_id, seq) is the backstop. Pass the transaction of the state change to make both atomic. Returns the seq.
   */
  async appendAudit(entry: LiveAuditEntry, tx?: Prisma.TransactionClient): Promise<number> {
    const run = async (client: Prisma.TransactionClient): Promise<number> => {
      // executeRaw: the lock function returns void, which queryRaw cannot deserialize
      await client.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`live-request-audit:${entry.runId}`}, 0))`);
      const rows = await client.$queryRaw<{ seq: number }[]>(Prisma.sql`
        INSERT INTO live_request_audit (id, tenant_id, request_id, run_id, seq, event, actor_kind, actor_user_id, client_kind, device,
                                        latency_ms, tool, risk, input_hash, phrase_hash, decision_summary, credential_id, option_id, option_scope, auth_time, at)
        SELECT ${entry.id}, ${entry.tenantId}, ${entry.requestId}, ${entry.runId}, COALESCE(MAX(seq), 0) + 1, ${entry.event},
               ${entry.actorKind}, ${entry.actorUserId}, ${entry.clientKind}, ${entry.device}, ${entry.latencyMs}, ${entry.tool},
               ${entry.risk}, ${entry.inputHash}, ${entry.phraseHash}, ${entry.decisionSummary}, ${entry.credentialId}, ${entry.optionId ?? null},
               ${entry.optionScope ?? null}, ${entry.authTime ?? null}::bigint, ${DB_NOW}
          FROM live_request_audit
         WHERE run_id = ${entry.runId}
        RETURNING seq`);
      return rows[0].seq;
    };
    return tx ? run(tx) : this.prisma.$transaction(run);
  }

  /** The audit rows of a run the user owns (ownership proven through the run), in seq order. */
  async listAudit(tenantId: string, userId: string, runId: string, client: Client = this.prisma): Promise<LiveAuditRow[]> {
    return client.$queryRaw<LiveAuditRow[]>(Prisma.sql`
      SELECT a.id, a.tenant_id, a.request_id, a.run_id, a.seq, a.event, a.actor_kind, a.actor_user_id, a.client_kind, a.device,
             a.latency_ms, a.tool, a.risk, a.input_hash, a.phrase_hash, a.decision_summary, a.credential_id, a.at
        FROM live_request_audit a
        JOIN agent_runs r ON r.id = a.run_id
       WHERE a.tenant_id = ${tenantId} AND r.tenant_id = ${tenantId} AND r.user_id = ${userId} AND a.run_id = ${runId}
       ORDER BY a.seq ASC`);
  }

  /** Deletes a run's audit rows and requests through the security-definer function (the sole deletion path). */
  retentionDeleteRun(runId: string, client: Client = this.prisma): Promise<number> {
    return retentionDeleteRuns(client, [runId]);
  }
}

function jsonOrNull(value: unknown): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value);
}
