'use strict';

// PR / local gate: proves that the migrations added by a branch, applied on top of the base
// branch's schema, produce exactly prisma/schema.prisma, and that applied files were not edited.
// Only ever runs against a disposable loopback database whose name ends in _test.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Pool } = require('pg');
const { assertNotTransactionPooler, isLoopback, parseDatabaseUrl } = require('./connection.cjs');
const { discover } = require('./discover.cjs');
const { splitStatements } = require('./directives.cjs');
const rlsGate = require('./rls-gate.cjs');
const runner = require('./runner.cjs');

const DISPOSABLE_DB = /^[a-z0-9_]+_test$/;

function assertDisposableUrl(connectionString) {
  const url = parseDatabaseUrl(connectionString);
  const database = url.pathname.slice(1);
  if (!isLoopback(url) || !DISPOSABLE_DB.test(database)) {
    throw new Error('check only runs against a disposable loopback database whose name ends in _test (it drops and recreates it)');
  }
  assertNotTransactionPooler(url);
  return { url, database };
}

function git(root, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0) {
    if (allowFailure) return null;
    throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || '').trim()}`);
  }
  return result.stdout;
}

// Parses `git diff --name-status --no-renames` output and returns the immutability violations.
function immutabilityViolations(nameStatus) {
  const violations = [];
  for (const line of nameStatus.split('\n')) {
    if (!line.trim()) continue;
    const [status, file] = line.split('\t');
    if (status === 'A') continue;
    if (path.basename(file).toLowerCase().endsWith('.md')) continue;
    violations.push(`${status} ${file}`);
  }
  return violations;
}

// prisma/schema.prisma cannot model HNSW indexes (Prisma 6.19.3: "Unknown index type: Hnsw"), so the
// HNSW indexes created by db/migrations exist in the migrated database but not in the datamodel and
// `prisma migrate diff` wants to drop them: the embedding v2 indexes of memories and
// api_endpoint_embeddings from db/migrations/202610111200_embedding_v2_expand (the documentation_items
// one left with its table in db/migrations/202610141300_drop_legacy_documentation) and the kb_chunks index of
// db/migrations/202610111900_kb_core (10_kb_core.post.sql). This is the ONLY tolerated drift: these
// exact index names, on these exact tables, dropped from the public schema, and (verified against the
// database) built with the hnsw access method on the expected column, opclass and storage options
// (`options` is the exact WITH (...) rendering of pg_indexes, empty when the index has none).
// Anything else, including any other removed index, still fails the gate.
const KNOWN_HNSW_INDEXES = Object.freeze({
  idx_memories_embedding_v2_hnsw: Object.freeze({ table: 'memories', column: 'embedding_v2', options: '' }),
  idx_api_endpoint_embeddings_embedding_v2_hnsw: Object.freeze({ table: 'api_endpoint_embeddings', column: 'embedding_v2', options: '' }),
  kb_chunks_embedding_hnsw_idx: Object.freeze({
    table: 'kb_chunks',
    column: 'embedding',
    options: " WITH (m='16', ef_construction='64')",
  }),
});

// Prisma introspects a GENERATED ALWAYS column (here kb_chunks.tsv, a tsvector built from the content)
// as a column default and reports `ALTER TABLE ... ALTER COLUMN ... DROP DEFAULT`, which it cannot
// express in the datamodel. Tolerated ONLY for these exact table/column pairs and only after the
// database confirms the column really is generated (pg_attribute.attgenerated = 's').
const KNOWN_GENERATED_COLUMNS = Object.freeze({
  kb_chunks: Object.freeze(['tsv']),
});

// Exact, case-sensitive and quote-balanced: schema and name are each fully double-quoted or bare
// lowercase identifiers. No IF EXISTS / CONCURRENTLY / CASCADE / lists: anything else is unexplained.
// The name shape is generic; only names that are keys of KNOWN_HNSW_INDEXES are ever tolerated.
const DROP_INDEX = /^DROP INDEX (?:(?:"public"|public)\.)?(?:"([a-z][a-z0-9_]*)"|([a-z][a-z0-9_]*));?$/;
const ALTER_DROP_DEFAULT =
  /^ALTER TABLE (?:(?:"public"|public)\.)?(?:"([a-z][a-z0-9_]*)"|([a-z][a-z0-9_]*)) ALTER COLUMN (?:"([a-z][a-z0-9_]*)"|([a-z][a-z0-9_]*)) DROP DEFAULT;?$/;
const LEADING_COMMENTS = /^(\s+|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)*/;

// Tolerated generated-column statements are reported in `tolerated` as `<table>.<column>` (an index
// name never contains a dot), so the result shape is unchanged.
// Splits a `prisma migrate diff --script` output into tolerated known-HNSW drops and unexplained
// statements. Statements come from the runner's quote/comment-aware splitter; only comments before
// a statement are dropped, and the raw statement must match DROP_INDEX exactly.
function classifyDriftScript(sql) {
  const tolerated = [];
  const unexplained = [];
  let statements;
  try {
    statements = splitStatements(sql);
  } catch (err) {
    return { tolerated, unexplained: [sql.trim()] };
  }
  for (const raw of statements) {
    const statement = raw.replace(LEADING_COMMENTS, '').trim().replace(/\s+/g, ' ');
    const match = DROP_INDEX.exec(statement);
    const name = match && (match[1] || match[2]);
    const alter = ALTER_DROP_DEFAULT.exec(statement);
    const table = alter && (alter[1] || alter[2]);
    const column = alter && (alter[3] || alter[4]);
    if (name && Object.prototype.hasOwnProperty.call(KNOWN_HNSW_INDEXES, name)) tolerated.push(name);
    else if (
      table &&
      Object.prototype.hasOwnProperty.call(KNOWN_GENERATED_COLUMNS, table) &&
      KNOWN_GENERATED_COLUMNS[table].includes(column)
    ) {
      tolerated.push(`${table}.${column}`);
    } else unexplained.push(statement);
  }
  return { tolerated, unexplained };
}

const expectedIndexDef = name => {
  const { table, column, options } = KNOWN_HNSW_INDEXES[name];
  return `CREATE INDEX ${name} ON public.${table} USING hnsw (${column} vector_cosine_ops)${options}`;
};

// `query(sql, params)` resolves to rows; injectable for unit tests.
async function assertHnswIndexes(query, names) {
  if (names.length === 0) return;
  const rows = await query(
    `SELECT indexname, tablename, indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = ANY($1)`,
    [names],
  );
  for (const name of names) {
    const row = rows.find(r => r.indexname === name);
    const def = row && String(row.indexdef).trim().replace(/\s+/g, ' ');
    if (!row || row.tablename !== KNOWN_HNSW_INDEXES[name].table || def !== expectedIndexDef(name)) {
      throw new Error(`Schema drift: ${name} is not the expected hnsw index (${expectedIndexDef(name)})`);
    }
  }
}

// `entries` are `<table>.<column>` strings from classifyDriftScript. Fails closed: a missing or
// non-generated column is never tolerated.
async function assertGeneratedColumns(query, entries) {
  if (entries.length === 0) return;
  const pairs = entries.map(e => e.split('.'));
  const rows = await query(
    `SELECT c.relname AS tablename, a.attname AS columnname
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND a.attgenerated = 's' AND NOT a.attisdropped
        AND (c.relname || '.' || a.attname) = ANY($1)`,
    [entries],
  );
  for (const [table, column] of pairs) {
    if (!rows.some(r => r.tablename === table && r.columnname === column)) {
      throw new Error(`Schema drift: ${table}.${column} is not a generated column`);
    }
  }
}

// Decides the drift gate from the exit status of `prisma migrate diff --script --exit-code`.
// Exit 2 passes only when every reported statement is a tolerated known-HNSW drop, at least one was
// tolerated, and the database really holds those indexes in the exact expected shape.
async function evaluateDrift({ status, stdout = '', stderr = '', baseRef, query, log = () => {} }) {
  if (status === 0) return;
  if (status !== 2) throw new Error(`prisma migrate diff failed:\n${stdout}${stderr}`);
  const { tolerated, unexplained } = classifyDriftScript(stdout);
  if (unexplained.length > 0 || tolerated.length === 0) {
    throw new Error(
      `Schema drift: db/migrations applied on top of ${baseRef} do not produce prisma/schema.prisma.\n${stdout}${stderr}` +
        '\nGenerate the missing SQL with: npx prisma migrate diff --from-url <db> --to-schema-datamodel prisma/schema.prisma --script',
    );
  }
  const all = [...new Set(tolerated)];
  const names = all.filter(n => !n.includes('.'));
  const generated = all.filter(n => n.includes('.'));
  await assertHnswIndexes(query, names);
  await assertGeneratedColumns(query, generated);
  log(`Drift gate: tolerated ${all.length} object(s) the datamodel cannot express: ${all.join(', ')}`);
}

function prisma(root, args, databaseUrl) {
  return spawnSync(process.execPath, [path.join(root, 'node_modules/prisma/build/index.js'), ...args], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function recreateDatabase(url, database) {
  const adminUrl = new URL(url.href);
  adminUrl.pathname = '/postgres';
  const admin = new Pool({ connectionString: adminUrl.href, connectionTimeoutMillis: 5000, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${database}"`);
  } finally {
    await admin.end();
  }
}

