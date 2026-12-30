'use strict';

// Integration tests for the migration runner against a real, disposable PostgreSQL.
// Runs only when TEST_DATABASE_URL is set (CI service container); it must be a loopback
// database whose name ends in _test, because every test drops and recreates it.
//   TEST_DATABASE_URL=postgresql://postgres:oauth-test@127.0.0.1:5432/allye_migrations_test \
//     node --test --test-concurrency=1 scripts/db/migrate.integration.test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { Pool } = require('pg');
const { assertDisposableUrl } = require('./lib/check.cjs');
const { discover } = require('./lib/discover.cjs');
const rlsGate = require('./lib/rls-gate.cjs');
const runner = require('./lib/runner.cjs');

const TEST_URL = process.env.TEST_DATABASE_URL;
const skip = TEST_URL ? false : 'TEST_DATABASE_URL is not set (runs in CI against the disposable Postgres service)';
const CLI = path.join(__dirname, 'migrate.cjs');
const A = '202610010000_alpha';
const B = '202610010100_bravo';
const tmpDirs = [];

test.after(() => tmpDirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));

function migrations(spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allye-migrations-it-'));
  tmpDirs.push(dir);
  write(dir, spec);
  return dir;
}

function write(dir, spec) {
  for (const [folder, files] of Object.entries(spec)) {
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
    if (!fs.existsSync(path.join(dir, folder, 'README.md'))) fs.writeFileSync(path.join(dir, folder, 'README.md'), `# ${folder}\n`);
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, folder, name), content);
  }
}

async function freshDatabase() {
  const { url, database } = assertDisposableUrl(TEST_URL);
  const admin = new URL(url.href);
  admin.pathname = '/postgres';
  const pool = new Pool({ connectionString: admin.href, max: 1 });
  try {
    await pool.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await pool.query(`CREATE DATABASE "${database}"`);
  } finally {
    await pool.end();
  }
  return new Pool({ connectionString: url.href, max: 3 });
}

async function withDb(fn) {
  const pool = await freshDatabase();
  const client = await pool.connect();
  try {
    await fn(client, pool);
  } finally {
    client.release();
    await pool.end();
  }
}

const ctx = (extra = {}) => ({ appliedBy: 'test:integration', gitSha: null, lockWait: '5s', log: () => undefined, ...extra });
const regclass = async (client, name) => (await client.query('SELECT to_regclass($1) AS r', [name])).rows[0].r;
const ledger = async client => (await client.query('SELECT migration_id, file_name, phase FROM allye_ops.schema_migrations ORDER BY 1, 2')).rows;

function cli(args, env = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH, MIGRATION_DATABASE_URL: TEST_URL, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { out += chunk; });
    child.on('close', code => resolve({ code, out }));
  });
}

test('first run creates the ledger, applies in order and skips applied files', { skip }, () => withDb(async client => {
  const dir = migrations({
    [A]: { '00_t.sql': 'CREATE TABLE it_a (id int PRIMARY KEY);', '10_t.sql': 'ALTER TABLE it_a ADD COLUMN name text;' },
    [B]: { '00_t.sql': 'CREATE TABLE it_b (a_id int REFERENCES it_a(id));' },
  });
  assert.equal(await regclass(client, 'allye_ops.schema_migrations'), null);
  const applied = await runner.apply(client, discover(dir), 'pre', ctx());
  assert.equal(applied.length, 3);
  assert.equal(await regclass(client, 'allye_ops.schema_migrations'), 'allye_ops.schema_migrations');
  assert.deepEqual((await ledger(client)).map(r => `${r.migration_id}/${r.file_name}`), [`${A}/00_t.sql`, `${A}/10_t.sql`, `${B}/00_t.sql`]);
  const publicAccess = await client.query(`SELECT has_schema_privilege('public', 'allye_ops', 'USAGE') AS usage`);
  assert.equal(publicAccess.rows[0].usage, false);
  assert.deepEqual(await runner.apply(client, discover(dir), 'pre', ctx()), []);
}));

test('a modified applied file is rejected before executing anything', { skip }, () => withDb(async client => {
  const dir = migrations({ [A]: { '00_t.sql': 'CREATE TABLE it_a (id int);' } });
  await runner.apply(client, discover(dir), 'pre', ctx());
  write(dir, { [A]: { '00_t.sql': 'CREATE TABLE it_a (id bigint);' }, [B]: { '00_t.sql': 'CREATE TABLE it_b (id int);' } });
  await assert.rejects(runner.apply(client, discover(dir), 'pre', ctx()), /changed after it was applied/);
  assert.equal(await regclass(client, 'it_b'), null);
}));

