import { ConfigService } from '@nestjs/config';
import { EncryptionKeyLogger, EncryptionService } from './encryption.service.js';

/**
 * `encryption-reencrypt` maintenance task (ALY-199 D-05, AC-04, AC-05, AC-06, AC-20, NFR-03).
 *
 * Pure functions with injected dependencies (a `pg` connection factory, the connection helpers of
 * scripts/db/lib/connection.cjs, a line logger): no Nest DI, so scripts/reencrypt-secrets.ts is a thin
 * wrapper and every rule here is compiled and unit-tested.
 *
 * - Fixed column list (REENCRYPT_COLUMNS), every row (expired artifacts included), keyset batches of
 *   at most 100 rows by primary key, plain SELECTs (no row or table lock).
 * - Per row: classify; only previous-key rows are re-encrypted with ENCRYPTION_KEY; before writing,
 *   the new value must decrypt with ENCRYPTION_KEY alone to the same plaintext; one compare-and-swap
 *   UPDATE per row (`... WHERE <pk> AND <column> = <old value>`); zero rows updated → re-read →
 *   skipped_changed or skipped_deleted. Current-key and unreadable rows are never written.
 * - Dry run unless DRY_RUN is exactly "false". A write run needs CONFIRM == TARGET_ENV (hml|prod),
 *   GITHUB_REF develop|main, ENCRYPTION_KEY_PREVIOUS and BASELINE_UNREADABLE; it first counts every
 *   row (preflight) and refuses when any column has unreadable above its baseline (whatever previous
 *   is: a runner key that differs from the app's key turns the app's rows unreadable).
 * - Session advisory lock (a second run prints already_running, exit 0); a Supabase transaction-pooler
 *   URL is switched to the session pooler on the same host, any other transaction pooler is refused;
 *   statement_timeout 15s for every statement; MAX_ROWS bounds the previous-key rows handled.
 * - Exactly one EncryptionService per run; keys are validated (AC-02) before any read.
 * - Output: counts, fingerprints and closed tokens only; never an id, value, ciphertext or host.
 */

export interface ReencryptColumn {
  /** Closed name printed in the report: `<table>.<column>`. */
  name: string;
  /** Short name used in BASELINE_UNREADABLE ("<llm>,<oauth>"). */
  key: 'llm' | 'oauth';
  /** Primary key column names, in keyset order. */
  pk: readonly string[];
  sql: {
    selectFirst: string;
    selectNext: string;
    update: string;
    exists: string;
  };
}

/** Rows read per batch (NFR-03: at most 100). */
export const REENCRYPT_BATCH_SIZE = 100;
export const REENCRYPT_LOCK_NAME = 'allye:encryption-reencrypt';
export const REENCRYPT_STATEMENT_TIMEOUT = '15s';

// timestamp(3) columns hold UTC wall-clock values; $N is an ISO instant or NULL (then the flag is false).
const after = (column: string, param: string) =>
  `COALESCE(${column} > (${param}::timestamptz AT TIME ZONE 'UTC'), false) AS after_rotation`;

export const REENCRYPT_COLUMNS: readonly ReencryptColumn[] = Object.freeze([
  {
    name: 'user_llm_providers.api_key_encrypted',
    key: 'llm',
    pk: ['id'],
    sql: {
      selectFirst: `SELECT id, api_key_encrypted AS ciphertext, ${after('updated_at', '$2')} FROM user_llm_providers ORDER BY id LIMIT $1`,
      selectNext: `SELECT id, api_key_encrypted AS ciphertext, ${after('updated_at', '$3')} FROM user_llm_providers WHERE id > $1 ORDER BY id LIMIT $2`,
      update: 'UPDATE user_llm_providers SET api_key_encrypted = $1 WHERE id = $2 AND api_key_encrypted = $3',
      exists: 'SELECT 1 AS present FROM user_llm_providers WHERE id = $1',
    },
  },
  {
    name: 'oauth_provider_artifacts.payload_ciphertext',
    key: 'oauth',
    pk: ['model', 'id_hash'],
    sql: {
      selectFirst: `SELECT model, id_hash, payload_ciphertext AS ciphertext, ${after('created_at', '$2')} FROM oauth_provider_artifacts ORDER BY model, id_hash LIMIT $1`,
      selectNext: `SELECT model, id_hash, payload_ciphertext AS ciphertext, ${after('created_at', '$4')} FROM oauth_provider_artifacts WHERE (model, id_hash) > ($1, $2) ORDER BY model, id_hash LIMIT $3`,
      update:
        'UPDATE oauth_provider_artifacts SET payload_ciphertext = $1 WHERE model = $2 AND id_hash = $3 AND payload_ciphertext = $4',
      exists: 'SELECT 1 AS present FROM oauth_provider_artifacts WHERE model = $1 AND id_hash = $2',
    },
  },
]);

