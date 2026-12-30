'use strict';

// Unit tests for the db/migrations runner with a mocked pg client (no database needed).
// Run: node --test --test-concurrency=1 scripts/db/migrate.test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { FakeServer } = require('./__fixtures__/fake-pg.cjs');
const { PAST_HANDSHAKE, REMOTE_HOST, createCertificates, startTlsPostgres } = require('./__fixtures__/tls-postgres.cjs');
const { discover } = require('./lib/discover.cjs');
const { parseDirectives, splitStatements, findTransactionControl } = require('./lib/directives.cjs');
const { assertNotTransactionPooler, describeTarget, parseDatabaseUrl, poolOptions, transactionPoolerReason, useSupabaseSessionPooler } = require('./lib/connection.cjs');
const { assertDisposableUrl, immutabilityViolations, classifyDriftScript, KNOWN_HNSW_INDEXES, KNOWN_GENERATED_COLUMNS, assertHnswIndexes, evaluateDrift } = require('./lib/check.cjs');
const { scaffold } = require('./lib/scaffold.cjs');
const runner = require('./lib/runner.cjs');
const { main, renderStatus } = require('./migrate.cjs');

const tmpDirs = [];
test.after(() => tmpDirs.forEach(dir => fs.rmSync(dir, { recursive: true, force: true })));

// spec: { folderId: { fileName: content } }; README.md is added automatically.
function migrations(spec) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'allye-migrations-unit-'));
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

const ctx = (extra = {}) => ({ appliedBy: 'test:unit', gitSha: 'abc123', lockWait: '200ms', log: () => undefined, ...extra });
const ledgerKeys = server => (server.ledger || []).map(r => `${r.migration_id}/${r.file_name}`);
const A = '202610010000_alpha';
const B = '202610010100_bravo';

test('first apply creates the ledger and applies pending files in order', async () => {
  const dir = migrations({
    [B]: { '00_b.sql': 'CREATE B0;' },
    [A]: { '10_a.sql': 'CREATE A10;', '00_a.sql': 'CREATE A00;' },
  });
  const server = new FakeServer();
  const applied = await runner.apply(server.client(), discover(dir), 'pre', ctx());
  assert.equal(server.bootstraps, 1);
  assert.deepEqual(applied.map(r => `${r.migrationId}/${r.fileName}`), [`${A}/00_a.sql`, `${A}/10_a.sql`, `${B}/00_b.sql`]);
  assert.deepEqual(server.executed, ['CREATE A00;', 'CREATE A10;', 'CREATE B0;']);
  const row = server.ledger[0];
  assert.equal(row.checksum, createHash('sha256').update('CREATE A00;').digest('hex'));
  assert.equal(row.phase, 'pre');
  assert.equal(row.applied_by, 'test:unit');
  assert.equal(row.git_sha, 'abc123');
  assert.equal(server.lockHolder, null, 'lock released');
});

test('each transactional file runs in its own transaction together with its ledger insert', async () => {
  const dir = migrations({ [A]: { '00_a.sql': '-- allye:lock-timeout=3s\n-- allye:statement-timeout=2min\nCREATE A;' } });
  const server = new FakeServer();
  await runner.apply(server.client(), discover(dir), 'pre', ctx());
  const sqls = server.queries.map(q => q.sql);
  const begin = sqls.lastIndexOf('BEGIN');
  assert.deepEqual(sqls.slice(begin, begin + 6).map(s => s.split('\n')[0].slice(0, 40)), [
    'BEGIN',
    "SET LOCAL lock_timeout = '3s'",
    "SET LOCAL statement_timeout = '2min'",
    '-- allye:lock-timeout=3s',
    'INSERT INTO allye_ops.schema_migrations ',
    'COMMIT',
  ]);
});

test('re-running apply skips files that are already applied', async () => {
  const dir = migrations({ [A]: { '00_a.sql': 'CREATE A;' } });
  const server = new FakeServer();
  await runner.apply(server.client(), discover(dir), 'pre', ctx());
  const second = await runner.apply(server.client(), discover(dir), 'pre', ctx());
  assert.deepEqual(second, []);
  assert.deepEqual(server.executed, ['CREATE A;']);
  assert.equal(server.bootstraps, 1);
  write(dir, { [B]: { '00_b.sql': 'CREATE B;' } });
  const third = await runner.apply(server.client(), discover(dir), 'pre', ctx());
  assert.deepEqual(third.map(r => r.migrationId), [B]);
  assert.deepEqual(server.executed, ['CREATE A;', 'CREATE B;']);
});

test('a modified applied file is rejected before anything executes', async () => {
  const dir = migrations({ [A]: { '00_a.sql': 'CREATE A;' } });
  const server = new FakeServer();
  await runner.apply(server.client(), discover(dir), 'pre', ctx());
  write(dir, { [A]: { '00_a.sql': 'CREATE A; -- edited' }, [B]: { '00_b.sql': 'CREATE B;' } });
  await assert.rejects(runner.apply(server.client(), discover(dir), 'pre', ctx()), /immutable[\s\S]*202610010000_alpha\/00_a\.sql changed after it was applied/);
  assert.deepEqual(server.executed, ['CREATE A;'], 'pending B was not executed');
  assert.deepEqual(ledgerKeys(server), [`${A}/00_a.sql`]);
  assert.equal(server.lockHolder, null, 'lock released after failure');
});

test('a deleted or re-phased applied file is rejected', async () => {
  const dir = migrations({ [A]: { '00_a.sql': 'CREATE A;' } });
  const server = new FakeServer();
  await runner.apply(server.client(), discover(dir), 'pre', ctx());
  fs.renameSync(path.join(dir, A, '00_a.sql'), path.join(dir, A, '00_a.post.sql'));
  await assert.rejects(runner.apply(server.client(), discover(dir), 'post', ctx()), /00_a\.sql is recorded as applied but the file no longer exists/);
  assert.deepEqual(server.executed, ['CREATE A;']);
});

