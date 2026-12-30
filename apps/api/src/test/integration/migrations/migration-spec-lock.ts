import type { Pool, PoolClient } from 'pg';

/**
 * ALY-54.7 / AC-16: the one way a migration integration spec opens a transaction.
 *
 * The specs under this folder share one CI database and, inside their transactions, take role,
 * schema (allye_ops) and table locks in different orders (CREATE SCHEMA then CREATE ROLE in one,
 * CREATE ROLE then CREATE SCHEMA in another). Run by parallel jest workers, that can deadlock
 * (40P01). Every transaction here takes the same pg advisory transaction lock as its first
 * statement (pattern of kb-core-apply.cjs), so the specs serialize on the database whatever their
 * internal order; the lock is released when the transaction ends. Enforced by
 * src/test/unit/architecture/migration-specs-lock.spec.ts.
 */
export const MIGRATION_SPEC_LOCK_KEY = 'allye:migration-integration-specs';
export const MIGRATION_SPEC_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';
/** The top-level transaction id (savepoints share it); a COMMIT / ROLLBACK / END in the body changes it. */
export const MIGRATION_SPEC_TXID_SQL = 'SELECT txid_current()::text AS txid';

/** The body ran COMMIT, ROLLBACK, END, ABORT or PREPARE TRANSACTION: the lock went with that transaction. */
export class MigrationSpecTransactionEndedError extends Error {
  constructor() {
    super('the body ended the locked transaction');
    this.name = 'MigrationSpecTransactionEndedError';
  }
}

const currentTxid = async (client: PoolClient): Promise<string | undefined> =>
  (await client.query<{ txid: string }>(MIGRATION_SPEC_TXID_SQL)).rows[0]?.txid;

export interface MigrationSpecTransactionOptions {
  /**
   * Default false: the transaction is always rolled back, so nothing leaks to the other suites.
   * true: committed when the body succeeds (a file applied the way the runner does).
   */
  commit?: boolean;
}

/**
 * Runs `body` on one pooled client inside BEGIN … ROLLBACK (or COMMIT with `commit: true` when the
 * body succeeds), holding the shared migration-spec lock for the whole transaction. Before closing it
 * checks that the body is still in the locked transaction (same txid), else it throws
 * MigrationSpecTransactionEndedError. A failure (BEGIN, lock, body, check or the closing statement) is
 * rolled back and its ORIGINAL error rethrown; when that ROLLBACK fails too, the client is destroyed
 * (`release(error)`) instead of going back to the pool. A body must leave the transaction usable (an
 * expected SQL error goes in a savepoint), or the check fails on the aborted transaction.
 */
export async function withMigrationSpecTransaction<T>(
  pool: Pool,
  body: (client: PoolClient) => Promise<T>,
  options: MigrationSpecTransactionOptions = {},
): Promise<T> {
  const client = await pool.connect();
  let result: T;
  try {
    await client.query('BEGIN');
    await client.query(MIGRATION_SPEC_LOCK_SQL, [MIGRATION_SPEC_LOCK_KEY]);
    const lockedTxid = await currentTxid(client);
    result = await body(client);
    if (lockedTxid === undefined || (await currentTxid(client)) !== lockedTxid) {
      throw new MigrationSpecTransactionEndedError();
    }
    await client.query(options.commit ? 'COMMIT' : 'ROLLBACK');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      client.release(rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError)));
      throw error;
    }
    client.release();
    throw error;
  }
  client.release();
  return result;
}
