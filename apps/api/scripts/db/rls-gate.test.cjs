'use strict';

// Unit tests for the RLS gate (scripts/db/lib/rls-gate.cjs); no database: `query` is injected.
//   node --test --test-concurrency=4 scripts/db/rls-gate.test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const { addedSqlFiles, assertRlsEnabled, assertStaticClean, rlsRegressions, rlsViolations, snapshotTables, staticViolations } = require('./lib/rls-gate.cjs');

const table = (schema, name, oid, rls) => ({ schema, name, oid, rls });
const fakeQuery = rows => async () => rows;
const snap = rows => snapshotTables(fakeQuery(rows));
const sql = (file, text) => [{ file, sql: text }];

test('dynamic: a table created by the PR without RLS fails and the message names it and the fix', async () => {
  const before = await snap([table('public', 'legacy', 1, false)]);
  const after = await snap([table('public', 'legacy', 1, false), table('public', 'fresh', 2, false)]);
  assert.deepEqual(rlsViolations(before, after), ['public.fresh']);
  assert.throws(() => assertRlsEnabled(before, after), /public\.fresh: ALTER TABLE public\.fresh ENABLE ROW LEVEL SECURITY;/);
});

test('dynamic: the same table with RLS enabled passes, legacy tables without RLS are never judged', async () => {
  const before = await snap([table('public', 'legacy', 1, false)]);
  const after = await snap([table('public', 'legacy', 1, false), table('public', 'fresh', 2, true)]);
  assert.deepEqual(rlsViolations(before, after), []);
  assertRlsEnabled(before, after);
});

test('dynamic: a partition child created without RLS fails like any table', async () => {
  const before = await snap([table('public', 'events', 1, true)]);
  const after = await snap([table('public', 'events', 1, true), table('public', 'events_2026', 2, false)]);
  assert.deepEqual(rlsViolations(before, after), ['public.events_2026']);
});

test('dynamic: CREATE TABLE IF NOT EXISTS of an existing table keeps its oid and is not a creation', async () => {
  const before = await snap([table('public', 'legacy', 7, false)]);
  const after = await snap([table('public', 'legacy', 7, false)]);
  assert.deepEqual(rlsViolations(before, after), []);
});

test('dynamic: a legacy table dropped and recreated by the PR (new oid) is a creation', async () => {
  const before = await snap([table('public', 'legacy', 7, false)]);
  const after = await snap([table('public', 'legacy', 8, false)]);
  assert.deepEqual(rlsViolations(before, after), ['public.legacy']);
});

test('dynamic: RLS flipped from true to false on an existing table fails, naming table and fix', async () => {
  const before = await snap([table('public', 'guarded', 1, true)]);
  const after = await snap([table('public', 'guarded', 1, false)]);
  assert.deepEqual(rlsRegressions(before, after), ['public.guarded']);
  assert.throws(() => assertRlsEnabled(before, after), /public\.guarded: ALTER TABLE public\.guarded ENABLE ROW LEVEL SECURITY;/);
});

test('dynamic: RLS staying true passes, and a legacy false to false table passes', async () => {
  const before = await snap([table('public', 'guarded', 1, true), table('public', 'legacy', 2, false)]);
  const after = await snap([table('public', 'guarded', 1, true), table('public', 'legacy', 2, false)]);
  assert.deepEqual(rlsRegressions(before, after), []);
  assertRlsEnabled(before, after);
});

test('dynamic: a table created and dropped inside the PR is absent from the verdict snapshot', async () => {
  const before = await snap([]);
  const after = await snap([]);
  assertRlsEnabled(before, after);
});

test('dynamic: a table created in another non-system schema is judged, the snapshot SQL excludes allye_ops and system schemas', async () => {
  let captured;
  const query = async text => { captured = text; return [table('app', 'x', 3, false)]; };
  const after = await snapshotTables(query);
  assert.deepEqual(rlsViolations(new Map(), after), ['app.x']);
  assert.match(captured, /NOT IN \('information_schema', 'allye_ops'\)/);
  assert.match(captured, /NOT LIKE 'pg\\_%'/);
  assert.match(captured, /relkind IN \('r', 'p'\)/);
});

test('dynamic: allye_ops tables are ignored by the snapshot contract (filtered in SQL, not by the verdict)', async () => {
  // The fake returns what Postgres would after the WHERE clause: no allye_ops rows reach the verdict.
  const before = await snap([]);
  const after = await snap([table('public', 'ok', 1, true)]);
  assertRlsEnabled(before, after);
});

