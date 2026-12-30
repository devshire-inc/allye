/**
 * v2 embedding backfill (ALY-38.4; AC-04, AC-05, BR-04, D-55).
 *
 * Pure functions with injected dependencies (a `pg` connection factory, the v2
 * EmbeddingPort, sleep, logger): no Nest DI, so scripts/backfill-embeddings-v2.ts
 * is a thin wrapper and everything here is compiled and unit-tested.
 *
 * What it does, per table (memories, api_endpoint_embeddings):
 *   1. keyset batches (id > cursor ORDER BY id LIMIT n) of rows with
 *      `embedding_v2 IS NULL AND <EMBEDDABLE_ROWS>`, selected `FOR UPDATE ... SKIP LOCKED`
 *      in a short transaction that is committed BEFORE the provider call (a PATCH is
 *      never blocked by a provider round trip; a row a writer holds is simply skipped
 *      and picked up by the next run);
 *   2. the text is built with the SAME builders as the write paths;
 *   3. embedDocuments on the v2 port (documents, never queries; there is no v1 port in
 *      the dependencies, so a cross-version fallback cannot exist);
 *   4. a short transaction of guarded UPDATEs: `embedding_v2 IS NULL` AND the text still
 *      equals the embedded text (sha256 guard, or column equality for endpoints, which
 *      have no updated_at). A row that changed or was already written by a dual write
 *      wins; the result is dropped and counted as skipped_stale.
 *
 * Output is counts and error classes only (never ids, text, vectors, labels or keys).
 */
import { Prisma } from "@prisma/client";
import {
  EmbeddingError,
  EmbeddingVersionUnavailableError,
  isUsableEmbeddingLabel,
  type EmbeddingPort,
} from "../llm/ports/embedding.port.js";
import {
  EMBEDDING_DIMENSIONS,
  buildMemoryEmbeddingText,
  embeddedTextHash,
  embeddedTextHashMatches,
  vectorLiteral,
} from "./infrastructure/embeddings.repository.js";
import { buildApiEndpointEmbeddingText } from "../api-catalog/infrastructure/api-catalog.repository.js";

export const BACKFILL_TABLES = [
  "memories",
  "api_endpoint_embeddings",
] as const;
export type BackfillTable = (typeof BACKFILL_TABLES)[number];

/** Fixed pg_try_advisory_lock key: one backfill run at a time per database. */
export const BACKFILL_ADVISORY_LOCK_KEY = "3804000001";

export const DEFAULT_BATCH_SIZE = 50;
export const MAX_BATCH_SIZE = 200;
/** Conservative pause between provider calls (NFR-01); the port's own limiter still applies. */
export const DEFAULT_DELAY_MS = 1000;
export const MAX_DELAY_MS = 600_000;
export const DEFAULT_MAX_RETRIES = 5;
export const DEFAULT_BACKOFF_BASE_MS = 1000;
/**
 * Retry-After is honoured up to this cap (also the cap of the exponential backoff); a longer
 * provider value is clamped to it.
 */
export const DEFAULT_BACKOFF_CAP_MS = 120_000;
/**
 * Texts longer than this are never sent (counted skipped_oversize, left NULL): a text the
 * provider would reject (HTTP 400/413) cannot be fixed by retrying. ~8k tokens of English.
 */
export const MAX_TEXT_CHARS = 32_000;

/**
 * The oversize rule, in code points (Postgres char_length counts code points, not UTF-16
 * units). The same bound is part of EMBEDDABLE_ROWS, so an oversize row is outside the
 * backfill selection, the coverage total and the null-rows count alike; the backfill keeps
 * this check as a safety net (skipped_oversize) that the predicate makes unreachable.
 */
export function exceedsMaxTextChars(text: string): boolean {
  if (text.length <= MAX_TEXT_CHARS) return false;
  let n = 0;
  for (const _ of text) {
    if (++n > MAX_TEXT_CHARS) return true;
  }
  return false;
}

/**
 * Regex class matching ONE non-whitespace character, where "whitespace" is exactly what JS
 * String.prototype.trim() strips (WhiteSpace + LineTerminator: U+0009-000D, U+0020, U+00A0,
 * U+1680, U+2000-200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF). The same source is
 * valid in a JS RegExp and in a Postgres ARE (\uXXXX escapes), and a unit test proves the
 * agreement for every BMP code point, so the SQL predicate and the JS blank check cannot drift.
 */
export const NON_WHITESPACE_CLASS =
  "[^\\u0009-\\u000d\\u0020\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]";

