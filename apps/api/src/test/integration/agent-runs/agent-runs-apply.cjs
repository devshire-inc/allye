"use strict";
/**
 * ALY-201.1: applies, idempotently, what `prisma db push` cannot create for agent_runs, agent_subagents and agent_run_events
 * on the disposable CI database: the named CHECKs, row level security and the anon/authenticated revokes.
 * ALY-257.1: also applies the same for db/migrations/202610281200_live_timeline: the widened agent_run_events_kind_check
 * ('task', dropped and re-added NOT VALID then VALIDATEd, replacing the narrow one of the first folder) and the CHECKs of
 * the new agent_subagents columns. The folders are applied in order in one transaction.
 * ALY-262.2: also applies db/migrations/202610291200_live_fixes: the named CHECKs of the new agent_subagents and agent_runs columns
 * (columns and the new unique index are db push's job).
 * ALY-262.7: also applies the post files of that folder (`NN_*.post.sql`, the contract step that drops the old
 * agent_subagents_run_id_client_agent_id_key): only `DROP INDEX IF EXISTS` is known, run when the index still exists, so a
 * database built by an older schema converges to the final state of `prisma db push`; parsePost(text) classifies them.
 * ALY-268.1: also applies db/migrations/202610301200_live_requests: the named CHECKs of the three new tables, RLS and the
 * anon/authenticated revokes (same mechanism as the first folder), plus what only a SQL file can express: the audit guard
 * function and its three triggers, the SECURITY DEFINER retention function live_requests_retention_delete_run(text) and the
 * revokes of EXECUTE on both functions and of DELETE/TRUNCATE on live_request_audit. Functions and triggers are
 * CREATE OR REPLACE / DROP+CREATE, applied only when absent, so a second apply changes nothing.
 * ALY-289.1: also applies db/migrations/202611031701_live_request_options: the named CHECKs of the new live_requests and
 * live_request_audit columns (columns are db push's job), same forms as the live_fixes folder.
 * Every statement comes from the migration itself (db/migrations/<MIGRATION>/00_schema.sql); nothing is
 * invented here. Tables, columns, indexes and foreign keys are db push's job: when one is missing the result is
 * `present: false` (fail closed), and a statement of the file this helper does not know throws. The backfill INSERT of
 * the second folder is parsed but not run (a fresh test database has no open runs); backfillSql() hands it to a test.
 *
 * Safety: connects only to testDatabaseUrl() (loopback *_oauth_test, DATABASE_URL === OAUTH_DATABASE_URL),
 * never at require time. One transaction per apply under a pg advisory lock; verify.sql runs in a rolled
 * back savepoint before COMMIT. A second apply finds nothing to do (changed: 0).
 *
 * Exports: applyAgentRuns(), verifyAgentRuns(), parseSchema(text), migrationFiles() (first folder), migrationFilesFor(id),
 * backfillSql(), balanced(), MIGRATION, LIVE_TIMELINE, MIGRATIONS.
 */
const fs = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");
const { splitSql } = require("../modules/kb-realdb/kb-core-apply.cjs");

const ROOT = path.resolve(__dirname, "../../../..");
const MIGRATION = "202610230412_agent_runs";
const LIVE_TIMELINE = "202610281200_live_timeline";
const LIVE_FIXES = "202610291200_live_fixes";
const LIVE_REQUESTS = "202610301200_live_requests";
const LIVE_REQUEST_OPTIONS = "202611031701_live_request_options";
const MIGRATIONS = [MIGRATION, LIVE_TIMELINE, LIVE_FIXES, LIVE_REQUESTS, LIVE_REQUEST_OPTIONS];
const LOCK_NAME = "allye:agent-runs-test-harness";

function migrationFilesFor(id) {
  const folder = path.join(ROOT, "db", "migrations", id);
  return {
    schema: path.join(folder, "00_schema.sql"),
    verify: path.join(folder, "verify.sql"),
    down: path.join(folder, "down.sql"),
    readme: path.join(folder, "README.md"),
    posts: fs.existsSync(folder) ? fs.readdirSync(folder).filter((f) => /\.post\.sql$/.test(f)).sort().map((f) => path.join(folder, f)) : [],
  };
}

