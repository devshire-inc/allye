import type { Pool } from 'pg';
import { MIGRATION_SPEC_LOCK_KEY } from '../migration-spec-lock.js';

const { splitStatements } = require('../../../../../scripts/db/lib/directives.cjs');

const LOCK_SQL = 'SELECT pg_advisory_lock(hashtextextended($1, 0))';
const UNLOCK_SQL = 'SELECT pg_advisory_unlock(hashtextextended($1, 0))';

/**
 * Runs a `-- allye:no-transaction` migration file the way the runner does: one dedicated connection, each
 * top-level statement on its own in autocommit (a DO block may COMMIT between batches). The shared
 * migration-spec advisory lock is held for the whole run (session level) so it still serializes with the
 * transactional migration specs. Resolves with the NOTICE messages that start with `noticePrefix`.
 */
export async function runNoTransactionFile(pool: Pool, sql: string, noticePrefix: string): Promise<string[]> {
  const client = await pool.connect();
  const seen: string[] = [];
  const listener = (msg: { message?: string }) => {
    if (msg.message?.startsWith(noticePrefix)) seen.push(msg.message);
  };
  client.on('notice', listener);
  try {
    await client.query(LOCK_SQL, [MIGRATION_SPEC_LOCK_KEY]);
    for (const statement of splitStatements(sql) as string[]) await client.query(statement);
  } finally {
    client.removeListener('notice', listener);
    await client.query(UNLOCK_SQL, [MIGRATION_SPEC_LOCK_KEY]).catch(() => undefined);
    client.release();
  }
  return seen;
}