export const REENCRYPT_SESSION_SQL = {
  lock: 'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
  unlock: 'SELECT pg_advisory_unlock(hashtext($1)) AS unlocked',
  statementTimeout: `SET statement_timeout = '${REENCRYPT_STATEMENT_TIMEOUT}'`,
} as const;

/** Minimal `pg` client surface (Client or PoolClient). */
export interface ReencryptPgClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
  end(): Promise<void>;
}

/** The helpers of scripts/db/lib/connection.cjs this task uses (injected; src cannot import scripts/). */
export interface ReencryptConnectionHelpers {
  parseDatabaseUrl(value: string | undefined, name?: string): URL;
  useSupabaseSessionPooler(url: URL, name?: string): { url: URL; notice: string | null };
  assertNotTransactionPooler(url: URL, name?: string): void;
}

export interface ReencryptDeps {
  /** Opens the one dedicated connection of the run (lock and work share it). */
  connect(url: URL): Promise<ReencryptPgClient>;
  connection: ReencryptConnectionHelpers;
  log(line: string): void;
  /** Test seam between classify and UPDATE (a row may be changed or deleted here). */
  beforeUpdate?(column: string): Promise<void> | void;
  /** Set by the wrapper on SIGINT/SIGTERM: the run stops after the current row. */
  signal?: { aborted: boolean };
}

export interface ReencryptPlan {
  write: boolean;
  url: URL;
  maxRows: number | null;
  baseline: Record<ReencryptColumn['key'], number> | null;
  rotationStartedAt: string | null;
  /** The Supabase transaction-pooler URL was switched to the session pooler (the notice never names the host). */
  switchedPooler: boolean;
}

export interface ColumnReport {
  column: string;
  total: number;
  current: number;
  previous: number;
  unreadable: number;
  unreadableSince: number | null;
  reencrypted: number;
  skippedChanged: number;
  skippedDeleted: number;
  failed: number;
  failedByClass: Record<string, number>;
  /** A SELECT failed: the counts are partial (closed token). */
  error: string | null;
}

export type ReencryptOutcome =
  | 'refused'
  | 'already_running'
  | 'dry_run'
  | 'incomplete'
  | 'complete'
  | 'partial'
  | 'failed';

export interface ReencryptResult {
  outcome: ReencryptOutcome;
  exitCode: number;
  reason?: string;
  columns: ColumnReport[];
}

/** A refusal before anything is read or written; `token` is a closed reason. */
export class ReencryptRefusal extends Error {
  constructor(readonly token: string) {
    super(token);
    this.name = 'ReencryptRefusal';
  }
}

const TARGETS = new Set(['hml', 'prod']);
const ALLOWED_REFS = new Set(['refs/heads/develop', 'refs/heads/main']);
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const BASELINE = /^\s*(\d{1,9})\s*,\s*(\d{1,9})\s*$/;

