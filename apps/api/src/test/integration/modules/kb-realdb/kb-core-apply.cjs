"use strict";
/**
 * Applies, idempotently, the kb_core database objects that `prisma db push` cannot create, taken from the
 * migration files themselves (db/migrations/202610111900_kb_core): CHECK constraints, partial unique
 * indexes, the C collation of kb_pages.position, the generated kb_chunks.tsv column, the trigger functions
 * and triggers, the embedding state row, row level security and the revokes. Nothing is invented here: the
 * statements are parsed out of 00_kb_core.sql / 10_kb_core.post.sql (and the partial indexes of
 * 202610112000_kb_perf_indexes/00_kb_perf_indexes.sql) and each one runs only when the object it
 * creates is missing (catalog lookups by name), so a database built by the migration runner (everything
 * present) costs one catalog pass and changes nothing.
 *
 * Why not run the migration as is: on the CI database the tables already exist (prisma db push builds them
 * from schema.prisma), and 00_kb_core.sql starts with a drift guard that refuses to run when any kb_*
 * relation exists. A separate database would need every table the kb services read (projects, teams, users,
 * tenant_users, ...), i.e. the whole chain; applying only the missing objects to the one database that the
 * PrismaService already points at is the smallest thing that gives the suites the real constraints.
 *
 * Safety: refuses any database that is not the disposable loopback *_oauth_test one (same rule as the
 * OAuth and Projects suites). Concurrency: one transaction per apply under a pg advisory lock, so parallel
 * jest workers serialize and the second one finds nothing to do.
 *
 * Exports: applyKbCore(connectionString?) -> { present, changed, steps, error? }, verifyKbCore(connectionString?),
 * splitSql(text), kbCoreFiles(). Run as a script it prints one JSON line (the sync probe of the test helpers).
 */
const fs = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");

const ROOT = path.resolve(__dirname, "../../../../..");
const FOLDER = path.join(ROOT, "db", "migrations", "202610111900_kb_core");
const PERF_FOLDER = path.join(ROOT, "db", "migrations", "202610112000_kb_perf_indexes");
const TENANT_TSV_FOLDER = path.join(ROOT, "db", "migrations", "202610121200_kb_chunks_tenant_tsv");
const LOCK_NAME = "allye:kb-core-test-harness";
/** Optional (post file) statements that failed once in this process: warned about once, not planned again. */
const failedOptional = new Set();

function kbCoreFiles() {
  return {
    pre: path.join(FOLDER, "00_kb_core.sql"),
    post: path.join(FOLDER, "10_kb_core.post.sql"),
    verify: path.join(FOLDER, "verify.sql"),
    // 202610112000_kb_perf_indexes: partial performance indexes only (CREATE INDEX IF NOT EXISTS), same classification.
    perf: path.join(PERF_FOLDER, "00_kb_perf_indexes.sql"),
    perfVerify: path.join(PERF_FOLDER, "verify.sql"),
    // 202610121200_kb_chunks_tenant_tsv: btree_gin extension + composite GIN (tenant_id, tsv); optional like the HNSW index.
    tenantTsv: path.join(TENANT_TSV_FOLDER, "00_kb_chunks_tenant_tsv.sql"),
  };
}

/**
 * Splits SQL text into statements on top level semicolons, honouring line and block comments, single
 * quoted strings, double quoted identifiers and dollar quoted bodies. Comments are dropped.
 */
function splitSql(text) {
  const out = [];
  let cur = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    const two = text.slice(i, i + 2);
    if (two === "--") {
      while (i < n && text[i] !== "\n") i += 1;
      continue;
    }
    if (two === "/*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      cur += " ";
      continue;
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (text[j] === ch) {
          if (text[j + 1] === ch) {
            j += 2;
            continue;
          }
          break;
        }
        j += 1;
      }
      cur += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === "$") {
      const m = /^\$([A-Za-z_][A-Za-z_0-9]*)?\$/.exec(text.slice(i, i + 64));
      if (m) {
        const tag = m[0];
        const end = text.indexOf(tag, i + tag.length);
        if (end === -1) throw new Error("unterminated dollar quote in kb_core SQL");
        cur += text.slice(i, end + tag.length);
        i = end + tag.length;
        continue;
      }
    }
    if (ch === ";") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i += 1;
      continue;
    }
    cur += ch;
    i += 1;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Top level comma split of a parenthesised table body. */