test('a failing file is rolled back, leaves no ledger row, and stops the run', async () => {
  const dir = migrations({
    [A]: { '00_ok.sql': 'CREATE OK;', '10_bad.sql': 'CREATE PARTIAL; FAIL_HERE;', '20_never.sql': 'CREATE NEVER;' },
    [B]: { '00_never.sql': 'CREATE NEVER_B;' },
  });
  const server = new FakeServer();
  await assert.rejects(
    runner.apply(server.client(), discover(dir), 'pre', ctx()),
    /Migration 202610010000_alpha\/10_bad\.sql failed and was rolled back: syntax error at or near "FAIL_HERE" \(SQLSTATE 42601\)/,
  );
  assert.deepEqual(server.executed, ['CREATE OK;']);
  assert.deepEqual(ledgerKeys(server), [`${A}/00_ok.sql`]);
  assert.equal(server.lockHolder, null);
  // After the fix (failed file was never recorded, so it may still change) a re-run resumes at it.
  write(dir, { [A]: { '10_bad.sql': 'CREATE FIXED;' } });
  const resumed = await runner.apply(server.client(), discover(dir), 'pre', ctx());
  assert.deepEqual(resumed.map(r => r.fileName), ['10_bad.sql', '20_never.sql', '00_never.sql']);
});

test('the advisory lock prevents a concurrent run (fails after lock wait, executes nothing)', async () => {
  const dir = migrations({ [A]: { '00_a.sql': 'CREATE A;' } });
  const server = new FakeServer();
  const holder = server.client('holder');
  await holder.query('SELECT pg_advisory_lock(hashtext($1))', ['allye:db-migrations']);
  await assert.rejects(
    runner.apply(server.client('ci'), discover(dir), 'pre', ctx({ lockWait: '30ms' })),
    /Could not acquire the migration lock "allye:db-migrations" within 30ms: another migration run is in progress/,
  );
  assert.equal(server.bootstraps, 0);
  assert.deepEqual(server.executed, []);
  assert.equal(server.ledger, null);
});

test('two concurrent applies serialize on the lock and apply each file once', async () => {
  const dir = migrations({ [A]: { '00_slow.sql': 'CREATE SLOW; -- SLEEP_MS=40' } });
  const server = new FakeServer();
  const [one, two] = await Promise.all([
    runner.apply(server.client('one'), discover(dir), 'pre', ctx({ lockWait: '2s' })),
    runner.apply(server.client('two'), discover(dir), 'pre', ctx({ lockWait: '2s' })),
  ]);
  assert.deepEqual([one.length, two.length].sort(), [0, 1]);
  assert.equal(server.executed.length, 1);
  assert.equal(server.ledger.length, 1);
});

test('phase selection: pre never runs .post.sql, post requires pre, all runs pre before post', async () => {
  const dir = migrations({
    [A]: { '00_a.sql': 'PRE A;', '20_a.post.sql': 'POST A;' },
    [B]: { '00_b.sql': 'PRE B;', '10_b.post.sql': 'POST B;' },
  });
  const folders = discover(dir);
  const server = new FakeServer();
  await assert.rejects(runner.apply(server.client(), folders, 'post', ctx()), /Pre-deploy migrations are still pending/);
  assert.deepEqual(server.executed, []);
  await runner.apply(server.client(), folders, 'pre', ctx());
  assert.deepEqual(server.executed, ['PRE A;', 'PRE B;']);
  const post = await runner.apply(server.client(), folders, 'post', ctx());
  assert.deepEqual(post.map(r => r.phase), ['post', 'post']);
  assert.deepEqual(server.executed, ['PRE A;', 'PRE B;', 'POST A;', 'POST B;']);
  assert.deepEqual(server.ledger.map(r => r.phase), ['pre', 'pre', 'post', 'post']);

  const other = new FakeServer();
  await runner.apply(other.client(), folders, 'all', ctx());
  assert.deepEqual(other.executed, ['PRE A;', 'PRE B;', 'POST A;', 'POST B;']);
  await assert.rejects(runner.apply(other.client(), folders, 'sideways', ctx()), /--phase must be pre, post or all/);
});

test('no-transaction files run statement by statement outside a transaction', async () => {
  const dir = migrations({
    [A]: { '00_idx.sql': "-- allye:no-transaction\nCREATE INDEX CONCURRENTLY i1 ON t(a);\nDO $$ BEGIN PERFORM 1; END $$;\n" },
  });
  const server = new FakeServer();
  await runner.apply(server.client(), discover(dir), 'pre', ctx());
  assert.deepEqual(server.executed, ['-- allye:no-transaction\nCREATE INDEX CONCURRENTLY i1 ON t(a);', 'DO $$ BEGIN PERFORM 1; END $$;']);
  const statements = server.queries.filter(q => q.sql.includes('CONCURRENTLY') || q.sql.startsWith('DO $$'));
  assert.equal(statements.length, 2);
  assert.ok(statements.every(q => !q.inTransaction), 'executed outside BEGIN/COMMIT');
  assert.deepEqual(ledgerKeys(server), [`${A}/00_idx.sql`]);
});