test('a failing file rolls back its partial DDL, records nothing and stops', { skip }, () => withDb(async client => {
  const dir = migrations({
    [A]: { '00_ok.sql': 'CREATE TABLE it_ok (id int);', '10_bad.sql': 'CREATE TABLE it_partial (id int);\nSELECT 1 / 0;', '20_after.sql': 'CREATE TABLE it_after (id int);' },
  });
  await assert.rejects(runner.apply(client, discover(dir), 'pre', ctx()), /10_bad\.sql failed and was rolled back: division by zero/);
  assert.equal(await regclass(client, 'it_ok'), 'it_ok');
  assert.equal(await regclass(client, 'it_partial'), null);
  assert.equal(await regclass(client, 'it_after'), null);
  assert.deepEqual((await ledger(client)).map(r => r.file_name), ['00_ok.sql']);
}));

test('enum ADD VALUE then use works across files and fails inside one file', { skip }, () => withDb(async client => {
  await client.query(`CREATE TYPE it_module AS ENUM ('a'); CREATE TABLE it_perm (module it_module);`);
  const split = migrations({ [A]: { '00_enum.sql': `ALTER TYPE it_module ADD VALUE IF NOT EXISTS 'b';`, '10_use.sql': `INSERT INTO it_perm VALUES ('b');` } });
  await runner.apply(client, discover(split), 'pre', ctx());
  assert.equal((await client.query(`SELECT count(*)::int AS n FROM it_perm WHERE module = 'b'`)).rows[0].n, 1);

  write(split, { [B]: { '00_both.sql': `ALTER TYPE it_module ADD VALUE IF NOT EXISTS 'c';\nINSERT INTO it_perm VALUES ('c');` } });
  await assert.rejects(runner.apply(client, discover(split), 'pre', ctx()), /unsafe use of new value/);
}));

test('no-transaction files can CREATE INDEX CONCURRENTLY', { skip }, () => withDb(async client => {
  const dir = migrations({
    [A]: { '00_t.sql': 'CREATE TABLE it_idx (id int);', '10_idx.sql': '-- allye:no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS it_idx_id ON it_idx (id);\nANALYZE it_idx;' },
  });
  await runner.apply(client, discover(dir), 'pre', ctx());
  assert.equal(await regclass(client, 'it_idx_id'), 'it_idx_id');
}));

test('phases: pre skips .post.sql, post runs after pre; verify.sql failure fails the run', { skip }, () => withDb(async client => {
  const dir = migrations({
    [A]: {
      '00_t.sql': 'CREATE TABLE it_phase (v text);',
      '10_fill.post.sql': `INSERT INTO it_phase VALUES ('post');`,
      'verify.sql': `DO $$ BEGIN IF to_regclass('it_phase') IS NULL THEN RAISE EXCEPTION 'missing it_phase'; END IF; END $$;`,
    },
  });
  await runner.apply(client, discover(dir), 'pre', ctx());
  assert.equal((await client.query('SELECT count(*)::int AS n FROM it_phase')).rows[0].n, 0);
  await runner.apply(client, discover(dir), 'post', ctx());
  assert.equal((await client.query('SELECT count(*)::int AS n FROM it_phase')).rows[0].n, 1);
  assert.deepEqual((await ledger(client)).map(r => r.phase), ['pre', 'post']);

  write(dir, { [B]: { '00_t.sql': 'SELECT 1;', 'verify.sql': `DO $$ BEGIN RAISE EXCEPTION 'verify says no'; END $$;` } });
  await assert.rejects(runner.apply(client, discover(dir), 'pre', ctx()), /verify\.sql of 202610010100_bravo failed: verify says no/);
}));