/**
 * Rows that are worth a v2 vector, per table, as SQL over the alias `t`. Derived from
 * what the search SQL can return and from what the write paths embed (ALY-38.11
 * coverage reuses these). No parameters: literals only.
 *
 * - memories: searchSimilarMemories / searchSimilarInTeam filter `archived_at IS NULL`
 *   and (by default) `invalidated_at IS NULL`; a row with no text has nothing to embed.
 *   Scope/user/team are ACCESS filters of a query, not a property of the row.
 * - ALL tables: the composed text must be at most MAX_TEXT_CHARS code points (the text the
 *   builders produce, measured with char_length). A longer text is never sent, so counting
 *   it as "missing" would keep the flip preflight below 100 percent forever. A row REJECTED
 *   by the provider (deterministic 4xx, rejected_input) is deliberately NOT excluded: it
 *   stays missing until its owner fixes the text.
 * - api_endpoint_embeddings: the endpoint searches join the CURRENT version of a
 *   non-deleted specification (`s.current_version_id = v.id AND s.deleted_at IS NULL`);
 *   endpoints of old versions or of deleted specs are not searchable.
 */
export const EMBEDDABLE_ROWS: Readonly<Record<BackfillTable, string>> = {
  memories: `t.archived_at IS NULL AND t.invalidated_at IS NULL AND (coalesce(t.title, '') ~ '${NON_WHITESPACE_CLASS}' OR t.content ~ '${NON_WHITESPACE_CLASS}') AND char_length(coalesce(t.title, '')) + 2 + char_length(t.content) <= ${MAX_TEXT_CHARS}`,
  api_endpoint_embeddings:
    "EXISTS (SELECT 1 FROM api_versions v JOIN api_specifications s ON s.id = v.specification_id AND s.current_version_id = v.id WHERE v.id = t.version_id AND s.deleted_at IS NULL)" +
    // buildApiEndpointEmbeddingText: parts joined by one newline, empty parts dropped.
    ` AND (char_length(t.method) + 1 + char_length(t.path)` +
    ` + CASE WHEN coalesce(t.summary, '') <> '' THEN 1 + char_length(t.summary) ELSE 0 END` +
    ` + CASE WHEN coalesce(t.description, '') <> '' THEN 1 + char_length(t.description) ELSE 0 END` +
    ` + CASE WHEN coalesce(array_length(t.tags, 1), 0) > 0 THEN 1 + 6 + char_length(array_to_string(t.tags, ', ')) ELSE 0 END` +
    ` + CASE WHEN coalesce(t.operation_id, '') <> '' THEN 1 + 11 + char_length(t.operation_id) ELSE 0 END) <= ${MAX_TEXT_CHARS}`,
};

/** Candidates: still without a v2 vector and embeddable. */
export function candidatePredicate(table: BackfillTable): string {
  return `t.embedding_v2 IS NULL AND ${EMBEDDABLE_ROWS[table]}`;
}

const SELECT_COLUMNS: Readonly<Record<BackfillTable, string>> = {
  memories: "t.id, t.user_id, t.title, t.content",
  api_endpoint_embeddings:
    "t.id, t.path, t.method, t.summary, t.description, t.operation_id, t.tags",
};

/**
 * Optional tenant scope (parameter placeholder given by the caller). The script never sets
 * it (it backfills everything); the real-DB suite does, so it cannot touch other suites' rows.
 */
function tenantClause(table: BackfillTable, placeholder: string): string {
  if (table === "api_endpoint_embeddings") {
    return `EXISTS (SELECT 1 FROM api_versions v JOIN api_specifications s ON s.id = v.specification_id WHERE v.id = t.version_id AND s.tenant_id = ${placeholder})`;
  }
  return `t.tenant_id = ${placeholder}`;
}

/**
 * Keyset batch select (parameters: $1 cursor id, $2 limit, $3 tenant when scoped).
 * Locks only the selected rows.
 */
export function buildSelectBatchSql(table: BackfillTable, scoped = false): string {
  return (
    `SELECT ${SELECT_COLUMNS[table]} FROM ${table} t ` +
    `WHERE ${candidatePredicate(table)} AND t.id > $1 ` +
    (scoped ? `AND ${tenantClause(table, "$3")} ` : "") +
    `ORDER BY t.id LIMIT $2 FOR UPDATE OF t SKIP LOCKED`
  );
}

/** Candidate count (parameter $1 tenant when scoped). */
export function buildCountSql(table: BackfillTable, scoped = false): string {
  return (
    `SELECT count(*)::int AS n FROM ${table} t WHERE ${candidatePredicate(table)}` +
    (scoped ? ` AND ${tenantClause(table, "$1")}` : "")
  );
}