/** Names of the indexes that any later post file of MIGRATIONS drops (so a database built by `prisma db push` rightly lacks them). */
function droppedIndexes() {
  const out = new Set();
  for (const id of MIGRATIONS) {
    for (const file of migrationFilesFor(id).posts) for (const name of parsePost(fs.readFileSync(file, "utf8")).dropIndexes) out.add(name);
  }
  return out;
}

/** Classifies the statements of a `*.post.sql` file: precondition DO blocks are skipped, only DROP INDEX IF EXISTS is known. */
function parsePost(text) {
  const out = { dropIndexes: [] };
  for (const statement of splitSql(text)) {
    let m;
    if (/^DO\s+\$/.test(statement)) {
      if (!/precondition/.test(statement)) throw new Error(`agent_runs harness: unclassified DO block in a post file: ${statement.slice(0, 120)}`);
      continue;
    }
    if ((m = /^DROP INDEX IF EXISTS public\."(\w+)"$/.exec(statement))) {
      out.dropIndexes.push(m[1]);
      continue;
    }
    throw new Error(`agent_runs harness: unclassified post statement: ${statement.slice(0, 120)}`);
  }
  return out;
}

function migrationFiles() {
  return migrationFilesFor(MIGRATION);
}

/** The backfill INSERT of the live_timeline folder (AC-15), for a test that needs it on a database with open runs. */
function backfillSql() {
  return parseSchema(fs.readFileSync(migrationFilesFor(LIVE_TIMELINE).schema, "utf8")).backfill;
}

/** The parenthesised expression that starts at `open` (quotes honoured). */
function balanced(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      const close = text.indexOf(ch, i + 1);
      if (close < 0) throw new Error("agent_runs harness: unterminated quote in CHECK expression");
      i = close;
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")" && --depth === 0) return text.slice(open, i + 1);
  }
  throw new Error("agent_runs harness: unbalanced CHECK expression");
}