function splitTopLevel(body) {
  const items = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < body.length && body[j] !== ch) j += 1;
      cur += body.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      items.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());
  return items;
}

function tableBody(statement) {
  const open = statement.indexOf("(");
  let depth = 0;
  for (let i = open; i < statement.length; i += 1) {
    const ch = statement[i];
    if (ch === "'" || ch === '"') {
      const j = statement.indexOf(ch, i + 1);
      i = j;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")") {
      depth -= 1;
      if (depth === 0) return statement.slice(open + 1, i);
    }
  }
  throw new Error("unbalanced CREATE TABLE in kb_core SQL");
}

const qi = (name) => `"${name.replace(/"/g, '""')}"`;

async function scalar(client, sql, params) {
  const res = await client.query(sql, params);
  return res.rows[0] ? Object.values(res.rows[0])[0] : null;
}

async function relationExists(client, name) {
  return (await scalar(client, `SELECT to_regclass($1) IS NOT NULL`, [`public.${qi(name)}`])) === true;
}

async function constraintExists(client, table, name) {
  return (
    (await scalar(
      client,
      `SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = to_regclass($2))`,
      [name, `public.${qi(table)}`],
    )) === true
  );
}

/** Builds the list of SQL statements still needed, in file order. Read only. */
async function plan(client) {
  const files = kbCoreFiles();
  const pre = splitSql(fs.readFileSync(files.pre, "utf8"));
  const post = splitSql(fs.readFileSync(files.post, "utf8"));
  const perf = splitSql(fs.readFileSync(files.perf, "utf8"));
  const steps = [];
  const forcedColumns = new Set(); // "table.column" whose indexes must be recreated
  let revoke = null;

  // Pass 1: tables (reconcile columns and CHECK constraints when the table exists).
  for (const statement of pre) {
    const t = /^CREATE TABLE public\."(\w+)"/.exec(statement);
    if (!t) continue;
    const table = t[1];
    if (!(await relationExists(client, table))) continue; // created whole by the file order below
    for (const item of splitTopLevel(tableBody(statement))) {
      const check = /^CONSTRAINT "(\w+)" CHECK/.exec(item);
      if (check) {
        if (!(await constraintExists(client, table, check[1]))) {
          steps.push({ label: `check ${table}.${check[1]}`, sql: `ALTER TABLE public.${qi(table)} ADD ${item}` });
        }
        continue;
      }
      const column = /^"(\w+)"\s+(.*)$/s.exec(item);
      if (!column) continue;
      const [, name, rest] = column;
      if (/COLLATE "C"/.test(rest)) {
        const coll = await scalar(
          client,
          `SELECT c.collname FROM pg_attribute a JOIN pg_collation c ON c.oid = a.attcollation
            WHERE a.attrelid = to_regclass($1) AND a.attname = $2 AND NOT a.attisdropped`,
          [`public.${qi(table)}`, name],
        );
        if (coll !== "C") {
          const type = /^(.*?COLLATE "C")/s.exec(rest)[1];
          steps.push({
            label: `collation ${table}.${name}`,
            sql: `ALTER TABLE public.${qi(table)} ALTER COLUMN ${qi(name)} TYPE ${type}`,
          });
        }
      }
      if (/GENERATED ALWAYS/.test(rest)) {
        const generated = await scalar(
          client,
          `SELECT is_generated FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
          [table, name],
        );
        if (generated !== "ALWAYS") {
          steps.push({ label: `generated ${table}.${name}`, sql: `ALTER TABLE public.${qi(table)} DROP COLUMN ${qi(name)}` });
          steps.push({ label: `generated ${table}.${name} (add)`, sql: `ALTER TABLE public.${qi(table)} ADD COLUMN ${item}` });
          forcedColumns.add(`${table}.${name}`);
        }
      }
    }
  }

  // Pass 2: everything else, in file order.
  const all = [
    ...pre.map((sql) => ({ sql, post: false })),
    ...post.map((sql) => ({ sql, post: true })),
    ...perf.map((sql) => ({ sql, post: false })),
  ];
  for (const { sql: statement, post: isPost } of all) {
    let m;
    if (/^DO\s+\$/.test(statement)) {
      if (/drift guard/.test(statement)) continue;
      revoke = statement; // the grants block, run last when anything changed
      continue;
    }
    if ((m = /^CREATE TYPE public\."(\w+)"/.exec(statement))) {
      const exists = await scalar(
        client,
        `SELECT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typname = $1)`,
        [m[1]],
      );
      if (!exists) steps.push({ label: `type ${m[1]}`, sql: statement });
      continue;
    }
    if ((m = /^CREATE TABLE public\."(\w+)"/.exec(statement))) {
      if (!(await relationExists(client, m[1]))) steps.push({ label: `table ${m[1]}`, sql: statement });
      continue;
    }
    if ((m = /^CREATE (UNIQUE )?INDEX (?:IF NOT EXISTS )?"(\w+)" ON public\."(\w+)"/.exec(statement))) {
      const [, unique, name, table] = m;
      const forced = [...forcedColumns].some((key) => key.startsWith(`${table}.`) && statement.includes(`"${key.split(".")[1]}"`));
      if (isPost && failedOptional.has(name)) continue;
      if (forced || !(await relationExists(client, name))) {
        const sql = statement.replace(/^CREATE (UNIQUE )?INDEX (?:IF NOT EXISTS )?/, `CREATE ${unique || ""}INDEX IF NOT EXISTS `);
        steps.push({ label: `index ${name}`, sql, optional: isPost });
      }
      continue;
    }
    if ((m = /^ALTER TABLE public\."(\w+)" ADD CONSTRAINT "(\w+)"/.exec(statement))) {
      if (!(await constraintExists(client, m[1], m[2]))) steps.push({ label: `constraint ${m[2]}`, sql: statement });
      continue;
    }
    if (/^CREATE OR REPLACE FUNCTION/.test(statement)) {
      const name = /FUNCTION public\.(\w+)/.exec(statement)[1];
      steps.push({ label: `function ${name}`, sql: statement, functionOnly: true });
      continue;
    }
    if ((m = /^CREATE TRIGGER (\w+) .* ON public\."(\w+)"/s.exec(statement))) {
      const exists = await scalar(
        client,
        `SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = $1 AND tgrelid = to_regclass($2) AND NOT tgisinternal)`,
        [m[1], `public.${qi(m[2])}`],
      );
      if (!exists) steps.push({ label: `trigger ${m[1]}`, sql: statement });
      continue;
    }
    if (/^INSERT INTO public\."kb_embedding_state"/.test(statement)) {
      const has = (await relationExists(client, "kb_embedding_state"))
        ? await scalar(client, `SELECT EXISTS (SELECT 1 FROM public.kb_embedding_state WHERE id = 1)`)
        : false;
      if (!has) steps.push({ label: "kb_embedding_state row", sql: statement });
      continue;
    }
    if ((m = /^ALTER TABLE public\."(\w+)" ENABLE ROW LEVEL SECURITY/.exec(statement))) {
      const enabled = await scalar(
        client,
        `SELECT coalesce((SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass($1)), false)`,
        [`public.${qi(m[1])}`],
      );
      if (!enabled) steps.push({ label: `rls ${m[1]}`, sql: statement });
      continue;
    }
    throw new Error(`kb_core harness: unclassified statement: ${statement.slice(0, 120)}`);
  }

  // 202610121200_kb_chunks_tenant_tsv: the two statements of the file that matter on a db push database
  // (the guard and the invalid-leftover DO blocks are the runner's concern). CONCURRENTLY cannot run in
  // the harness transaction; the plain statement is the same index. Optional: skipped when btree_gin is
  // not available on the disposable server.
  for (const statement of splitSql(fs.readFileSync(files.tenantTsv, "utf8"))) {
    if (/^CREATE EXTENSION IF NOT EXISTS btree_gin$/i.test(statement)) {
      // The label is what applyOnce stores in failedOptional when the optional step fails.
      if (failedOptional.has("extension btree_gin")) continue;
      const installed = await scalar(client, `SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'btree_gin')`);
      if (!installed) steps.push({ label: "extension btree_gin", sql: statement, optional: true });
      continue;
    }
    // Same index, same partial predicate (WHERE "tenant_id" IS NOT NULL) as the file; only CONCURRENTLY is dropped.
    const m = /^CREATE INDEX CONCURRENTLY IF NOT EXISTS "(\w+)" ON public\."(\w+)"/.exec(statement);
    if (m) {
      if (failedOptional.has(m[1]) || failedOptional.has("extension btree_gin")) continue;
      if (!(await relationExists(client, m[1]))) {
        steps.push({ label: `index ${m[1]}`, sql: statement.replace(" CONCURRENTLY", ""), optional: true });
      }
    }
  }

  // Function bodies are idempotent (OR REPLACE) but pointless to re-run when nothing else is missing:
  // keep them only when some object that needs them is being created, or when a function is missing.
  const missingFunctions = [];
  for (const step of steps.filter((s) => s.functionOnly)) {
    const name = step.label.slice("function ".length);
    const exists = await scalar(
      client,
      `SELECT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = $1)`,
      [name],
    );
    if (!exists) missingFunctions.push(step.label);
  }
  const real = steps.filter((s) => !s.functionOnly);
  const needsFunctions = real.length > 0 || missingFunctions.length > 0;
  const finalSteps = steps.filter((s) => !s.functionOnly || needsFunctions);
  if (finalSteps.length > 0 && revoke) finalSteps.push({ label: "revoke anon/authenticated/PUBLIC", sql: revoke });
  return finalSteps;
}

async function runVerify(client) {
  const files = kbCoreFiles();
  await client.query("SAVEPOINT kb_core_verify");
  try {
    await client.query(fs.readFileSync(files.verify, "utf8"));
    await client.query(fs.readFileSync(files.perfVerify, "utf8"));
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT kb_core_verify");
  }
}

function connectionString(explicit) {
  if (explicit) return explicit;
  const { testDatabaseUrl } = require("../../../../../scripts/oauth-v2/fixtures.cjs");
  return testDatabaseUrl();
}

async function withClient(explicit, fn) {
  const client = new Client({ connectionString: connectionString(explicit), connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function applyOnce(client) {
  const missing = await plan(client);
  if (missing.length === 0) return { present: true, changed: 0, steps: [] };
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '30s'");
    await client.query("SET LOCAL statement_timeout = '120s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [LOCK_NAME]);
    const steps = await plan(client); // re-plan under the lock: another worker may have applied it
    const done = [];
    for (const step of steps) {
      if (step.optional) {
        await client.query("SAVEPOINT kb_core_optional");
        try {
          await client.query(step.sql);
          done.push(step.label);
        } catch (error) {
          await client.query("ROLLBACK TO SAVEPOINT kb_core_optional");
          failedOptional.add(step.label.replace(/^index /, ""));
          // SQLSTATE only (no connection details): the HNSW index is optional for the suites
          console.warn(`kb_core harness: optional step "${step.label}" skipped (SQLSTATE ${(error && error.code) || "unknown"})`);
        }
        continue;
      }
      await client.query(step.sql);
      done.push(step.label);
    }
    if (steps.length > 0) await runVerify(client);
    await client.query("COMMIT");
    return { present: true, changed: done.length, steps: done };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/** Applies the missing kb_core objects; never throws: `{ present: false, error }` on failure. */
async function applyKbCore(explicit) {
  let lastError = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await withClient(explicit, applyOnce);
    } catch (error) {
      lastError = error && error.message ? String(error.message) : String(error);
      const code = error && error.code;
      if (code !== "40P01" && code !== "55P03" && code !== "40001") break; // only deadlocks / lock timeouts retry
      await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
    }
  }
  return { present: false, changed: 0, steps: [], error: lastError };
}

/** Runs verify.sql in a rolled back transaction; resolves to null when it passes, else the message. */
async function verifyKbCore(explicit) {
  try {
    await withClient(explicit, async (client) => {
      await client.query("BEGIN");
      try {
        await runVerify(client);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
      }
    });
    return null;
  } catch (error) {
    return error && error.message ? String(error.message) : String(error);
  }
}

module.exports = { applyKbCore, verifyKbCore, splitSql, kbCoreFiles, LOCK_NAME };

if (require.main === module) {
  applyKbCore().then((result) => {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  });
}