/** Minimal `pg` client surface (Client or PoolClient). */
export interface PgClientLike {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: any[]; rowCount?: number | null }>; // eslint-disable-line @typescript-eslint/no-explicit-any
  end(): Promise<void>;
  /** `pg` Client: connection errors (the lock connection is watched for them). */
  on?(event: "error", listener: (e: Error) => void): unknown;
}

/** Counts-only fields: numbers, booleans and short closed-set tokens. */
export type LogFields = Record<string, number | boolean | string>;
export interface BackfillLogger {
  info(event: string, fields: LogFields): void;
  error(event: string, fields: LogFields): void;
}

export interface BackfillDeps {
  /** Opens one dedicated connection. Called for the lock and for the worker. */
  connect(): Promise<PgClientLike>;
  /** The v2 port (buildEmbeddingV2Port) or null when v2 is not configured. */
  port: EmbeddingPort | null;
  logger: BackfillLogger;
  sleep?: (ms: number) => Promise<void>;
}

export interface BackfillOptions {
  /** Writes happen only when this is false (see resolveDryRun). */
  dryRun: boolean;
  tables?: readonly BackfillTable[];
  batchSize?: number;
  delayMs?: number;
  maxRetries?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  /** Restrict every table to one tenant (tests and targeted repairs); default: everything. */
  tenantId?: string;
  /** Stop after this many rows were embedded (all tables together). */
  maxRows?: number;
  /** Checked between batches (signals); the current batch finishes. */
  signal?: { aborted: boolean };
}

export interface TableReport {
  table: BackfillTable;
  status: "done" | "failed" | "interrupted" | "dry_run";
  candidates?: number;
  scanned: number;
  embedded: number;
  skipped_stale: number;
  skipped_blank: number;
  skipped_oversize: number;
  failed: number;
  error_class?: string;
  /** Candidates still without v2 after the run (what the next run must do). */
  remaining?: number;
}

export type BackfillOutcome =
  | "completed"
  | "dry_run"
  | "already_running"
  | "not_configured"
  | "failed"
  | "interrupted"
  | "lock_lost";

export interface BackfillReport {
  outcome: BackfillOutcome;
  exitCode: 0 | 1;
  tables: TableReport[];
  /** True when --max-rows stopped the run before every candidate was processed. */
  maxRowsReached?: boolean;
}

/** Dry unless DRY_RUN is EXACTLY the string "false" (unset, "0", "False", " false" are all dry). */
export function resolveDryRun(value: string | undefined): boolean {
  return value !== "false";
}

export const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Error class token that is safe to log: never a message. */
export function errorClass(e: unknown): string {
  if (e instanceof EmbeddingError) return `EmbeddingError:${e.kind}`;
  if (e instanceof EmbeddingVersionUnavailableError) return "EmbeddingVersionUnavailableError";
  if (typeof e === "object" && e !== null) {
    const name = (e as { name?: unknown }).name;
    const code = (e as { code?: unknown }).code;
    const base = typeof name === "string" && /^[A-Za-z0-9_]{1,40}$/.test(name) ? name : "Error";
    return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `${base}:${code}` : base;
  }
  return "Error";
}

/**
 * Closed reason token for a failure to open (or keep) a database connection.
 * Derived from the error code and from fixed message patterns only; the
 * message itself is never logged (it can embed hosts or credentials).
 */
export type ConnectFailureReason =
  | "tls_verify_failed"
  | "connect_timeout"
  | "auth_failed"
  | "connect_failed"
  | "other";

const TLS_VERIFY_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "HOSTNAME_MISMATCH",
]);
const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
]);

export function connectFailureReason(e: unknown): ConnectFailureReason {
  if (typeof e !== "object" || e === null) return "other";
  const code = (e as { code?: unknown }).code;
  const message = (e as { message?: unknown }).message;
  const c = typeof code === "string" ? code : "";
  const m = typeof message === "string" ? message.slice(0, 300).toLowerCase() : "";
  if (TLS_VERIFY_CODES.has(c) || /self[- ]signed certificate|unable to verify the first certificate|certificate has expired|hostname\/ip does not match/.test(m)) {
    return "tls_verify_failed";
  }
  if (c === "28P01" || c === "28000" || /password authentication failed|authentication failed|no pg_hba\.conf entry/.test(m)) {
    return "auth_failed";
  }
  if (c === "ETIMEDOUT" || c === "ECONNABORTED" || /timeout expired|connection timeout|timed out/.test(m)) {
    return "connect_timeout";
  }
  if (NETWORK_CODES.has(c) || /connection terminated|connection refused|getaddrinfo/.test(m)) {
    return "connect_failed";
  }
  return "other";
}