/** Classifies every statement of 00_schema.sql; throws on one it does not know. */
function parseSchema(text) {
  const out = {
    tables: [], columns: [], checks: [], indexes: [], partialIndexes: [], foreignKeys: [], rls: [], revoke: null, backfill: null,
    functions: [], functionRevokes: [], triggers: [], tableRevokes: [], serviceRevoke: null,
  };
  const dropped = new Set();
  const added = new Set();
  for (const statement of splitSql(text)) {
    let m;
    if (/^DO\s+\$/.test(statement)) {
      if (/service_role/.test(statement)) out.serviceRevoke = statement;
      else if (/REVOKE ALL/.test(statement)) out.revoke = statement;
      else if (!/precondition|drift guard/.test(statement)) throw new Error(`agent_runs harness: unclassified DO block: ${statement.slice(0, 120)}`);
      continue;
    }
    if ((m = /^CREATE OR REPLACE FUNCTION public\.(\w+)\(([^)]*)\)/.exec(statement))) {
      const types = m[2].split(",").map((a) => a.trim().split(/\s+/).pop()).filter(Boolean);
      out.functions.push({ name: m[1], signature: `public.${m[1]}(${types.join(",")})`, sql: statement });
      continue;
    }
    if ((m = /^CREATE TRIGGER "(\w+)" BEFORE (?:UPDATE|DELETE|TRUNCATE) ON public\."(\w+)"/.exec(statement))) {
      out.triggers.push({ name: m[1], table: m[2], sql: statement });
      continue;
    }
    if ((m = /^REVOKE ALL ON FUNCTION (public\.\w+\([\w,\s]*\)) FROM PUBLIC$/.exec(statement))) {
      out.functionRevokes.push({ signature: m[1].replace(/\s+/g, ""), sql: statement });
      continue;
    }
    if ((m = /^REVOKE DELETE, TRUNCATE ON TABLE public\."(\w+)" FROM PUBLIC$/.exec(statement))) {
      out.tableRevokes.push({ table: m[1], sql: statement });
      continue;
    }
    if ((m = /^CREATE TABLE public\."(\w+)"/.exec(statement))) {
      const table = m[1];
      out.tables.push(table);
      for (const c of statement.matchAll(/CONSTRAINT "(\w+)" CHECK\s*\(/g)) {
        const expr = balanced(statement, c.index + c[0].length - 1);
        out.checks.push({ table, name: c[1], replaces: false, literals: [], sql: `ALTER TABLE public."${table}" ADD CONSTRAINT "${c[1]}" CHECK ${expr}` });
      }
      continue;
    }
    // a partial index cannot be modelled by Prisma, so `prisma db push` never creates it: the harness does
    if ((m = /^CREATE INDEX "(\w+)" ON public\."\w+"\([^)]*\)\s+WHERE\s/.exec(statement))) {
      out.partialIndexes.push({ name: m[1], sql: statement });
      continue;
    }
    if ((m = /^CREATE (?:UNIQUE )?INDEX "(\w+)" ON public\."\w+"/.exec(statement))) {
      out.indexes.push(m[1]);
      continue;
    }
    if ((m = /^ALTER TABLE public\."(\w+)"\s+ADD COLUMN\s/.exec(statement))) {
      const columns = [...statement.matchAll(/ADD COLUMN "(\w+)"/g)].map((c) => c[1]);
      if (columns.length !== statement.split("ADD COLUMN").length - 1) throw new Error(`agent_runs harness: unclassified statement: ${statement.slice(0, 120)}`);
      for (const column of columns) out.columns.push({ table: m[1], column });
      continue;
    }
    if ((m = /^ALTER TABLE public\."(\w+)" DROP CONSTRAINT (?:IF EXISTS )?"(\w+)"$/.exec(statement))) {
      dropped.add(`${m[1]}.${m[2]}`);
      continue;
    }
    if ((m = /^ALTER TABLE public\."(\w+)" ADD CONSTRAINT "(\w+)" CHECK\s*\(/.exec(statement))) {
      const [, table, name] = m;
      const expr = balanced(statement, m[0].length - 1);
      if (!/^\s*NOT VALID$/.test(statement.slice(m[0].length - 1 + expr.length))) {
        throw new Error(`agent_runs harness: unclassified statement: ${statement.slice(0, 120)}`);
      }
      added.add(`${table}.${name}`);
      const replaces = dropped.has(`${table}.${name}`);
      const add = `ALTER TABLE public."${table}" ADD CONSTRAINT "${name}" CHECK ${expr} NOT VALID`;
      const validate = `ALTER TABLE public."${table}" VALIDATE CONSTRAINT "${name}"`;
      out.checks.push({
        table,
        name,
        replaces,
        literals: [...expr.matchAll(/'([^']+)'/g)].map((l) => l[1]),
        sql: `${replaces ? `ALTER TABLE public."${table}" DROP CONSTRAINT IF EXISTS "${name}"; ` : ""}${add}; ${validate}`,
      });
      continue;
    }
    if ((m = /^ALTER TABLE public\."(\w+)" VALIDATE CONSTRAINT "(\w+)"$/.exec(statement))) {
      if (!added.has(`${m[1]}.${m[2]}`)) throw new Error(`agent_runs harness: VALIDATE of an unknown constraint: ${m[2]}`);
      continue;
    }
    if (/^INSERT INTO public\."agent_run_specs"/.test(statement)) {
      out.backfill = statement;
      continue;
    }
    if ((m = /^ALTER TABLE public\."\w+" ADD CONSTRAINT "(\w+)" FOREIGN KEY/.exec(statement))) {
      out.foreignKeys.push(m[1]);
      continue;
    }
    if ((m = /^ALTER TABLE public\."(\w+)" ENABLE ROW LEVEL SECURITY$/.exec(statement))) {
      out.rls.push(m[1]);
      continue;
    }
    throw new Error(`agent_runs harness: unclassified statement: ${statement.slice(0, 120)}`);
  }
  return out;
}

async function bool(client, sql, params) {
  const res = await client.query(sql, params);
  return Object.values(res.rows[0])[0] === true;
}