test('addedSqlFiles keeps added .sql files and skips down.sql, README and non-added statuses', () => {
  const diff = [
    'A\tdb/migrations/202610230000_x/00_t.sql',
    'A\tdb/migrations/202610230000_x/10_t.post.sql',
    'A\tdb/migrations/202610230000_x/verify.sql',
    'A\tdb/migrations/202610230000_x/down.sql',
    'A\tdb/migrations/202610230000_x/README.md',
    'M\tdb/migrations/202610010000_old/00_t.sql',
    '',
  ].join('\n');
  assert.deepEqual(addedSqlFiles(diff), [
    'db/migrations/202610230000_x/00_t.sql',
    'db/migrations/202610230000_x/10_t.post.sql',
    'db/migrations/202610230000_x/verify.sql',
  ]);
});

test('static: DISABLE ROW LEVEL SECURITY fails in any case and spacing', () => {
  for (const text of [
    'ALTER TABLE t DISABLE ROW LEVEL SECURITY;',
    'alter table t disable row level security;',
    'ALTER TABLE t\n  DiSaBlE\t ROW\n LEVEL   SECURITY',
    'ALTER TABLE ONLY public."t" ENABLE ROW LEVEL SECURITY, DISABLE ROW LEVEL SECURITY;',
    '/* x */ ALTER TABLE t -- c\n DISABLE ROW /* mid */ LEVEL SECURITY;',
  ]) {
    assert.equal(staticViolations(sql('a.sql', text)).length, 1, text);
  }
  assert.throws(() => assertStaticClean(sql('a.sql', 'ALTER TABLE t DISABLE ROW LEVEL SECURITY;')), /a\.sql: disables row level security/);
});

test('static: DO and EXECUTE statements touching ROW LEVEL SECURITY or row_security fail', () => {
  for (const text of [
    `DO $$ BEGIN EXECUTE 'ALTER TABLE t DISABLE ROW LEVEL SECURITY'; END $$;`,
    `DO $f$ BEGIN EXECUTE format('ALTER TABLE %I DISABLE ROW  LEVEL SECURITY', 't'); END $f$;`,
    `do $$ begin execute 'alter table t disable row level security'; end $$;`,
    `DO $$ BEGIN SET LOCAL row_security = off; END $$;`,
    `EXECUTE 'ALTER TABLE t DISABLE ROW LEVEL SECURITY';`,
    `CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN ALTER TABLE t DISABLE ROW LEVEL SECURITY; END $$; SELECT f();`,
    `create or replace procedure p() language sql as 'ALTER TABLE t DISABLE ROW LEVEL SECURITY'`,
    `CREATE OR REPLACE FUNCTION f() RETURNS void AS $$ BEGIN SET row_security = off; END $$ LANGUAGE plpgsql;`,
  ]) {
    assert.equal(staticViolations(sql('b.sql', text)).length, 1, text);
  }
});

test('static: enabling RLS, comments, string literals and unrelated DO blocks are not false positives', () => {
  for (const text of [
    'ALTER TABLE t ENABLE ROW LEVEL SECURITY;',
    'ALTER TABLE t FORCE ROW LEVEL SECURITY;',
    'ALTER TABLE t NO FORCE ROW LEVEL SECURITY;',
    '-- ALTER TABLE t DISABLE ROW LEVEL SECURITY;\nSELECT 1;',
    '/* ALTER TABLE t DISABLE ROW LEVEL SECURITY; */ SELECT 1;',
    `COMMENT ON TABLE t IS 'never DISABLE ROW LEVEL SECURITY here';`,
    `INSERT INTO log VALUES ('DISABLE ROW LEVEL SECURITY');`,
    `CREATE TABLE "disable row level security" (id int);`,
    `DO $$ BEGIN PERFORM 1; END $$;`,
    `CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;`,
    `DO $$ BEGIN EXECUTE 'CREATE INDEX i ON t (id)'; END $$;`,
    `-- DO row_security\nSELECT 1;`,
  ]) {
    assert.deepEqual(staticViolations(sql('c.sql', text)), [], text);
  }
});

test('static: an unparsable file is reported instead of being skipped', () => {
  const violations = staticViolations(sql('d.sql', `SELECT 'oops;`));
  assert.equal(violations.length, 1);
  assert.match(violations[0], /d\.sql: cannot be parsed/);
});