async function check({ root, migrationsDir, baseRef, schemaPath, baseSchemaPath, connectionString, ctx }) {
  const log = ctx.log;
  if (!baseRef) throw new Error('check requires --base-ref <git ref> (e.g. origin/develop)');
  const { url, database } = assertDisposableUrl(connectionString);
  const relDir = path.relative(root, migrationsDir) || '.';

  // 1. Immutability: compared with the merge base, existing migration files may not change.
  const mergeBase = git(root, ['merge-base', baseRef, 'HEAD']).trim();
  const violations = immutabilityViolations(git(root, ['diff', '--name-status', '--no-renames', mergeBase, '--', relDir]));
  if (violations.length > 0) {
    throw new Error(`Existing migration files must not be modified, deleted or renamed:\n  - ${violations.join('\n  - ')}`);
  }
  log(`Immutability: ok (compared with ${baseRef} @ ${mergeBase.slice(0, 12)})`);

  // 1b. RLS, static layer: files added by the branch may not disable row level security.
  const added = rlsGate.addedSqlFiles(git(root, ['diff', '--name-status', '--no-renames', mergeBase, '--', relDir]));
  rlsGate.assertStaticClean(added.map(file => ({ file, sql: fs.readFileSync(path.join(root, file), 'utf8') })));
  log(`RLS gate (static): ok (${added.length} added SQL file(s))`);

  const folders = discover(migrationsDir);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'allye-migrate-check-'));
  try {
    // 2. Base schema into a fresh database.
    let basePrisma = baseSchemaPath;
    if (!basePrisma) {
      basePrisma = path.join(tmp, 'base.prisma');
      fs.writeFileSync(basePrisma, git(root, ['show', `${mergeBase}:prisma/schema.prisma`]));
    }
    await recreateDatabase(url, database);
    const pool = new Pool({ connectionString: url.href, connectionTimeoutMillis: 5000, max: 1 });
    const client = await pool.connect();
    try {
      const vector = await client.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'vector'`);
      if (vector.rowCount > 0) await client.query('CREATE EXTENSION IF NOT EXISTS vector');
      const push = prisma(root, ['db', 'push', '--schema', basePrisma, '--skip-generate'], url.href);
      if (push.status !== 0) throw new Error(`prisma db push of the base schema failed:\n${push.stdout}${push.stderr}`);
      log('Base schema pushed');

      // 3. Folders that already exist on the base ref are reflected in the base schema.
      const baseListing = git(root, ['ls-tree', '-d', '--name-only', `${mergeBase}:${relDir}`], { allowFailure: true }) || '';
      const baseIds = new Set(baseListing.split('\n').filter(Boolean));
      for (const folder of folders.filter(f => baseIds.has(f.id))) {
        await runner.markApplied(client, folders, folder.id, null, ctx);
      }
      if (baseIds.size > 0) log(`Marked ${baseIds.size} base migration folder(s) as applied`);

      // 4. Apply the branch's new migrations, then prove idempotency.
      const rlsQuery = async (sql, params) => (await client.query(sql, params)).rows;
      const tablesBefore = await rlsGate.snapshotTables(rlsQuery);
      const applied = await runner.apply(client, folders, 'all', ctx);
      log(`Applied ${applied.length} new migration file(s)`);
      rlsGate.assertRlsEnabled(tablesBefore, await rlsGate.snapshotTables(rlsQuery));
      log('RLS gate (dynamic): ok (every table created by the branch has row level security)');
      const second = await runner.apply(client, folders, 'all', ctx);
      if (second.length !== 0) throw new Error('Second apply was not a no-op');
      const { plan } = await runner.status(client, folders);
      if (plan.pending.length || plan.mismatched.length || plan.missing.length) throw new Error('status is not clean after apply');
    } finally {
      client.release();
      await pool.end();
    }

    // 5. Drift gate: the migrated database must equal prisma/schema.prisma.
    // The script mode lets known HNSW-only indexes (see KNOWN_HNSW_INDEXES) be tolerated narrowly.
    const diff = prisma(root, ['migrate', 'diff', '--from-url', url.href, '--to-schema-datamodel', schemaPath, '--script', '--exit-code'], url.href);
    const queryPool = new Pool({ connectionString: url.href, connectionTimeoutMillis: 5000, max: 1 });
    try {
      await evaluateDrift({
        status: diff.status,
        stdout: diff.stdout,
        stderr: diff.stderr,
        baseRef,
        query: async (sql, params) => (await queryPool.query(sql, params)).rows,
        log,
      });
    } finally {
      await queryPool.end();
    }
    log('Drift gate: ok (database matches prisma/schema.prisma)');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { KNOWN_GENERATED_COLUMNS, KNOWN_HNSW_INDEXES, assertGeneratedColumns, assertDisposableUrl, assertHnswIndexes, check, classifyDriftScript, evaluateDrift, immutabilityViolations };