/** Read only: `{ missing }` (db push objects absent) and `steps` (statements still needed). */
async function plan(client, id) {
  const parsed = parseSchema(fs.readFileSync(migrationFilesFor(id).schema, "utf8"));
  const missing = [];
  for (const { table, column } of parsed.columns) {
    if (!(await bool(client, "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2)", [table, column]))) {
      missing.push(`${table}.${column}`);
    }
  }
  const gone = droppedIndexes();
  for (const name of [...parsed.tables, ...parsed.indexes]) {
    if (gone.has(name)) continue;
    if (!(await bool(client, "SELECT to_regclass($1) IS NOT NULL", [`public."${name}"`]))) missing.push(name);
  }
  for (const name of parsed.foreignKeys) {
    if (!(await bool(client, "SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = $1 AND contype = 'f')", [name]))) missing.push(name);
  }
  if (missing.length > 0) return { missing, steps: [] };
  const steps = [];
  for (const index of parsed.partialIndexes) {
    if (!(await bool(client, "SELECT to_regclass($1) IS NOT NULL", [`public."${index.name}"`]))) steps.push({ label: `index ${index.name}`, sql: index.sql });
  }
  for (const check of parsed.checks) {
    const res = await client.query(
      "SELECT convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1 AND conrelid = to_regclass($2) AND contype = 'c'",
      [check.name, `public."${check.table}"`],
    );
    const row = res.rows[0];
    // a replacing (widened) CHECK is current only when validated and its definition holds every literal of the new one
    const current = row && (!check.replaces || (row.convalidated && check.literals.every((l) => row.def.includes(`'${l}'`))));
    if (!current) steps.push({ label: `check ${check.name}`, sql: check.sql });
  }
  // functions first (a trigger needs its function), each revoked from PUBLIC right after it is created
  for (const fn of parsed.functions) {
    if (!(await bool(client, "SELECT to_regprocedure($1) IS NOT NULL", [fn.signature]))) {
      steps.push({ label: `function ${fn.name}`, sql: fn.sql });
    }
  }
  const createdFunctions = new Set(steps.filter((s) => s.label.startsWith("function ")).map((s) => s.label.slice(9)));
  for (const revoke of parsed.functionRevokes) {
    const name = /^public\.(\w+)\(/.exec(revoke.signature)[1];
    const exposed = createdFunctions.has(name) || (await bool(client, "SELECT has_function_privilege('public', $1, 'EXECUTE')", [revoke.signature]));
    if (exposed) steps.push({ label: `revoke execute ${name}`, sql: revoke.sql });
  }
  for (const trigger of parsed.triggers) {
    const exists = await bool(
      client,
      "SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = $1 AND tgrelid = to_regclass($2) AND tgenabled = 'O')",
      [trigger.name, `public."${trigger.table}"`],
    );
    if (!exists) steps.push({ label: `trigger ${trigger.name}`, sql: `DROP TRIGGER IF EXISTS "${trigger.name}" ON public."${trigger.table}"; ${trigger.sql}` });
  }
  for (const revoke of parsed.tableRevokes) {
    const granted = await bool(
      client,
      `SELECT EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
         WHERE c.oid = to_regclass($1) AND a.grantee = 0 AND a.privilege_type IN ('DELETE', 'TRUNCATE'))`,
      [`public."${revoke.table}"`],
    );
    if (granted) steps.push({ label: `revoke public ${revoke.table}`, sql: revoke.sql });
  }
  if (parsed.serviceRevoke) {
    const held = await bool(
      client,
      `SELECT EXISTS (SELECT 1 FROM pg_roles r
         WHERE r.rolname = 'service_role'
           AND ((to_regclass('public.live_request_audit') IS NOT NULL
                 AND has_table_privilege(r.oid, 'public.live_request_audit', 'DELETE, TRUNCATE'))
                OR (to_regprocedure('public.live_requests_retention_delete_run(text)') IS NOT NULL
                    AND has_function_privilege(r.oid, 'public.live_requests_retention_delete_run(text)', 'EXECUTE'))))`,
    );
    // ALY-268.10: a service_role that exists before the first apply must not fail the probe: the function (created by an earlier
    // step of this same apply) is not there yet at plan time, and its REVOKE statement is part of the file's step anyway.
    const functionPending = !(await bool(client, "SELECT to_regprocedure('public.live_requests_retention_delete_run(text)') IS NOT NULL"));
    if (held || functionPending) steps.push({ label: "revoke service_role", sql: parsed.serviceRevoke });
  }
  for (const file of migrationFilesFor(id).posts) {
    for (const name of parsePost(fs.readFileSync(file, "utf8")).dropIndexes) {
      if (await bool(client, "SELECT to_regclass($1) IS NOT NULL", [`public."${name}"`])) {
        steps.push({ label: `drop index ${name}`, sql: `DROP INDEX IF EXISTS public."${name}"` });
      }
    }
  }
  for (const table of parsed.rls) {
    if (!(await bool(client, "SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass($1)", [`public."${table}"`]))) {
      steps.push({ label: `rls ${table}`, sql: `ALTER TABLE public."${table}" ENABLE ROW LEVEL SECURITY` });
    }
  }
  if (parsed.revoke) {
    const granted = await bool(
      client,
      `SELECT EXISTS (SELECT 1 FROM pg_roles r CROSS JOIN unnest($1::text[]) AS t(name)
         WHERE r.rolname IN ('anon', 'authenticated')
           AND (has_table_privilege(r.oid, format('public.%I', t.name), 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
                OR has_any_column_privilege(r.oid, format('public.%I', t.name), 'SELECT, INSERT, UPDATE, REFERENCES')))`,
      [parsed.tables],
    );
    if (granted) steps.push({ label: "revoke anon/authenticated", sql: parsed.revoke });
  }
  return { missing, steps };
}

async function runVerify(client) {
  await client.query("SAVEPOINT agent_runs_verify");
  try {
    // an index that a post file drops is recreated inside this rolled-back savepoint, so the verify of the folder that
    // created it (written before the post file existed) still sees its pre-phase shape; partial on segment 0 so rows of
    // later segments (which the old key would refuse) never fail the recreation
    for (const id of MIGRATIONS) {
      const schema = fs.readFileSync(migrationFilesFor(id).schema, "utf8");
      for (const name of droppedIndexes()) {
        const m = new RegExp(`CREATE UNIQUE INDEX "${name}" ON public\\."\\w+"\\([^)]*\\)`).exec(schema);
        if (m) await client.query(`${m[0].replace("CREATE UNIQUE INDEX", "CREATE UNIQUE INDEX IF NOT EXISTS")} WHERE "segment" = 0`);
      }
    }
    for (const id of MIGRATIONS) await client.query(fs.readFileSync(migrationFilesFor(id).verify, "utf8"));
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT agent_runs_verify");
  }
}

async function withClient(fn) {
  const { testDatabaseUrl } = require("../../../../scripts/oauth-v2/fixtures.cjs");
  const client = new Client({ connectionString: testDatabaseUrl(), connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function applyOnce(client) {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '30s'");
    await client.query("SET LOCAL statement_timeout = '120s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [LOCK_NAME]);
    const missing = [];
    const steps = [];
    for (const id of MIGRATIONS) {
      const planned = await plan(client, id);
      missing.push(...planned.missing);
      steps.push(...planned.steps);
    }
    if (missing.length > 0) {
      await client.query("ROLLBACK");
      return { present: false, changed: 0, steps: [], error: `missing objects (prisma db push): ${missing.join(", ")}` };
    }
    for (const step of steps) await client.query(step.sql);
    if (steps.length > 0) await runVerify(client);
    await client.query("COMMIT");
    return { present: true, changed: steps.length, steps: steps.map((s) => s.label) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/** Never throws: `{ present: false, error }` on failure. */
async function applyAgentRuns() {
  try {
    return await withClient(applyOnce);
  } catch (error) {
    return { present: false, changed: 0, steps: [], error: error && error.message ? String(error.message) : String(error) };
  }
}

/** Runs verify.sql in a rolled back transaction; null when it passes, else the message. */
async function verifyAgentRuns() {
  try {
    await withClient(async (client) => {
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

module.exports = { applyAgentRuns, verifyAgentRuns, parseSchema, parsePost, migrationFiles, migrationFilesFor, backfillSql, balanced, MIGRATION, LIVE_TIMELINE, LIVE_FIXES, LIVE_REQUESTS, LIVE_REQUEST_OPTIONS, MIGRATIONS };
