"use strict";
/**
 * ALY-193.1: applies, idempotently, what `prisma db push` cannot create for hook_pairings / hook_credentials
 * on the disposable CI database: the named CHECKs, row level security and the anon/authenticated revokes.
 * Every statement comes from the migration itself (db/migrations/<MIGRATION>/00_schema.sql); nothing is
 * invented here. Tables, indexes and foreign keys are db push's job: when one is missing the result is
 * `present: false` (fail closed), and a statement of the file this helper does not know throws.
 *
 * ALY-351: the two client kind rules end at the wide ones of db/migrations/<KINDS_MIGRATION>/00_schema.sql, whether
 * the database has no rule, the narrow or the wide one (decided by the text of the rule, not by its name).
 *
 * Safety: connects only to testDatabaseUrl() (loopback *_oauth_test, DATABASE_URL === OAUTH_DATABASE_URL),
 * never at require time. One transaction per apply under a pg advisory lock; verify.sql runs in a rolled
 * back savepoint before COMMIT (of both folders). A second apply finds nothing to do (changed: 0).
 *
 * Exports: applyHookCredentials(), applyInTransaction(client), verifyHookCredentials(), parseSchema(text), migrationFiles(), MIGRATION.
 */
const fs = require("node:fs");
const path = require("node:path");
const { Client } = require("pg");
const { splitSql } = require("../modules/kb-realdb/kb-core-apply.cjs");

const ROOT = path.resolve(__dirname, "../../../..");
const MIGRATION = "202610222341_hook_credentials";
const FOLDER = path.join(ROOT, "db", "migrations", MIGRATION);
const KINDS_MIGRATION = "202612291800_hook_client_kinds";
const KINDS_FOLDER = path.join(ROOT, "db", "migrations", KINDS_MIGRATION);
/** pg_get_constraintdef of the client kind rule before and after KINDS_MIGRATION. */
const NARROW_KINDS = "CHECK (((client_kind)::text = 'claude-code'::text))";
const WIDE_KINDS =
  "CHECK (((client_kind)::text = ANY ((ARRAY['claude-code'::character varying, 'codex'::character varying, 'opencode'::character varying])::text[])))";
const LOCK_NAME = "allye:hook-credentials-test-harness";

function migrationFiles() {
  return {
    schema: path.join(FOLDER, "00_schema.sql"),
    verify: path.join(FOLDER, "verify.sql"),
    down: path.join(FOLDER, "down.sql"),
    readme: path.join(FOLDER, "README.md"),
  };
}

/** The parenthesised expression that starts at `open` (quotes honoured). */
function balanced(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      i = text.indexOf(ch, i + 1);
      continue;
    }
    if (ch === "(") depth += 1;
    if (ch === ")" && --depth === 0) return text.slice(open, i + 1);
  }
  throw new Error("hook_credentials harness: unbalanced CHECK expression");
}