class InvalidResultError extends Error {
  constructor() {
    super("InvalidResult");
    this.name = "InvalidResult";
  }
}

/** Not worth retrying: v2 is not configured or the provider refused deterministically. */
function isFatalProviderError(e: unknown): boolean {
  if (e instanceof EmbeddingVersionUnavailableError) return true;
  if (e instanceof EmbeddingError) {
    if (e.kind === "NotConfigured") return true;
    const s = e.httpStatus;
    if (s !== undefined && s >= 400 && s < 500 && s !== 408 && s !== 429) return true;
  }
  return false;
}

type Row = Record<string, unknown>;

interface Prepared {
  text: string;
  /** Guarded UPDATE for this row; the vector literal and label are bound. */
  update(vector: string, label: string): Prisma.Sql;
}

function prepareRow(table: BackfillTable, r: Row): Prepared {
  if (table === "memories") {
    const title = (r.title as string | null) ?? null;
    const content = r.content as string;
    const hash = embeddedTextHash(title, content);
    return {
      text: buildMemoryEmbeddingText(title, content),
      update: (vector, label) => Prisma.sql`
        UPDATE memories
        SET embedding_v2 = ${vector}::vector,
            embedding_model_v2 = ${label},
            embedded_at_v2 = NOW()
        WHERE id = ${r.id as string}
          AND user_id = ${r.user_id as string}
          AND embedding_v2 IS NULL
          AND ${embeddedTextHashMatches(hash)}`,
    };
  }
  const path = r.path as string;
  const method = r.method as string;
  const summary = (r.summary as string | null) ?? null;
  const description = (r.description as string | null) ?? null;
  const operationId = (r.operation_id as string | null) ?? null;
  const tags = (r.tags as string[] | null) ?? [];
  return {
    text: buildApiEndpointEmbeddingText({
      path,
      method,
      summary: summary ?? undefined,
      description: description ?? undefined,
      operationId: operationId ?? undefined,
      tags,
      deprecated: false,
    }),
    // Endpoints have no updated_at: the guard is equality of every column the text is built from.
    update: (vector, label) => Prisma.sql`
      UPDATE api_endpoint_embeddings
      SET embedding_v2 = ${vector}::vector,
          embedding_model_v2 = ${label},
          embedded_at_v2 = NOW()
      WHERE id = ${r.id as string}
        AND embedding_v2 IS NULL
        AND path = ${path}
        AND method = ${method}
        AND summary IS NOT DISTINCT FROM ${summary}::text
        AND description IS NOT DISTINCT FROM ${description}::text
        AND operation_id IS NOT DISTINCT FROM ${operationId}::text
        AND tags = ${tags}::text[]`,
  };
}

const newReport = (table: BackfillTable): TableReport => ({
  table,
  status: "done",
  scanned: 0,
  embedded: 0,
  skipped_stale: 0,
  skipped_blank: 0,
  skipped_oversize: 0,
  failed: 0,
});

async function safeEnd(c: PgClientLike | undefined): Promise<void> {
  if (!c) return;
  try {
    await c.end();
  } catch {
    /* closing the connection also releases a session advisory lock */
  }
}

/** Run-wide state shared by the table loops. */
interface RunState {
  lockLost: boolean;
  /** The work connection errored (idle disconnect while waiting for the provider). */
  workLost: boolean;
  /** Rows embedded so far, all tables. */
  embedded: number;
  maxRowsReached: boolean;
  /** Cheap keepalive of the lock connection; false when it is gone. */
  keepalive(): Promise<boolean>;
}

