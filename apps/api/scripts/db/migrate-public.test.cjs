'use strict';

// Tests of the migration output for a public log (ALY-368 BR-09). No database.
// Run: node --test scripts/db/migrate-public.test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { publicError, publicLine } = require('./migrate-public.cjs');

const ID = '202610011200_projects_module';

test('states, ids and counts stay, who applied a file does not', () => {
  for (const line of [
    'Ledger allye_ops.schema_migrations: present',
    'Summary: applied 3, pending pre 1, pending post 0, changed 0, missing 0',
    `Applying ${ID}/00_tables.sql [pre]`,
    `Applying ${ID}/01_index.sql [pre, no-transaction]`,
    '  done in 12 ms',
    `Verifying ${ID} (verify.sql)`,
    'No pending pre migrations.',
    'Applied 1 file(s) for phase pre.',
    'Created ledger allye_ops.schema_migrations',
  ]) assert.equal(publicLine(line), line);
  assert.equal(publicLine(`  applied  ${ID}/00_tables.sql [pre]  2026-10-01T12:00:00.000Z by local:someone`), `  applied  ${ID}/00_tables.sql [pre]`);
});

test('an address, a user and any line it does not know are not shown', () => {
  for (const line of [
    'Target: db.example.internal:5432/postgres as app_user',
    'Using the session pooler of pool.example.internal',
    'inventory before: {"rows":3}',
    `Applying ${ID}/00_tables.sql [pre] for customer@example.com`,
    'Summary: applied 3 for customer@example.com',
  ]) assert.equal(publicLine(line), null);
  assert.equal(publicLine(`warning: ${ID}/00_tables.sql is older than x@example.com`), `warning about ${ID}/00_tables.sql`);
});

test('an error gives the file and the SQLSTATE, never the text of the database', () => {
  const wrapped = new Error(`Migration ${ID}/00_tables.sql failed and was rolled back: duplicate key (SQLSTATE 23505) detail: Key (email)=(customer@example.com) exists.`);
  assert.match(publicError(wrapped), new RegExp(`^${ID}/00_tables\\.sql, SQLSTATE 23505\\. `));
  assert.doesNotMatch(publicError(wrapped), /customer|duplicate|email/);
  const connection = Object.assign(new Error('getaddrinfo ENOTFOUND db.example.internal'), { code: 'ENOTFOUND' });
  assert.match(publicError(connection), /^ENOTFOUND\. /);
  assert.doesNotMatch(publicError(connection), /internal/);
  assert.match(publicError('customer@example.com'), /^unknown error\. /);
});

test('the command ends with 1 and hides the address of a database that does not answer', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'migrate-public.cjs'), 'status', '--phase', 'all'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, GITHUB_ACTIONS: 'true', MIGRATION_DATABASE_URL: 'postgresql://hidden_user:hidden_password@127.0.0.1:1/hidden_name' },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^::error title=DB migrations::ECONNREFUSED\. /);
  assert.match(result.stdout, /^1 line\(s\) not shown/m);
  assert.doesNotMatch(result.stdout + result.stderr, /hidden|127\.0\.0\.1/);
});