/** Validates the environment of a run (no I/O). Throws ReencryptRefusal with a closed token. */
export function resolveReencryptPlan(
  env: Readonly<Record<string, string | undefined>>,
  connection: ReencryptConnectionHelpers,
): ReencryptPlan {
  const write = env.DRY_RUN === 'false';
  if (write) {
    const target = String(env.TARGET_ENV ?? '');
    if (!TARGETS.has(target) || env.CONFIRM !== target) throw new ReencryptRefusal('confirm_mismatch');
    if (!ALLOWED_REFS.has(String(env.GITHUB_REF ?? ''))) throw new ReencryptRefusal('ref_not_allowed');
    if (!env.ENCRYPTION_KEY_PREVIOUS?.trim()) throw new ReencryptRefusal('previous_key_missing');
  }

  let baseline: ReencryptPlan['baseline'] = null;
  const baselineRaw = env.BASELINE_UNREADABLE?.trim() ?? '';
  if (baselineRaw) {
    const m = BASELINE.exec(baselineRaw);
    if (!m) throw new ReencryptRefusal('baseline_unreadable_invalid');
    baseline = { llm: Number(m[1]), oauth: Number(m[2]) };
  } else if (write) {
    throw new ReencryptRefusal('baseline_unreadable_missing');
  }

  let rotationStartedAt: string | null = null;
  const rotationRaw = env.ROTATION_STARTED_AT?.trim() ?? '';
  if (rotationRaw) {
    const t = Date.parse(rotationRaw);
    if (!ISO_INSTANT.test(rotationRaw) || Number.isNaN(t)) throw new ReencryptRefusal('rotation_started_at_invalid');
    rotationStartedAt = new Date(t).toISOString();
  }

  let maxRows: number | null = null;
  const maxRaw = env.MAX_ROWS?.trim() ?? '';
  if (maxRaw) {
    if (!/^\d{1,9}$/.test(maxRaw) || Number(maxRaw) < 1) throw new ReencryptRefusal('max_rows_invalid');
    maxRows = Number(maxRaw);
  }

  let parsed: URL;
  try {
    parsed = connection.parseDatabaseUrl(env.DATABASE_URL?.trim() || undefined, 'DATABASE_URL');
  } catch {
    throw new ReencryptRefusal('database_url_invalid');
  }
  // Supabase serves the session pooler on the same host.
  const { url, notice } = connection.useSupabaseSessionPooler(parsed, 'DATABASE_URL');
  try {
    connection.assertNotTransactionPooler(url, 'DATABASE_URL');
  } catch {
    throw new ReencryptRefusal('transaction_pooler');
  }
  return { write, url, maxRows, baseline, rotationStartedAt, switchedPooler: notice !== null };
}

/**
 * Builds the run's single EncryptionService from the frozen environment (never process.env) and
 * validates both keys (AC-02). The refusal names the variable, never its value.
 */
export function buildReencryptEncryption(
  env: Readonly<Record<string, string | undefined>>,
  logger: EncryptionKeyLogger,
): EncryptionService {
  const config = {
    get: (name: string) => (name === 'ENCRYPTION_KEY' || name === 'ENCRYPTION_KEY_PREVIOUS' ? env[name] : undefined),
  } as unknown as ConfigService;
  const service = new EncryptionService(config, logger);
  try {
    service.onModuleInit();
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    throw new ReencryptRefusal(
      message.includes('ENCRYPTION_KEY_PREVIOUS') ? 'encryption_key_previous_invalid' : 'encryption_key_invalid',
    );
  }
  return service;
}

/** Closed error class: `<Name>[:<SQLSTATE>]`, never a message. */
export function reencryptErrorClass(e: unknown): string {
  if (typeof e === 'object' && e !== null) {
    const name = (e as { name?: unknown }).name;
    const code = (e as { code?: unknown }).code;
    const base = typeof name === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(name) ? name : 'Error';
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return `${base}:${code}`;
    if (typeof code === 'string' && /^E[A-Z]{2,20}$/.test(code)) return `${base}:${code}`;
    return base;
  }
  return 'Error';
}

function emptyReport(column: string, since: boolean): ColumnReport {
  return {
    column,
    total: 0,
    current: 0,
    previous: 0,
    unreadable: 0,
    unreadableSince: since ? 0 : null,
    reencrypted: 0,
    skippedChanged: 0,
    skippedDeleted: 0,
    failed: 0,
    failedByClass: {},
    error: null,
  };
}

export function formatColumnReport(r: ColumnReport, mode: 'dry_run' | 'preflight' | 'write'): string {
  return (
    `reencrypt_column column=${r.column} total=${r.total} current=${r.current} previous=${r.previous}` +
    ` unreadable=${r.unreadable} unreadable_since=${r.unreadableSince ?? 'n/a'} reencrypted=${r.reencrypted}` +
    ` skipped_changed=${r.skippedChanged} skipped_deleted=${r.skippedDeleted} failed=${r.failed} mode=${mode}`
  );
}