/** Runs the backfill. Never throws for operational failures: see report.outcome/exitCode. */
export async function runEmbeddingsV2Backfill(
  deps: BackfillDeps,
  options: BackfillOptions,
): Promise<BackfillReport> {
  const { logger } = deps;
  const tables = options.tables ?? BACKFILL_TABLES;
  const dryRun = options.dryRun;

  if (!dryRun && !deps.port) {
    logger.error("backfill_not_configured", { reason: "embedding_v2_not_configured" });
    return { outcome: "not_configured", exitCode: 1, tables: [] };
  }

  let lockClient: PgClientLike | undefined;
  let work: PgClientLike | undefined;
  let locked = false;
  const state: RunState = {
    lockLost: false,
    workLost: false,
    embedded: 0,
    maxRowsReached: false,
    keepalive: async () => !state.lockLost,
  };
  try {
    if (!dryRun) {
      lockClient = await deps.connect();
      lockClient.on?.("error", () => {
        state.lockLost = true;
      });
      const res = await lockClient.query(
        "SELECT pg_try_advisory_lock($1::bigint) AS locked",
        [BACKFILL_ADVISORY_LOCK_KEY],
      );
      locked = res.rows[0]?.locked === true;
      if (!locked) {
        logger.info("already_running", {});
        return { outcome: "already_running", exitCode: 0, tables: [] };
      }
      const lc = lockClient;
      state.keepalive = async () => {
        if (state.lockLost) return false;
        try {
          await lc.query("SELECT 1");
        } catch {
          state.lockLost = true;
        }
        return !state.lockLost;
      };
    }
    work = await deps.connect();
    work.on?.("error", () => {
      state.workLost = true;
    });
    const reports: TableReport[] = [];
    for (const table of tables) {
      if (options.signal?.aborted || state.lockLost || state.maxRowsReached) break;
      const report = dryRun
        ? await dryRunTable(work, table, logger, options.tenantId)
        : await backfillTable(work, table, deps, options, state);
      if (!dryRun) {
        report.remaining = await countRemaining(work, table, options.tenantId);
      } else {
        report.remaining = report.candidates;
      }
      reports.push(report);
      logger.info("table_done", {
        table,
        status: report.status,
        ...(report.candidates !== undefined ? { candidates: report.candidates } : {}),
        ...(report.remaining !== undefined ? { remaining: report.remaining } : {}),
        scanned: report.scanned,
        embedded: report.embedded,
        skipped_stale: report.skipped_stale,
        skipped_blank: report.skipped_blank,
        skipped_oversize: report.skipped_oversize,
        failed: report.failed,
        ...(report.error_class ? { error_class: report.error_class } : {}),
      });
      if (report.status === "interrupted") break;
    }
    const interrupted =
      reports.some((r) => r.status === "interrupted") ||
      (options.signal?.aborted === true && reports.length < tables.length);
    const failed = reports.some((r) => r.status === "failed" || r.failed > 0);
    const outcome: BackfillOutcome = state.lockLost
      ? "lock_lost"
      : failed
        ? "failed"
        : interrupted
          ? "interrupted"
          : dryRun
            ? "dry_run"
            : "completed";
    return {
      outcome,
      exitCode: failed || interrupted || state.lockLost ? 1 : 0,
      tables: reports,
      ...(state.maxRowsReached ? { maxRowsReached: true } : {}),
    };
  } catch (e) {
    logger.error("backfill_error", {
      error_class: errorClass(e),
      reason: connectFailureReason(e),
    });
    return { outcome: "failed", exitCode: 1, tables: [] };
  } finally {
    if (locked && lockClient) {
      try {
        await lockClient.query("SELECT pg_advisory_unlock($1::bigint)", [
          BACKFILL_ADVISORY_LOCK_KEY,
        ]);
      } catch {
        /* the connection close below releases it anyway */
      }
    }
    await safeEnd(work);
    await safeEnd(lockClient);
  }
}

async function countCandidates(
  client: PgClientLike,
  table: BackfillTable,
  tenantId?: string,
): Promise<number> {
  const res = await client.query(
    buildCountSql(table, tenantId !== undefined),
    tenantId !== undefined ? [tenantId] : [],
  );
  return Number(res.rows[0]?.n ?? 0);
}

async function countRemaining(
  client: PgClientLike,
  table: BackfillTable,
  tenantId?: string,
): Promise<number | undefined> {
  try {
    return await countCandidates(client, table, tenantId);
  } catch {
    return undefined;
  }
}

/** Counts candidates only: no provider call, no write. */
async function dryRunTable(
  client: PgClientLike,
  table: BackfillTable,
  logger: BackfillLogger,
  tenantId?: string,
): Promise<TableReport> {
  const report = newReport(table);
  report.status = "dry_run";
  try {
    report.candidates = await countCandidates(client, table, tenantId);
  } catch (e) {
    report.status = "failed";
    report.error_class = errorClass(e);
    logger.error("table_error", { table, error_class: report.error_class });
  }
  return report;
}

type Vector = { vector: string; label: string };