/** Classifies every statement of 00_schema.sql; throws on one it does not know. */
function parseSchema(text) {
  const out = { tables: [], checks: [], indexes: [], foreignKeys: [], rls: [], revoke: null };
  for (const statement of splitSql(text)) {
    let m;
    if (/^DO\s+\$/.test(statement)) {
      if (/REVOKE ALL/.test(statement)) out.revoke = statement;
      else if (!/precondition|drift guard/.test(statement)) throw new Error(`hook_credentials harness: unclassified DO block: ${statement.slice(0, 120)}`);
      continue;
    }
    if ((m = /^CREATE TABLE public\."(\w+)"/.exec(statement))) {
      const table = m[1];
      out.tables.push(table);
      for (const c of statement.matchAll(/CONSTRAINT "(\w+)" CHECK\s*\(/g)) {
        const expr = balanced(statement, c.index + c[0].length - 1);
        out.checks.push({ table, name: c[1], sql: `ALTER TABLE public."${table}" ADD CONSTRAINT "${c[1]}" CHECK ${expr}` });
      }
      continue;
    }
    if ((m = /^CREATE (?:UNIQUE )?INDEX "(\w+)" ON public\."\w+"/.exec(statement))) {
      out.indexes.push(m[1]);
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
    throw new Error(`hook_credentials harness: unclassified statement: ${statement.slice(0, 120)}`);
  }
  return out;
}

/** The client kind rules of KINDS_MIGRATION: `{ table, name, drop, add }`; throws on a statement it does not know. */
function parseKinds(text) {
  const rules = new Map();
  for (const statement of splitSql(text)) {
    if (/^LOCK TABLE /.test(statement) || (/^DO\s+\$/.test(statement) && /precondition/.test(statement))) continue;
    const m = /^ALTER TABLE public\."(\w+)" (DROP|ADD|VALIDATE) CONSTRAINT "(\w+)"/.exec(statement);
    if (!m) throw new Error(`hook_credentials harness: unclassified statement: ${statement.slice(0, 120)}`);
    const rule = rules.get(m[3]) ?? { table: m[1], name: m[3], drop: [], add: [] };
    rule[m[2] === "DROP" ? "drop" : "add"].push(statement);
    rules.set(m[3], rule);
  }
  return [...rules.values()];
}

/** The steps that end every client kind rule at the validated wide one; a rule with another text throws. */
async function planKinds(client) {
  const steps = [];
  for (const rule of parseKinds(fs.readFileSync(path.join(KINDS_FOLDER, "00_schema.sql"), "utf8"))) {
    const { rows } = await client.query(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1 AND conrelid = to_regclass($2) AND contype = 'c'",
      [rule.name, `public."${rule.table}"`],
    );
    const def = rows[0]?.def;
    if (def === WIDE_KINDS) continue;
    if (def !== undefined && ![NARROW_KINDS, WIDE_KINDS].includes(def.replace(/ NOT VALID$/, ""))) {
      throw new Error(`hook_credentials harness: unexpected rule ${rule.name}: ${def}`);
    }
    steps.push({ label: `check ${rule.name}`, sql: [...(def === undefined ? [] : rule.drop), ...rule.add].join(";\n") });
  }
  return steps;
}

async function bool(client, sql, params) {
  const res = await client.query(sql, params);
  return Object.values(res.rows[0])[0] === true;
}

/** Read only: `{ missing }` (db push objects absent) and `steps` (statements still needed). */
async function plan(client) {
  const parsed = parseSchema(fs.readFileSync(migrationFiles().schema, "utf8"));
  const missing = [];
  for (const name of [...parsed.tables, ...parsed.indexes]) {
    if (!(await bool(client, "SELECT to_regclass($1) IS NOT NULL", [`public."${name}"`]))) missing.push(name);
  }
  for (const name of parsed.foreignKeys) {
    if (!(await bool(client, "SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = $1 AND contype = 'f')", [name]))) missing.push(name);
  }
  if (missing.length > 0) return { missing, steps: [] };
  const steps = await planKinds(client);
  for (const check of parsed.checks) {
    if (check.name.endsWith("_client_kind_check")) continue; // planKinds
    const exists = await bool(
      client,
      "SELECT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = $1 AND conrelid = to_regclass($2) AND contype = 'c')",
      [check.name, `public."${check.table}"`],
    );
    if (!exists) steps.push({ label: `check ${check.name}`, sql: check.sql });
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
  await client.query("SAVEPOINT hook_credentials_verify");
  try {
    await client.query(fs.readFileSync(migrationFiles().verify, "utf8"));
    await client.query(fs.readFileSync(path.join(KINDS_FOLDER, "verify.sql"), "utf8"));
  } finally {
    await client.query("ROLLBACK TO SAVEPOINT hook_credentials_verify");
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

/** Plans, applies and verifies inside the caller's transaction. */
async function applyInTransaction(client) {
  const { missing, steps } = await plan(client);
  if (missing.length > 0) {
    return { present: false, changed: 0, steps: [], error: `missing objects (prisma db push): ${missing.join(", ")}` };
  }
  for (const step of steps) await client.query(step.sql);
  if (steps.length > 0) await runVerify(client);
  return { present: true, changed: steps.length, steps: steps.map((s) => s.label) };
}

async function applyOnce(client) {
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL lock_timeout = '30s'");
    await client.query("SET LOCAL statement_timeout = '120s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [LOCK_NAME]);
    const result = await applyInTransaction(client);
    await client.query(result.present ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

/** Never throws: `{ present: false, error }` on failure. */
async function applyHookCredentials() {
  try {
    return await withClient(applyOnce);
  } catch (error) {
    return { present: false, changed: 0, steps: [], error: error && error.message ? String(error.message) : String(error) };
  }
}

/** Runs verify.sql in a rolled back transaction; null when it passes, else the message. */
async function verifyHookCredentials() {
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

module.exports = { applyHookCredentials, applyInTransaction, verifyHookCredentials, parseSchema, migrationFiles, MIGRATION };