interface ScanState {
  /** Previous-key rows handled by write passes so far (MAX_ROWS bound). */
  handled: number;
  maxRowsReached: boolean;
  aborted: boolean;
}

const pkValues = (column: ReencryptColumn, row: Record<string, unknown>) => column.pk.map((k) => row[k]);

async function handlePreviousRow(
  client: ReencryptPgClient,
  enc: EncryptionService,
  column: ReencryptColumn,
  row: Record<string, unknown>,
  oldValue: string,
  report: ColumnReport,
  deps: ReencryptDeps,
): Promise<void> {
  const fail = (cls: string) => {
    report.failed++;
    report.failedByClass[cls] = (report.failedByClass[cls] ?? 0) + 1;
  };
  try {
    const decrypted = enc.decryptWithKeyInfo(oldValue);
    if (decrypted.key !== 'previous') return fail('key_mismatch');
    const next = enc.encrypt(decrypted.plaintext);
    // A service holding only ENCRYPTION_KEY must read the new value back to the same plaintext.
    if (enc.decryptWithCurrentKey(next) !== decrypted.plaintext) return fail('roundtrip_mismatch');
    await deps.beforeUpdate?.(column.name);
    const pk = pkValues(column, row);
    const updated = await client.query(column.sql.update, [next, ...pk, oldValue]);
    if ((updated.rowCount ?? 0) === 1) {
      report.reencrypted++;
      return;
    }
    const present = await client.query(column.sql.exists, pk);
    if (present.rows.length > 0) report.skippedChanged++;
    else report.skippedDeleted++;
  } catch (error) {
    fail(reencryptErrorClass(error));
  }
}

async function scanColumn(
  client: ReencryptPgClient,
  enc: EncryptionService,
  column: ReencryptColumn,
  plan: ReencryptPlan,
  write: boolean,
  state: ScanState,
  deps: ReencryptDeps,
): Promise<ColumnReport> {
  const report = emptyReport(column.name, plan.rotationStartedAt !== null);
  let cursor: unknown[] | null = null;
  for (;;) {
    let rows: Record<string, unknown>[];
    try {
      const result: { rows: Record<string, unknown>[] } =
        cursor === null
          ? await client.query(column.sql.selectFirst, [REENCRYPT_BATCH_SIZE, plan.rotationStartedAt])
          : await client.query(column.sql.selectNext, [...cursor, REENCRYPT_BATCH_SIZE, plan.rotationStartedAt]);
      rows = result.rows ?? [];
    } catch (error) {
      report.error = reencryptErrorClass(error);
      return report;
    }
    for (const row of rows) {
      if (write && (deps.signal?.aborted ?? false)) {
        state.aborted = true;
        return report;
      }
      if (write && plan.maxRows !== null && state.handled >= plan.maxRows) {
        state.maxRowsReached = true;
        return report;
      }
      const value = typeof row.ciphertext === 'string' ? row.ciphertext : '';
      const kind = enc.classify(value);
      report.total++;
      if (kind === 'current') {
        report.current++;
      } else if (kind === 'unreadable') {
        report.unreadable++;
        if (report.unreadableSince !== null && row.after_rotation === true) report.unreadableSince++;
      } else {
        report.previous++;
        if (write) {
          state.handled++;
          await handlePreviousRow(client, enc, column, row, value, report, deps);
        }
      }
    }
    if (rows.length < REENCRYPT_BATCH_SIZE) return report;
    cursor = pkValues(column, rows[rows.length - 1]);
  }
}