async function backfillTable(
  client: PgClientLike,
  table: BackfillTable,
  deps: BackfillDeps,
  options: BackfillOptions,
  state: RunState,
): Promise<TableReport> {
  const sleep = deps.sleep ?? defaultSleep;
  const batchSize = Math.min(Math.max(1, options.batchSize ?? DEFAULT_BATCH_SIZE), MAX_BATCH_SIZE);
  const delayMs = Math.max(0, options.delayMs ?? DEFAULT_DELAY_MS);
  const port = deps.port as EmbeddingPort;
  const report = newReport(table);
  const scoped = options.tenantId !== undefined;
  const selectSql = buildSelectBatchSql(table, scoped);
  let cursor = "";
  // Rows rejected in a row (reset by any embedded row): a systemic 4xx is not row-attributable.
  let consecutiveRejected = 0;

  try {
    for (;;) {
      if (state.workLost) {
        report.status = "failed";
        report.error_class = "work_connection_lost";
        return report;
      }
      if (options.signal?.aborted || !(await state.keepalive())) {
        report.status = "interrupted";
        return report;
      }
      // Never select more rows than --max-rows still allows.
      const capLeft =
        options.maxRows !== undefined ? options.maxRows - state.embedded : Number.POSITIVE_INFINITY;
      if (capLeft <= 0) {
        state.maxRowsReached = true;
        return report;
      }
      const limit = Math.min(batchSize, capLeft);

      // Short transaction 1: lock-and-read; committed before the provider call.
      let rows: Row[];
      await client.query("BEGIN");
      try {
        rows = (
          await client.query(
            selectSql,
            scoped ? [cursor, limit, options.tenantId] : [cursor, limit],
          )
        ).rows;
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      }
      if (rows.length === 0) return report;
      cursor = String(rows[rows.length - 1].id);
      report.scanned += rows.length;

      const prepared: Prepared[] = [];
      for (const r of rows) {
        const p = prepareRow(table, r);
        if (p.text.trim().length === 0) report.skipped_blank++;
        else if (exceedsMaxTextChars(p.text)) report.skipped_oversize++;
        else prepared.push(p);
      }

      if (prepared.length > 0) {
        let vectors: Array<Vector | null>;
        try {
          vectors = await embedBisect(port, prepared.map((p) => p.text), deps, options);
        } catch (e) {
          report.failed += prepared.length;
          report.error_class = errorClass(e);
          if (e instanceof InvalidResultError) {
            // The rows stay NULL and are retried by the next run; the table goes on.
            deps.logger.error("batch_invalid_result", { table, failed: prepared.length });
            vectors = [];
          } else {
            report.status = "failed";
            return report;
          }
        }

        if (vectors.length === prepared.length) {
          // Short transaction 2: guarded writes; counted only once COMMIT succeeded.
          let wrote = 0;
          let stale = 0;
          let rejected = 0;
          await client.query("BEGIN");
          try {
            for (let i = 0; i < prepared.length; i++) {
              const v = vectors[i];
              if (v === null) {
                rejected++;
                consecutiveRejected++;
                continue;
              }
              consecutiveRejected = 0;
              const q = prepared[i].update(v.vector, v.label);
              const res = await client.query(q.text, q.values);
              if ((res.rowCount ?? 0) > 0) wrote++;
              else stale++;
            }
            await client.query("COMMIT");
          } catch (e) {
            await client.query("ROLLBACK").catch(() => undefined);
            throw e;
          }
          report.embedded += wrote;
          state.embedded += wrote;
          report.skipped_stale += stale;
          if (rejected > 0) {
            report.failed += rejected;
            report.error_class = REJECTED_INPUT;
          }
          if (consecutiveRejected >= MAX_CONSECUTIVE_REJECTED) {
            report.status = "failed";
            report.error_class = SYSTEMIC_REJECTION;
            return report;
          }
        }
        if (delayMs > 0) await sleep(delayMs);
      }

      if (rows.length < limit) return report;
    }
  } catch (e) {
    report.status = "failed";
    report.error_class = errorClass(e);
    deps.logger.error("table_error", { table, error_class: report.error_class });
    return report;
  }
}

/** Closed token of a text the provider refused deterministically (HTTP 400/413/422). */
export const REJECTED_INPUT = "rejected_input";
/** Closed token: the provider refuses everything (not a per-row problem); the table stops. */
export const SYSTEMIC_REJECTION = "systemic_rejection";
/** This many rows rejected in a row (across batches) is treated as systemic. */
export const MAX_CONSECUTIVE_REJECTED = 3;
/** Pause between the provider calls of a bisect (through the injected sleep). */
export const BISECT_DELAY_MS = 250;

class SystemicRejectionError extends Error {
  constructor() {
    super(SYSTEMIC_REJECTION);
    this.name = SYSTEMIC_REJECTION;
  }
}