test('verify.sql runs after the folder in a rolled-back transaction and fails the run on RAISE', async () => {
  const dir = migrations({ [A]: { '00_a.sql': 'CREATE A;', 'verify.sql': 'VERIFY A;' } });
  const server = new FakeServer();
  await runner.apply(server.client(), discover(dir), 'pre', ctx());
  assert.deepEqual(server.executed, ['CREATE A;'], 'verify side effects rolled back');
  assert.ok(server.queries.some(q => q.sql === 'VERIFY A;'));

  const failing = migrations({ [A]: { '00_a.sql': 'CREATE A;', 'verify.sql': 'FAIL_HERE' } });
  const other = new FakeServer();
  await assert.rejects(runner.apply(other.client(), discover(failing), 'pre', ctx()), /verify\.sql of 202610010000_alpha failed/);
  assert.deepEqual(ledgerKeys(other), [`${A}/00_a.sql`], 'the file itself stays applied');
});

test('status is read-only, works without a ledger and reports applied/pending/changed/missing', async () => {
  const dir = migrations({ [A]: { '00_a.sql': 'CREATE A;', '10_a.post.sql': 'POST A;' } });
  const server = new FakeServer();
  let state = await runner.status(server.client(), discover(dir));
  assert.equal(state.ledgerPresent, false);
  assert.equal(server.bootstraps, 0);
  assert.ok(!server.queries.some(q => /advisory/.test(q.sql)), 'status takes no lock');
  let text = renderStatus(state, 'all').text;
  assert.match(text, /Ledger allye_ops\.schema_migrations: absent/);
  assert.match(text, /pending\s+202610010000_alpha\/00_a\.sql \[pre\]/);
  assert.match(text, /Summary: applied 0, pending pre 1, pending post 1, changed 0, missing 0/);

  await runner.apply(server.client(), discover(dir), 'pre', ctx());
  write(dir, { [A]: { '00_a.sql': 'CREATE A changed;' } });
  state = await runner.status(server.client(), discover(dir));
  text = renderStatus(state, 'all').text;
  assert.match(text, /CHANGED\s+202610010000_alpha\/00_a\.sql/);
  assert.match(text, /Summary: applied 0, pending pre 0, pending post 1, changed 1, missing 0/);
  assert.doesNotMatch(renderStatus(state, 'pre').text, /10_a\.post\.sql/);
  const { markdown } = renderStatus(state, 'all');
  assert.match(markdown, /### DB migrations: status/);
  assert.match(markdown, /\| CHANGED \| `202610010000_alpha\/00_a\.sql` \| pre \|/);
});

test('dry-run lists what would run without locking or writing, and still enforces checksums', async () => {
  const dir = migrations({ [A]: { '00_a.sql': 'CREATE A;', '10_a.post.sql': 'POST A;' } });
  const server = new FakeServer();
  const plan = await runner.dryRun(server.client(), discover(dir), 'pre');
  assert.deepEqual(plan.steps.map(s => s.fileName), ['00_a.sql']);
  assert.equal(server.ledger, null);
  assert.deepEqual(server.executed, []);
  assert.ok(!server.queries.some(q => /advisory|BEGIN|INSERT/.test(q.sql)));
  await assert.rejects(runner.dryRun(server.client(), discover(dir), 'post'), /Pre-deploy migrations are still pending/);

  await runner.apply(server.client(), discover(dir), 'pre', ctx());
  write(dir, { [A]: { '00_a.sql': 'tampered' } });
  await assert.rejects(runner.dryRun(server.client(), discover(dir), 'post'), /changed after it was applied/);
});

test('mark-applied records files without executing them and is idempotent', async () => {
  const dir = migrations({ [A]: { '00_a.sql': 'CREATE A;', '10_a.sql': 'CREATE A2;' } });
  const server = new FakeServer();
  assert.deepEqual(await runner.markApplied(server.client(), discover(dir), A, '10_a.sql', ctx()), [`${A}/10_a.sql`]);
  assert.deepEqual(await runner.markApplied(server.client(), discover(dir), A, null, ctx()), [`${A}/00_a.sql`]);
  assert.deepEqual(await runner.markApplied(server.client(), discover(dir), A, null, ctx()), []);
  assert.deepEqual(server.executed, []);
  assert.match(server.ledger[0].applied_by, /\(mark-applied\)$/);
  await assert.rejects(runner.markApplied(server.client(), discover(dir), 'nope', null, ctx()), /Unknown migration nope/);
});

test('rollback runs down.sql, clears the ledger rows and refuses when newer migrations are applied', async () => {
  const dir = migrations({
    [A]: { '00_a.sql': 'CREATE A;', 'down.sql': 'DROP A;', 'inventory.sql': 'SELECT count(*) AS total' },
    [B]: { '00_b.sql': 'CREATE B;', 'down.sql': 'DROP B;' },
  });
  const server = new FakeServer();
  await runner.apply(server.client(), discover(dir), 'pre', ctx());
  await assert.rejects(runner.rollback(server.client(), discover(dir), A, ctx()), /Roll back newer migrations first: 202610010100_bravo/);
  await runner.rollback(server.client(), discover(dir), B, ctx());
  const logs = [];
  const result = await runner.rollback(server.client(), discover(dir), A, ctx({ log: line => logs.push(line) }));
  assert.deepEqual(server.ledger, []);
  assert.deepEqual(server.executed, ['CREATE A;', 'CREATE B;', 'DROP B;', 'DROP A;']);
  assert.deepEqual(result.before, [[{ total: 3 }]]);
  assert.ok(logs.some(line => line.startsWith('inventory before:')));
  await assert.rejects(runner.rollback(server.client(), discover(dir), A, ctx()), /is not applied/);
});

test('discover enforces naming, README and transaction-control rules', () => {
  assert.deepEqual(discover(path.join(os.tmpdir(), 'does-not-exist-allye')), []);
  assert.throws(() => discover(migrations({ '2026_bad': { '00_a.sql': 'x' } })), /Invalid migration folder name "2026_bad"/);
  assert.throws(() => discover(migrations({ [A]: { '0_a.sql': 'x' } })), /Invalid migration file name/);
  assert.throws(() => discover(migrations({ [A]: { 'down.sql': 'x' } })), /has no executable \.sql files/);
  assert.throws(() => discover(migrations({ [A]: { '00_a.sql': '   ' } })), /is empty/);
  assert.throws(() => discover(migrations({ [A]: { '00_a.sql': 'BEGIN;\nCREATE A;\nCOMMIT;' } })), /contains transaction control \(BEGIN\)/);
  assert.throws(() => discover(migrations({ [A]: { '00_a.sql': '-- allye:lock-timeout=forever\nx' } })), /invalid directive/);
  const noReadme = fs.mkdtempSync(path.join(os.tmpdir(), 'allye-migrations-unit-'));
  tmpDirs.push(noReadme);
  fs.mkdirSync(path.join(noReadme, A));
  fs.writeFileSync(path.join(noReadme, A, '00_a.sql'), 'x');
  assert.throws(() => discover(noReadme), /missing README\.md/);
  const ok = discover(migrations({ [A]: { '00_a.sql': 'DO $$ BEGIN NULL; END $$;', '10_b.post.sql': 'y', 'notes.txt': 'ignored', 'verify.sql': 'v' } }));
  assert.deepEqual(ok[0].steps.map(s => [s.fileName, s.phase]), [['00_a.sql', 'pre'], ['10_b.post.sql', 'post']]);
  assert.ok(ok[0].verify && !ok[0].down);
});

test('directives and statement splitting', () => {
  assert.deepEqual(parseDirectives('select 1'), { transaction: true, lockTimeout: '10s', statementTimeout: '5min' });
  assert.deepEqual(parseDirectives('-- header\n-- allye:no-transaction\n-- allye:statement-timeout=15min\n\nselect 1\n-- allye:lock-timeout=1s'), {
    transaction: false, lockTimeout: '10s', statementTimeout: '15min',
  });
  assert.throws(() => parseDirectives('-- allye:unknown\nx'), /invalid directive/);
  assert.deepEqual(splitStatements("a 'x;y'; b \"q;\" ; c $t$ ; $t$; /* ; /* ; */ */ d E'\\';'; -- tail ;\n"), [
    "a 'x;y';", 'b "q;" ;', 'c $t$ ; $t$;', "/* ; /* ; */ */ d E'\\';';",
  ]);
  assert.equal(findTransactionControl('DO $$ BEGIN COMMIT; END $$;'), null);
  assert.equal(findTransactionControl('/* c */ START TRANSACTION; x;'), 'START TRANSACTION');
  assert.equal(findTransactionControl('select 1; end;'), 'END');
});

test('transaction-pooler URLs are refused with an actionable error; direct and session URLs pass', () => {
  const pooler = parseDatabaseUrl('postgresql://u:pw@pgbouncer.example.com:6543/postgres');
  assert.match(transactionPoolerReason(pooler), /6543/);
  assert.throws(() => assertNotTransactionPooler(pooler), /transaction-mode connection pooler[\s\S]*direct connection[\s\S]*session pooler[\s\S]*DATABASE_URL_HML/);
  assert.throws(() => assertNotTransactionPooler(parseDatabaseUrl('postgresql://u:p@db.example:5432/postgres?pgbouncer=true')), /pgbouncer=true/);
  assert.doesNotThrow(() => assertNotTransactionPooler(parseDatabaseUrl('postgresql://u:p@db.ref.supabase.co:5432/postgres')));
  assert.doesNotThrow(() => assertNotTransactionPooler(parseDatabaseUrl('postgresql://u:p@aws-0-x.pooler.supabase.com:5432/postgres')));
  assert.throws(() => parseDatabaseUrl(''), /MIGRATION_DATABASE_URL is required/);
  assert.throws(() => parseDatabaseUrl('mysql://x/y'), /must select a PostgreSQL database/);
});

test('Supabase transaction pooler URLs are switched to the session pooler on the same host', () => {
  const input = parseDatabaseUrl('postgresql://postgres.ref:s3cr%40t@aws-0-sa-east-1.pooler.supabase.com:6543/postgres?pgbouncer=true&sslmode=require');
  const { url, notice } = useSupabaseSessionPooler(input);
  assert.equal(url.hostname, 'aws-0-sa-east-1.pooler.supabase.com');
  assert.equal(url.port, '5432');
  assert.equal(url.username, 'postgres.ref');
  assert.equal(url.password, 's3cr%40t');
  assert.equal(url.pathname, '/postgres');
  assert.equal(url.searchParams.has('pgbouncer'), false);
  assert.equal(url.searchParams.get('sslmode'), 'require');
  assert.equal(input.port, '6543', 'input URL is not mutated');
  assert.match(notice, /transaction pooler[\s\S]*aws-0-sa-east-1\.pooler\.supabase\.com:6543[\s\S]*session pooler[\s\S]*:5432/);
  assert.doesNotMatch(notice, /s3cr|postgres\.ref/);
  assert.doesNotThrow(() => assertNotTransactionPooler(url));
  assert.equal(describeTarget(url), 'aws-0-sa-east-1.pooler.supabase.com:5432/postgres as postgres.ref');

  const noParam = useSupabaseSessionPooler(parseDatabaseUrl('postgresql://u:p@aws-0-x.pooler.supabase.com:6543/postgres'));
  assert.equal(noParam.url.port, '5432');
  assert.ok(noParam.notice);

  const nonSupabase = parseDatabaseUrl('postgresql://u:p@pgbouncer.example.com:6543/postgres');
  assert.deepEqual(useSupabaseSessionPooler(nonSupabase), { url: nonSupabase, notice: null });
  assert.throws(() => assertNotTransactionPooler(useSupabaseSessionPooler(nonSupabase).url), /Refusing to run migrations/);
  const lookalike = parseDatabaseUrl('postgresql://u:p@pooler.supabase.com.evil.example:6543/postgres');
  assert.equal(useSupabaseSessionPooler(lookalike).notice, null);

  const direct = parseDatabaseUrl('postgresql://u:p@db.ref.supabase.co:5432/postgres');
  assert.deepEqual(useSupabaseSessionPooler(direct), { url: direct, notice: null });
  const session = parseDatabaseUrl('postgresql://u:p@aws-0-x.pooler.supabase.com:5432/postgres');
  assert.deepEqual(useSupabaseSessionPooler(session), { url: session, notice: null });
});

test('TLS options: loopback plain, remote checked against the authority file unless explicitly disabled', () => {
  const remote = 'postgresql://u@db.ref.supabase.co:5432/postgres';
  assert.equal(poolOptions('postgresql://u@127.0.0.1:5432/x_test', {}).ssl, undefined);
  for (const env of [{}, { MIGRATION_DATABASE_SSL_REJECT_UNAUTHORIZED: 'true' }, { MIGRATION_DATABASE_SSL_REJECT_UNAUTHORIZED: 'FALSE' }]) {
    const { ssl } = poolOptions(remote, env);
    assert.equal(ssl.rejectUnauthorized, true);
    assert.equal(ssl.ca, fs.readFileSync(path.join(__dirname, '../../certs/supabase-root-2021.cer'), 'utf8'));
  }
  const off = poolOptions(remote, { MIGRATION_DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' }).ssl;
  assert.equal(off.rejectUnauthorized, false);
  assert.equal(poolOptions(remote, {}).application_name, 'allye-migrate');
});

test('migrate.cjs refuses a server that the stored authority did not sign, whatever the address says', async () => {
  const certificates = createCertificates();
  certificates.authority('stranger');
  const server = await startTlsPostgres(certificates.server('forged', 'stranger', `IP:${REMOTE_HOST}`));
  const dir = migrations({ [A]: { '00_a.sql': 'x' } });
  const status = extra => main(['status', '--dir', dir], { MIGRATION_DATABASE_URL: server.url('?sslmode=no-verify'), ...extra }, () => undefined);
  try {
    await assert.rejects(status({}), /certificate/);
    assert.deepEqual([server.logins(), server.plain()], [0, 0]);
    await assert.rejects(status({ MIGRATION_DATABASE_SSL_REJECT_UNAUTHORIZED: 'false' }), new RegExp(PAST_HANDSHAKE));
    assert.equal(server.logins(), 1);
  } finally {
    await server.close();
    certificates.remove();
  }
});

test('CLI refuses to connect without an explicit URL or through a pooler', async () => {
  const dir = migrations({ [A]: { '00_a.sql': 'x' } });
  await assert.rejects(main(['status', '--dir', dir], { DATABASE_URL: 'postgresql://u@127.0.0.1/x' }, () => undefined), /MIGRATION_DATABASE_URL is required/);
  await assert.rejects(
    main(['apply', '--phase', 'pre', '--dir', dir], { MIGRATION_DATABASE_URL: 'postgresql://u:p@pgbouncer.example.com:6543/postgres' }, () => undefined),
    /Refusing to run migrations/,
  );
  await assert.rejects(
    main(['apply', '--phase', 'pre', '--dir', dir], { MIGRATION_DATABASE_URL: 'postgresql://u:p@db.example.com:5432/postgres?pgbouncer=true' }, () => undefined),
    /Refusing to run migrations[\s\S]*pgbouncer=true/,
  );
  await assert.rejects(main(['apply', '--dir', dir], {}, () => undefined), /apply requires --phase/);
  await assert.rejects(main(['rollback', A, '--dir', dir], {}, () => undefined), /--yes/);
  await assert.rejects(main(['bogus'], {}, () => undefined), /Unknown command "bogus"/);
});

test('new scaffolds a folder that discover accepts', async () => {
  const dir = migrations({});
  const { id } = scaffold(dir, 'projects_module', new Date(Date.UTC(2026, 9, 1, 12, 5)));
  assert.equal(id, '202610011205_projects_module');
  const [folder] = discover(dir);
  assert.equal(folder.id, id);
  assert.deepEqual(folder.steps.map(s => s.fileName), ['00_schema.sql']);
  assert.ok(folder.down);
  assert.throws(() => scaffold(dir, 'Bad-Slug'), /snake_case/);
  const logs = [];
  assert.equal(await main(['new', 'other_thing', '--dir', dir], {}, line => logs.push(line)), 0);
  assert.equal(discover(dir).length, 2);
});

test('check helpers: only modifications of non-README files are violations; only disposable loopback DBs', () => {
  assert.deepEqual(immutabilityViolations(`A\tdb/migrations/${A}/00_a.sql\nM\tdb/migrations/${A}/README.md\nM\tdb/migrations/${B}/00_b.sql\nD\tdb/migrations/${B}/10_b.sql\n`), [
    `M db/migrations/${B}/00_b.sql`,
    `D db/migrations/${B}/10_b.sql`,
  ]);
  assert.deepEqual(immutabilityViolations(''), []);
  assert.throws(() => assertDisposableUrl('postgresql://u@db.ref.supabase.co:5432/allye_test'), /disposable loopback/);
  assert.throws(() => assertDisposableUrl('postgresql://u@127.0.0.1:5432/postgres'), /disposable loopback/);
  assert.doesNotThrow(() => assertDisposableUrl('postgresql://u@127.0.0.1:5432/allye_migrations_check_test'));
});

test('drift gate: only the two embedding v2 HNSW indexes are tolerated as removed-from-schema', () => {
  const drop = name => `-- DropIndex\nDROP INDEX "public"."${name}";\n`;
  const two = ['memories', 'api_endpoint_embeddings'].map(t => `idx_${t}_embedding_v2_hnsw`);
  assert.deepEqual(KNOWN_HNSW_INDEXES, {
    idx_memories_embedding_v2_hnsw: { table: 'memories', column: 'embedding_v2', options: '' },
    idx_api_endpoint_embeddings_embedding_v2_hnsw: { table: 'api_endpoint_embeddings', column: 'embedding_v2', options: '' },
    kb_chunks_embedding_hnsw_idx: { table: 'kb_chunks', column: 'embedding', options: " WITH (m='16', ef_construction='64')" },
  });
  // exactly the allowed drops: tolerated, nothing unexplained
  const ok = classifyDriftScript(two.map(drop).join('\n'));
  assert.deepEqual(ok.tolerated.sort(), two.slice().sort());
  assert.deepEqual(ok.unexplained, []);
  // quoting variants without schema are accepted
  assert.deepEqual(classifyDriftScript('DROP INDEX "idx_memories_embedding_v2_hnsw";').unexplained, []);
  // an empty / comment-only script has no drift
  assert.deepEqual(classifyDriftScript('-- This is an empty migration.\n'), { tolerated: [], unexplained: [] });
  // any other removed index still fails the gate
  const other = classifyDriftScript(drop('idx_memories_embedding_hnsw') + drop('idx_memories_user_id'));
  assert.deepEqual(other.tolerated, []);
  assert.equal(other.unexplained.length, 2);
  // ALY-62.4: the documentation_items indexes left with their table and are no longer tolerated
  assert.equal(classifyDriftScript(drop('idx_documentation_items_embedding_v2_hnsw')).unexplained.length, 1);
  assert.equal(classifyDriftScript(drop('idx_documentation_items_embedding_hnsw')).unexplained.length, 1);
  // a lookalike name, a different schema and non-drop statements are never tolerated
  assert.equal(classifyDriftScript('DROP INDEX "public"."idx_memories_embedding_v2_hnsw_x";').unexplained.length, 1);
  assert.equal(classifyDriftScript('DROP INDEX "other"."idx_memories_embedding_v2_hnsw";').unexplained.length, 1);
  assert.equal(classifyDriftScript('DROP INDEX "public"."idx_tasks_embedding_v2_hnsw";').unexplained.length, 1);
  assert.equal(classifyDriftScript('ALTER TABLE "memories" DROP COLUMN "embedding_v2";').unexplained.length, 1);
  assert.equal(classifyDriftScript('CREATE INDEX "idx_memories_embedding_v2_hnsw" ON "memories"("embedding_v2");').unexplained.length, 1);
  // mixed: allowed drop plus real drift still reports the real drift
  const mixed = classifyDriftScript(drop(two[0]) + 'ALTER TABLE "memories" ADD COLUMN "x" TEXT;');
  assert.deepEqual(mixed.tolerated, [two[0]]);
  assert.equal(mixed.unexplained.length, 1);
});

test('drift classifier: strict, quote-aware, case-sensitive matching', () => {
  const n = 'idx_memories_embedding_v2_hnsw';
  const unexplained = sql => classifyDriftScript(sql).unexplained.length;
  const tolerated = sql => classifyDriftScript(sql).tolerated;
  // accepted forms
  for (const sql of [`DROP INDEX "public"."${n}";`, `DROP INDEX public.${n};`, `DROP INDEX "${n}";`, `DROP INDEX ${n};`, `-- DropIndex\nDROP INDEX "public"."${n}";`]) {
    assert.deepEqual(tolerated(sql), [n], sql);
  }
  // comment markers inside a quoted name, uppercase schema, unbalanced quotes
  assert.equal(unexplained(`DROP INDEX "public"."${n}--x";`), 1);
  assert.equal(unexplained(`DROP INDEX "public"."${n}/*x*/";`), 1);
  assert.equal(unexplained(`DROP INDEX "PUBLIC"."${n}";`), 1);
  assert.equal(unexplained(`DROP INDEX PUBLIC.${n};`), 1);
  assert.equal(unexplained(`DROP INDEX "public"."${n};`), 1);
  assert.equal(unexplained(`DROP INDEX public"."${n}";`), 1);
  assert.deepEqual(tolerated(`DROP INDEX "public"."${n};`), []);
  // modifiers and multi-drop are never tolerated
  assert.equal(unexplained(`DROP INDEX "public"."${n}" CASCADE;`), 1);
  assert.equal(unexplained(`DROP INDEX IF EXISTS "public"."${n}";`), 1);
  assert.equal(unexplained(`DROP INDEX CONCURRENTLY "public"."${n}";`), 1);
  assert.equal(unexplained(`DROP INDEX "public"."${n}", "public"."idx_memories_user_id";`), 1);
  assert.deepEqual(tolerated(`DROP INDEX "public"."${n}", "public"."idx_memories_user_id";`), []);
  // two statements on one line are judged separately
  const same = classifyDriftScript(`DROP INDEX "public"."${n}"; DROP INDEX "public"."idx_memories_user_id";`);
  assert.deepEqual(same.tolerated, [n]);
  assert.equal(same.unexplained.length, 1);
  const trailing = classifyDriftScript(`DROP INDEX "public"."${n}"; ALTER TABLE "memories" DROP COLUMN "x";`);
  assert.deepEqual(trailing.tolerated, [n]);
  assert.equal(trailing.unexplained.length, 1);
});

const HNSW = {
  idx_memories_embedding_v2_hnsw: 'memories',
  idx_api_endpoint_embeddings_embedding_v2_hnsw: 'api_endpoint_embeddings',
};
const defOf = (name, table = HNSW[name]) => `CREATE INDEX ${name} ON public.${table} USING hnsw (embedding_v2 vector_cosine_ops)`;
const KB = 'kb_chunks_embedding_hnsw_idx';
const kbDef = `CREATE INDEX ${KB} ON public.kb_chunks USING hnsw (embedding vector_cosine_ops) WITH (m='16', ef_construction='64')`;
const queryReturning = rows => async (sql, params) => {
  assert.match(sql, /pg_indexes/);
  assert.match(sql, /schemaname = 'public'/);
  assert.match(sql, /\$1/);
  assert.ok(Array.isArray(params[0]));
  return rows.filter(r => params[0].includes(r.indexname));
};

test('assertHnswIndexes compares the full index definition', async () => {
  const names = Object.keys(HNSW);
  await assert.doesNotReject(assertHnswIndexes(queryReturning(names.map(n => ({ indexname: n, tablename: HNSW[n], indexdef: defOf(n) }))), names));
  // whitespace is normalised
  await assert.doesNotReject(assertHnswIndexes(queryReturning([{ indexname: names[0], tablename: 'memories', indexdef: defOf(names[0]).replace(/ /g, '  ') + ' ' }]), [names[0]]));
  await assert.doesNotReject(assertHnswIndexes(queryReturning([]), []));
  const bad = [
    ['missing', []],
    ['wrong table', [{ indexname: names[0], tablename: 'tasks', indexdef: defOf(names[0], 'tasks') }]],
    ['btree', [{ indexname: names[0], tablename: 'memories', indexdef: `CREATE INDEX ${names[0]} ON public.memories USING btree (embedding_v2)` }]],
    ['wrong ops', [{ indexname: names[0], tablename: 'memories', indexdef: defOf(names[0]).replace('vector_cosine_ops', 'vector_l2_ops') }]],
    ['WITH options', [{ indexname: names[0], tablename: 'memories', indexdef: defOf(names[0]) + ' WITH (m=16)' }]],
    ['predicate', [{ indexname: names[0], tablename: 'memories', indexdef: defOf(names[0]) + ' WHERE (embedding_v2 IS NOT NULL)' }]],
    ['extra column', [{ indexname: names[0], tablename: 'memories', indexdef: defOf(names[0]).replace('(embedding_v2', '(user_id, embedding_v2') }]],
    ['other table in def', [{ indexname: names[0], tablename: 'memories', indexdef: defOf(names[0], 'tasks') }]],
  ];
  for (const [label, rows] of bad) {
    await assert.rejects(assertHnswIndexes(queryReturning(rows), [names[0]]), /not the expected hnsw index/, label);
  }
});

test('drift gate tolerates the kb_chunks HNSW index only with the exact definition', async () => {
  const drop = name => `-- DropIndex\nDROP INDEX "public"."${name}";\n`;
  const c = classifyDriftScript(drop(KB));
  assert.deepEqual(c, { tolerated: [KB], unexplained: [] });
  // lookalikes of the kb name and non-drop statements stay unexplained
  assert.equal(classifyDriftScript(drop('kb_chunks_embedding_hnsw_idx2')).unexplained.length, 1);
  assert.equal(classifyDriftScript(drop('kb_chunks_tenant_id_idx')).unexplained.length, 1);
  assert.equal(classifyDriftScript(`DROP INDEX "other"."${KB}";`).unexplained.length, 1);
  assert.equal(classifyDriftScript(`DROP INDEX IF EXISTS "public"."${KB}";`).unexplained.length, 1);
  assert.equal(classifyDriftScript('ALTER TABLE "kb_chunks" DROP COLUMN "embedding";').unexplained.length, 1);
  const mixed = classifyDriftScript(drop(KB) + 'ALTER TABLE "kb_chunks" ADD COLUMN "x" TEXT;');
  assert.deepEqual(mixed.tolerated, [KB]);
  assert.equal(mixed.unexplained.length, 1);

  const row = indexdef => queryReturning([{ indexname: KB, tablename: 'kb_chunks', indexdef }]);
  await assert.doesNotReject(assertHnswIndexes(row(kbDef), [KB]));
  await assert.doesNotReject(assertHnswIndexes(row(kbDef.replace(/ /g, '  ')), [KB]));
  for (const [label, indexdef] of [
    ['no options', kbDef.replace(/ WITH .*$/, '')],
    ['other options', kbDef.replace("m='16'", "m='32'")],
    ['other ops', kbDef.replace('vector_cosine_ops', 'vector_l2_ops')],
    ['other column', kbDef.replace('(embedding ', '(embedding_v2 ')],
    ['btree', kbDef.replace('USING hnsw', 'USING btree')],
    ['predicate', kbDef + ' WHERE (embedding IS NOT NULL)'],
  ]) {
    await assert.rejects(assertHnswIndexes(row(indexdef), [KB]), /not the expected hnsw index/, label);
  }
  await assert.rejects(assertHnswIndexes(queryReturning([]), [KB]), /not the expected hnsw index/);
  await assert.rejects(
    assertHnswIndexes(queryReturning([{ indexname: KB, tablename: 'tasks', indexdef: kbDef.replace('public.kb_chunks', 'public.tasks') }]), [KB]),
    /not the expected hnsw index/,
  );
  // full gate: the kb drop alone passes with the right definition, fails with a wrong one
  await assert.doesNotReject(evaluateDrift({ status: 2, stdout: drop(KB), baseRef: 'origin/develop', query: row(kbDef) }));
  await assert.rejects(
    evaluateDrift({ status: 2, stdout: drop(KB), baseRef: 'origin/develop', query: row(kbDef.replace("m='16'", "m='8'")) }),
    /not the expected hnsw index/,
  );
});

test('drift gate tolerates the generated kb_chunks.tsv column only when the database says it is generated', async () => {
  const ALTER = 'ALTER TABLE "kb_chunks" ALTER COLUMN "tsv" DROP DEFAULT;';
  const DROP = `DROP INDEX "${KB}";`;
  assert.deepEqual(KNOWN_GENERATED_COLUMNS, { kb_chunks: ['tsv'] });
  assert.deepEqual(classifyDriftScript(ALTER), { tolerated: ['kb_chunks.tsv'], unexplained: [] });
  assert.deepEqual(classifyDriftScript(`-- AlterTable\n${ALTER}\n\n-- DropIndex\n${DROP}`).unexplained, []);
  for (const sql of [
    'ALTER TABLE "kb_chunks" ALTER COLUMN "content" DROP DEFAULT;',
    'ALTER TABLE "memories" ALTER COLUMN "tsv" DROP DEFAULT;',
    'ALTER TABLE "kb_chunks" ALTER COLUMN "tsv" SET DEFAULT 1;',
    'ALTER TABLE "kb_chunks" ALTER COLUMN "tsv" DROP NOT NULL;',
    'ALTER TABLE "kb_chunks" ALTER COLUMN "tsv" DROP DEFAULT, ALTER COLUMN "content" DROP DEFAULT;',
    'ALTER TABLE IF EXISTS "kb_chunks" ALTER COLUMN "tsv" DROP DEFAULT;',
    'ALTER TABLE "other"."kb_chunks" ALTER COLUMN "tsv" DROP DEFAULT;',
    'ALTER TABLE "kb_chunks" ALTER COLUMN "tsv" DROP DEFAULT CASCADE;',
    'ALTER TABLE "kb_chunks" DROP COLUMN "tsv";',
  ]) {
    assert.deepEqual(classifyDriftScript(sql), { tolerated: [], unexplained: [sql.replace(/\s+/g, ' ')] }, sql);
  }
  const hnswRow = { indexname: KB, tablename: 'kb_chunks', indexdef: kbDef };
  const generatedQuery = generatedRows => async (sql, params) => {
    if (/pg_indexes/.test(sql)) return [hnswRow].filter(r => params[0].includes(r.indexname));
    assert.match(sql, /attgenerated = 's'/);
    assert.match(sql, /nspname = 'public'/);
    return generatedRows.filter(r => params[0].includes(`${r.tablename}.${r.columnname}`));
  };
  const yes = [{ tablename: 'kb_chunks', columnname: 'tsv' }];
  const run = (stdout, rows) => evaluateDrift({ status: 2, stdout, baseRef: 'origin/develop', query: generatedQuery(rows) });
  await assert.doesNotReject(run(ALTER, yes));
  await assert.doesNotReject(run(`${DROP}\n${ALTER}`, yes));
  await assert.doesNotReject(run(DROP, []));
  await assert.rejects(run(ALTER, []), /not a generated column/);
  await assert.rejects(run(`${DROP}\n${ALTER}`, []), /not a generated column/);
  await assert.rejects(run(`${DROP}\n${ALTER}\nALTER TABLE "kb_chunks" ADD COLUMN "x" TEXT;`, yes), /Schema drift/);
  await assert.rejects(run(`${ALTER}\nDROP INDEX "idx_memories_user_id";`, yes), /Schema drift/);
});

test('evaluateDrift: exit 2 with nothing tolerated is drift; tolerated indexes never hide other drift', async () => {
  const n = 'idx_memories_embedding_v2_hnsw';
  const ok = queryReturning([{ indexname: n, tablename: 'memories', indexdef: defOf(n) }]);
  const run = (over = {}) => {
    const logs = [];
    const promise = evaluateDrift({ status: 2, stdout: '', stderr: '', baseRef: 'origin/develop', query: ok, log: l => logs.push(l), ...over });
    return { promise, logs };
  };
  // clean
  await assert.doesNotReject(run({ status: 0 }).promise);
  // exit 2 but nothing parseable / nothing tolerated: fail closed with stdout and stderr preserved
  for (const [stdout, stderr] of [['', ''], ['-- This is an empty migration.\n', ''], ['\n  \n', ''], ['garbled <<>>', ''], ['', 'some stderr only']]) {
    await assert.rejects(run({ stdout, stderr }).promise, err => /Schema drift/.test(err.message) && err.message.includes(stdout) && err.message.includes(stderr), JSON.stringify([stdout, stderr]));
  }
  // exit codes other than 0 and 2 fail
  await assert.rejects(run({ status: 1, stderr: 'boom' }).promise, /prisma migrate diff failed:[\s\S]*boom/);
  // tolerated only: ok and logged
  const only = run({ stdout: `DROP INDEX "public"."${n}";` });
  await assert.doesNotReject(only.promise);
  assert.ok(only.logs.some(l => l.includes('tolerated 1')));
  // tolerated plus real drift still fails
  await assert.rejects(run({ stdout: `DROP INDEX "public"."${n}";\nALTER TABLE "memories" ADD COLUMN "x" TEXT;` }).promise, /Schema drift/);
  // tolerated name that is not the expected hnsw index in the database fails
  await assert.rejects(run({ stdout: `DROP INDEX "public"."${n}";`, query: queryReturning([]) }).promise, /not the expected hnsw index/);
});

test('the repository db/migrations folder itself is valid', () => {
  const folders = discover(path.resolve(__dirname, '../../db/migrations'));
  for (const folder of folders) assert.ok(folder.steps.length > 0);
});