/** Runs the task end to end. Never throws on a refusal; returns the exit code to use. */
export async function runReencryptTask(
  env: Readonly<Record<string, string | undefined>>,
  deps: ReencryptDeps,
): Promise<ReencryptResult> {
  const { log } = deps;
  let plan: ReencryptPlan;
  let enc: EncryptionService;
  try {
    plan = resolveReencryptPlan(env, deps.connection);
    enc = buildReencryptEncryption(env, { log, warn: log });
  } catch (error) {
    if (error instanceof ReencryptRefusal) {
      log(`refused: ${error.token}`);
      return { outcome: 'refused', exitCode: 1, reason: error.token, columns: [] };
    }
    throw error;
  }

  const fp = enc.fingerprints();
  log('encryption-reencrypt: counts only');
  log(`mode: ${plan.write ? 'write' : 'dry_run'}`);
  if (plan.switchedPooler) log('notice: using the Supabase session pooler instead of the transaction pooler');
  log(`reencrypt_fingerprints current=${fp.current} previous=${fp.previous ?? 'none'}`);

  const client = await deps.connect(plan.url);
  let locked = false;
  try {
    const lock = await client.query(REENCRYPT_SESSION_SQL.lock, [REENCRYPT_LOCK_NAME]);
    if (lock.rows?.[0]?.locked !== true) {
      log('already_running');
      return { outcome: 'already_running', exitCode: 0, columns: [] };
    }
    locked = true;
    await client.query(REENCRYPT_SESSION_SQL.statementTimeout);

    const state: ScanState = { handled: 0, maxRowsReached: false, aborted: false };
    const census: ColumnReport[] = [];
    for (const column of REENCRYPT_COLUMNS) {
      census.push(await scanColumn(client, enc, column, plan, false, state, deps));
    }
    const printErrors = (reports: ColumnReport[]) => {
      for (const r of reports) if (r.error) log(`reencrypt_column_error column=${r.column} error=${r.error}`);
    };

    if (!plan.write) {
      for (const r of census) log(formatColumnReport(r, 'dry_run'));
      printErrors(census);
      if (census.some((r) => r.error)) {
        log('RESULT: INCOMPLETE (a read failed; see the closed tokens above)');
        return { outcome: 'incomplete', exitCode: 1, columns: census };
      }
      log('RESULT: dry run, nothing written');
      return { outcome: 'dry_run', exitCode: 0, columns: census };
    }

    for (const r of census) log(formatColumnReport(r, 'preflight'));
    printErrors(census);
    if (census.some((r) => r.error)) {
      log('refused: preflight_incomplete');
      return { outcome: 'refused', exitCode: 1, reason: 'preflight_incomplete', columns: census };
    }
    for (const [i, column] of REENCRYPT_COLUMNS.entries()) {
      const r = census[i];
      const baseline = plan.baseline?.[column.key] ?? 0;
      // Any column above its baseline refuses, previous = 0 or not: a wrong previous key, or a runner
      // ENCRYPTION_KEY that differs from the app's key (its rows would be re-encrypted out of reach).
      if (r.unreadable > baseline) {
        log(`refused: unreadable_above_baseline column=${column.name}`);
        return { outcome: 'refused', exitCode: 1, reason: 'unreadable_above_baseline', columns: census };
      }
    }

    const reports: ColumnReport[] = [];
    for (const column of REENCRYPT_COLUMNS) {
      if (state.maxRowsReached || state.aborted) break;
      reports.push(await scanColumn(client, enc, column, plan, true, state, deps));
    }
    let invariantBroken = false;
    for (const r of reports) {
      log(formatColumnReport(r, 'write'));
      for (const [cls, count] of Object.entries(r.failedByClass).sort()) {
        log(`reencrypt_failed column=${r.column} class=${cls} count=${count}`);
      }
      if (r.reencrypted + r.skippedChanged + r.skippedDeleted + r.failed !== r.previous) {
        invariantBroken = true;
        log(`reencrypt_invariant_broken column=${r.column}`);
      }
    }
    printErrors(reports);
    if (state.maxRowsReached) log('max_rows_reached: true');
    if (state.aborted) log('aborted: true');

    const failed = reports.some((r) => r.failed > 0);
    if (failed || invariantBroken || reports.some((r) => r.error)) {
      log('RESULT: FAILED (see the counts and closed tokens above; rerun after fixing the cause)');
      return { outcome: 'failed', exitCode: 1, columns: reports };
    }
    if (state.maxRowsReached || state.aborted) {
      log('RESULT: partial (rerun to continue)');
      return { outcome: 'partial', exitCode: state.aborted ? 1 : 0, columns: reports };
    }
    log('RESULT: write run complete');
    return { outcome: 'complete', exitCode: 0, columns: reports };
  } finally {
    if (locked) await client.query(REENCRYPT_SESSION_SQL.unlock, [REENCRYPT_LOCK_NAME]).catch(() => undefined);
    await client.end().catch(() => undefined);
  }
}