/** A refusal that belongs to the input text, not to credentials/model/config. */
function isRowAttributable(e: unknown): boolean {
  if (!(e instanceof EmbeddingError)) return false;
  const s = e.httpStatus;
  return s === 400 || s === 413 || s === 422;
}

/**
 * embedWithRetry, bisecting a row-attributable refusal: halves are retried until the single
 * offending text, which yields null (counted failed, never retried). Other errors propagate.
 * When two or more texts are ALL rejected the refusal is systemic: it throws
 * SystemicRejectionError instead of bisecting further.
 */
async function embedBisect(
  port: EmbeddingPort,
  texts: string[],
  deps: BackfillDeps,
  options: BackfillOptions,
): Promise<Array<Vector | null>> {
  try {
    return await embedWithRetry(port, texts, deps, options);
  } catch (e) {
    if (!isRowAttributable(e)) throw e;
    if (texts.length === 1) return [null];
    const sleep = deps.sleep ?? defaultSleep;
    const mid = Math.ceil(texts.length / 2);
    await sleep(BISECT_DELAY_MS);
    const left = await embedBisect(port, texts.slice(0, mid), deps, options);
    if (left.length >= 2 && left.every((v) => v === null)) throw new SystemicRejectionError();
    await sleep(BISECT_DELAY_MS);
    const right = await embedBisect(port, texts.slice(mid), deps, options);
    if (right.length >= 2 && right.every((v) => v === null)) throw new SystemicRejectionError();
    const all = [...left, ...right];
    if (all.every((v) => v === null)) throw new SystemicRejectionError();
    return all;
  }
}

/**
 * embedDocuments on the v2 port with bounded, capped exponential backoff (honouring a
 * provider Retry-After up to the cap; a longer value is clamped). Throws the last error after
 * maxRetries, or at once for a deterministic one. Results are validated: label (VarChar 50,
 * non-blank) and a finite 768-d vector, in input order.
 */
async function embedWithRetry(
  port: EmbeddingPort,
  texts: string[],
  deps: BackfillDeps,
  options: BackfillOptions,
): Promise<Vector[]> {
  const sleep = deps.sleep ?? defaultSleep;
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
  const base = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const cap = options.backoffCapMs ?? DEFAULT_BACKOFF_CAP_MS;

  for (let attempt = 0; ; attempt++) {
    try {
      const results = await port.embedDocuments(texts, {
        intent: "document",
        version: "v2",
      });
      if (!Array.isArray(results) || results.length !== texts.length) {
        throw new InvalidResultError();
      }
      return results.map((r) => {
        if (!r || !isUsableEmbeddingLabel(r.model) || !Array.isArray(r.vector)) {
          throw new InvalidResultError();
        }
        try {
          return {
            vector: vectorLiteral(r.vector, EMBEDDING_DIMENSIONS),
            label: r.model,
          };
        } catch {
          throw new InvalidResultError();
        }
      });
    } catch (e) {
      if (e instanceof InvalidResultError || isFatalProviderError(e) || attempt >= maxRetries) {
        throw e;
      }
      const retryAfter = e instanceof EmbeddingError ? e.retryAfterMs : undefined;
      const backoff = Math.min(cap, base * 2 ** attempt);
      const wait = Math.min(
        cap,
        typeof retryAfter === "number" && retryAfter > 0
          ? Math.max(backoff, retryAfter)
          : backoff,
      );
      deps.logger.info("provider_backoff", {
        attempt: attempt + 1,
        wait_ms: wait,
        error_class: errorClass(e),
      });
      await sleep(wait);
    }
  }
}