test('CLI: status and dry-run are read-only; apply prints what it did', { skip }, () => withDb(async client => {
  const dir = migrations({ [A]: { '00_t.sql': 'CREATE TABLE it_cli (id int);', '10_t.post.sql': 'INSERT INTO it_cli VALUES (1);' } });
  let result = await cli(['status', '--dir', dir]);
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /Ledger allye_ops\.schema_migrations: absent/);
  assert.match(result.out, /pending\s+202610010000_alpha\/00_t\.sql \[pre\]/);
  result = await cli(['apply', '--phase', 'pre', '--dry-run', '--dir', dir]);
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /Dry run: would apply 1 file\(s\) for phase pre/);
  assert.equal(await regclass(client, 'allye_ops.schema_migrations'), null, 'dry-run created nothing');
  result = await cli(['apply', '--phase', 'pre', '--dir', dir]);
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /Applied 1 file\(s\) for phase pre/);
  result = await cli(['status', '--dir', dir]);
  assert.match(result.out, /applied\s+202610010000_alpha\/00_t\.sql/);
  assert.match(result.out, /Summary: applied 1, pending pre 0, pending post 1/);
}));

test('CLI: concurrent applies serialize on the advisory lock; a held lock times out cleanly', { skip }, () => withDb(async client => {
  const dir = migrations({ [A]: { '00_slow.sql': 'SELECT pg_sleep(1);\nCREATE TABLE it_once (id int);' } });
  const [one, two] = await Promise.all([cli(['apply', '--phase', 'pre', '--dir', dir]), cli(['apply', '--phase', 'pre', '--dir', dir])]);
  assert.equal(one.code, 0, one.out);
  assert.equal(two.code, 0, two.out);
  assert.deepEqual([one.out, two.out].map(o => /Applied (\d+) file/.exec(o)[1]).sort(), ['0', '1']);
  assert.equal((await ledger(client)).length, 1);

  await client.query(`SELECT pg_advisory_lock(hashtext('allye:db-migrations'))`);
  try {
    write(dir, { [B]: { '00_t.sql': 'CREATE TABLE it_blocked (id int);' } });
    const blocked = await cli(['apply', '--phase', 'pre', '--dir', dir], { MIGRATION_LOCK_WAIT: '500ms' });
    assert.equal(blocked.code, 1);
    assert.match(blocked.out, /Could not acquire the migration lock/);
    assert.equal(await regclass(client, 'it_blocked'), null);
  } finally {
    await client.query(`SELECT pg_advisory_unlock(hashtext('allye:db-migrations'))`);
  }
}));

test('rollback runs down.sql and clears ledger rows', { skip }, () => withDb(async client => {
  const dir = migrations({ [A]: { '00_t.sql': 'CREATE TABLE it_rb (id int);', 'down.sql': 'DROP TABLE it_rb;' } });
  await runner.apply(client, discover(dir), 'pre', ctx());
  await runner.rollback(client, discover(dir), A, ctx());
  assert.equal(await regclass(client, 'it_rb'), null);
  assert.deepEqual(await ledger(client), []);
}));

test('RLS gate: a table created by pending migrations without RLS fails, enabling it in the post phase passes', { skip }, () => withDb(async client => {
  const snapshot = async () => rlsGate.snapshotTables(async (sql, params) => (await client.query(sql, params)).rows);
  await client.query('CREATE TABLE it_legacy (id int)');
  const before = await snapshot();
  const dir = migrations({
    [A]: { '00_t.sql': 'CREATE TABLE it_rls_new (id int); CREATE TABLE IF NOT EXISTS it_legacy (id int);', '10_rls.post.sql': 'ALTER TABLE it_rls_new ENABLE ROW LEVEL SECURITY;' },
  });
  await runner.apply(client, discover(dir), 'pre', ctx());
  const afterPre = await snapshot();
  assert.throws(() => rlsGate.assertRlsEnabled(before, afterPre), /public\.it_rls_new: ALTER TABLE public\.it_rls_new ENABLE ROW LEVEL SECURITY/);
  await runner.apply(client, discover(dir), 'post', ctx());
  rlsGate.assertRlsEnabled(before, await snapshot());

  // A guarded table whose RLS is turned off through a function body is caught by the catalog, not the static layer.
  await client.query('ALTER TABLE it_legacy ENABLE ROW LEVEL SECURITY');
  const guarded = await snapshot();
  await client.query('ALTER TABLE it_legacy DISABLE ROW LEVEL SECURITY');
  const unguarded = await snapshot();
  assert.throws(() => rlsGate.assertRlsEnabled(guarded, unguarded), /public\.it_legacy: ALTER TABLE public\.it_legacy ENABLE ROW LEVEL SECURITY/);
}));
