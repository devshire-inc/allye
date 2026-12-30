'use strict';

const LEDGER_TABLE = 'allye_ops.schema_migrations';
const LOCK_NAME = 'allye:db-migrations';

// The leading marker comment is only informational (it identifies the statement in pg_stat_activity
// and lets the unit-test fake recognize it).
const BOOTSTRAP_SQL = `/* allye:ledger-bootstrap */
CREATE SCHEMA IF NOT EXISTS allye_ops;
REVOKE ALL ON SCHEMA allye_ops FROM PUBLIC;
CREATE TABLE IF NOT EXISTS allye_ops.schema_migrations (
  migration_id text        NOT NULL,
  file_name    text        NOT NULL,
  phase        text        NOT NULL CHECK (phase IN ('pre', 'post')),
  checksum     char(64)    NOT NULL,
  applied_at   timestamptz NOT NULL DEFAULT now(),
  applied_by   text        NOT NULL,
  git_sha      text,
  duration_ms  integer     NOT NULL,
  PRIMARY KEY (migration_id, file_name)
);
REVOKE ALL ON TABLE allye_ops.schema_migrations FROM PUBLIC;
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('REVOKE ALL ON SCHEMA allye_ops FROM %I', role_name);
      EXECUTE format('REVOKE ALL ON TABLE allye_ops.schema_migrations FROM %I', role_name);
    END IF;
  END LOOP;
END
$$;`;

async function ledgerExists(client) {
  const { rows } = await client.query(`SELECT to_regclass('${LEDGER_TABLE}') IS NOT NULL AS present`);
  return Boolean(rows[0] && rows[0].present);
}

async function bootstrapLedger(client) {
  if (await ledgerExists(client)) return false;
  await client.query('BEGIN');
  try {
    await client.query(BOOTSTRAP_SQL);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
  return true;
}

async function readLedger(client) {
  const { rows } = await client.query(
    `SELECT migration_id, file_name, phase, checksum, applied_at, applied_by, git_sha, duration_ms
       FROM ${LEDGER_TABLE} ORDER BY migration_id, file_name`,
  );
  return rows.map(row => ({ ...row, checksum: String(row.checksum).trim() }));
}

async function insertLedgerRow(client, row) {
  await client.query(
    `INSERT INTO ${LEDGER_TABLE} (migration_id, file_name, phase, checksum, applied_by, git_sha, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [row.migrationId, row.fileName, row.phase, row.checksum, row.appliedBy, row.gitSha || null, row.durationMs],
  );
}

async function deleteLedgerRows(client, migrationId) {
  const { rowCount } = await client.query(`DELETE FROM ${LEDGER_TABLE} WHERE migration_id = $1`, [migrationId]);
  return rowCount;
}

module.exports = {
  BOOTSTRAP_SQL,
  LEDGER_TABLE,
  LOCK_NAME,
  bootstrapLedger,
  deleteLedgerRows,
  insertLedgerRow,
  ledgerExists,
  readLedger,
};