export interface ParsedBackfillArgs {
  tables?: BackfillTable[];
  batchSize?: number;
  delayMs?: number;
  maxRows?: number;
  tenantId?: string;
  confirmHost?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `--table x[,y]`, `--batch-size n`, `--delay-ms n`, `--max-rows n`, `--tenant <uuid>`,
 * `--confirm-host <hostname>` (also `--flag=value`). Throws on anything else.
 */
export function parseBackfillArgs(argv: readonly string[]): ParsedBackfillArgs {
  const out: ParsedBackfillArgs = {};
  const take = (i: number, flag: string): { value: string; next: number } => {
    const a = argv[i];
    const eq = a.indexOf("=");
    if (eq >= 0) return { value: a.slice(eq + 1), next: i };
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return { value: v, next: i + 1 };
  };
  const int = (v: string, flag: string, min: number, max: number): number => {
    if (!/^\d{1,9}$/.test(v)) throw new Error(`${flag} must be an integer`);
    const n = Number(v);
    if (n < min || n > max) throw new Error(`${flag} must be between ${min} and ${max}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i].split("=")[0];
    if (flag === "--table") {
      const { value, next } = take(i, flag);
      i = next;
      const names = value.split(",").map((s) => s.trim());
      for (const n of names) {
        if (!(BACKFILL_TABLES as readonly string[]).includes(n)) {
          throw new Error(`--table must be one of ${BACKFILL_TABLES.join(", ")}`);
        }
      }
      out.tables = names as BackfillTable[];
    } else if (flag === "--batch-size") {
      const { value, next } = take(i, flag);
      i = next;
      out.batchSize = int(value, flag, 1, MAX_BATCH_SIZE);
    } else if (flag === "--delay-ms") {
      const { value, next } = take(i, flag);
      i = next;
      out.delayMs = int(value, flag, 0, MAX_DELAY_MS);
    } else if (flag === "--max-rows") {
      const { value, next } = take(i, flag);
      i = next;
      out.maxRows = int(value, flag, 1, 100_000_000);
    } else if (flag === "--tenant") {
      const { value, next } = take(i, flag);
      i = next;
      if (!UUID_RE.test(value)) throw new Error("--tenant must be a uuid");
      out.tenantId = value.toLowerCase();
    } else if (flag === "--confirm-host") {
      const { value, next } = take(i, flag);
      i = next;
      out.confirmHost = value;
    } else {
      throw new Error(`unknown argument ${flag}`);
    }
  }
  return out;
}

/** Configuration refusal: a closed token, never a message with values. */
export class BackfillConfigError extends Error {
  constructor(readonly token: string) {
    super(token);
    this.name = "BackfillConfigError";
  }
}

export interface RunEnvironment {
  databaseUrl: string;
  dryRun: boolean;
  rejectUnauthorized: boolean;
  /** host:port/dbname, no credentials (local runs only: see describeRunTarget). */
  target: string;
  hostname: string;
  /** Database name only. */
  database: string;
  loopback: boolean;
  args: ParsedBackfillArgs;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);
const SECURE_SSLMODES = new Set(["require", "verify-ca", "verify-full"]);

/**
 * Everything the run reads from the environment, from a SNAPSHOT taken before any src
 * module (and so dotenv) was loaded: a value that only exists in a .env file never reaches
 * the run. Pure: never touches process.env.
 */
export function resolveRunEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  argv: readonly string[],
): RunEnvironment {
  const args = parseBackfillArgs(argv);
  const raw = env.DATABASE_URL?.trim();
  if (!raw) throw new BackfillConfigError("database_url_missing");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BackfillConfigError("database_url_invalid");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.pathname.slice(1)) {
    throw new BackfillConfigError("database_url_invalid");
  }
  // Without a host pg falls back to PGHOST/PGUSER/PGPASSWORD of process.env (dotenv included).
  if (url.hostname === "") throw new BackfillConfigError("database_url_host_missing");
  const loopback = LOOPBACK.has(url.hostname);
  if (!loopback) {
    // Query parameters of the URL override the explicit ssl option of pg: only an explicit
    // verifying mode (or ssl=true / absent) is accepted for a remote host.
    for (const [key, value] of url.searchParams) {
      const k = key.toLowerCase();
      const v = value.toLowerCase();
      if (k === "sslmode" && !SECURE_SSLMODES.has(v)) {
        throw new BackfillConfigError("database_url_insecure_ssl");
      }
      if (k === "ssl" && !["1", "true", "on", "yes"].includes(v)) {
        throw new BackfillConfigError("database_url_insecure_ssl");
      }
    }
  }
  const dryRun = resolveDryRun(env.DRY_RUN);
  if (!dryRun && !loopback && env.GITHUB_ACTIONS !== "true" && args.confirmHost !== url.hostname) {
    throw new BackfillConfigError("confirm_host_required");
  }
  return {
    databaseUrl: raw,
    dryRun,
    rejectUnauthorized: env.MIGRATION_DATABASE_SSL_REJECT_UNAUTHORIZED !== "false",
    target: `${url.hostname}:${url.port || "5432"}/${decodeURIComponent(url.pathname.slice(1))}`,
    hostname: url.hostname,
    database: decodeURIComponent(url.pathname.slice(1)),
    loopback,
    args,
  };
}

/**
 * What backfill_start may log. In CI (public run logs) only a classification and the database
 * name; host:port only for local runs (the operator needs it for --confirm-host).
 */
export function describeRunTarget(run: RunEnvironment, ci: boolean): LogFields {
  return ci
    ? { target_class: run.loopback ? "loopback" : "remote", database: run.database }
    : { target: run.target };
}
