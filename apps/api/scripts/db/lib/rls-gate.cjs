'use strict';

// PR / local gate: a table created by the branch's migrations must end up with row level security
// enabled, and a migration file added by the branch must not disable it. Two layers:
//   dynamic: snapshot of the catalog before and after the PR's migrations are applied (tables the PR created);
//   static:  explicit disabling in the SQL files the PR added (DISABLE ROW LEVEL SECURITY, dynamic SQL).
// Legacy tables are never judged: the base folders are only marked applied, so they exist in the "before" snapshot.

const path = require('node:path');
const { splitStatements } = require('./directives.cjs');

// relkind r and p; partition children are plain r relations and are listed like any other table.
const TABLES_SQL = `SELECT n.nspname AS schema, c.relname AS name, c.oid::int AS oid, c.relrowsecurity AS rls
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE c.relkind IN ('r', 'p')
   AND n.nspname NOT IN ('information_schema', 'allye_ops')
   AND n.nspname NOT LIKE 'pg\\_%'`;

const qualified = row => `${row.schema}.${row.name}`;

// `query(sql, params)` resolves to rows; injectable for unit tests.
async function snapshotTables(query) {
  const rows = await query(TABLES_SQL, []);
  return new Map(rows.map(row => [qualified(row), { oid: row.oid, rls: Boolean(row.rls) }]));
}

// Tables present in `after` that the PR created and that have no RLS. A table is "created by the PR" when it is
// absent from `before` or has another oid there (dropped and recreated). Created and dropped inside the PR is
// absent from `after`; CREATE TABLE IF NOT EXISTS of an existing table keeps its oid.
function rlsViolations(before, after) {
  const violations = [];
  for (const [name, info] of after) {
    const previous = before.get(name);
    const created = !previous || (previous.oid !== undefined && info.oid !== undefined && previous.oid !== info.oid);
    if (created && !info.rls) violations.push(name);
  }
  return violations.sort();
}

// Tables that had RLS before (same oid) and no longer have it after the PR's migrations, however it was done
// (static analysis cannot see through functions or built strings, the catalog can).
function rlsRegressions(before, after) {
  const regressed = [];
  for (const [name, previous] of before) {
    const info = after.get(name);
    if (previous.rls && info && !info.rls && (previous.oid === undefined || info.oid === undefined || previous.oid === info.oid)) regressed.push(name);
  }
  return regressed.sort();
}

function assertRlsEnabled(before, after) {
  const violations = [...new Set([...rlsViolations(before, after), ...rlsRegressions(before, after)])].sort();
  if (violations.length === 0) return;
  const lines = violations.map(name => {
    const [schema, table] = name.split('.');
    return `  - ${name}: ALTER TABLE ${schema}.${table} ENABLE ROW LEVEL SECURITY;`;
  });
  throw new Error(
    `RLS gate: table(s) created by this PR without row level security, or whose row level security this PR turned off (the API runs as the owner, but anon/authenticated ` +
      `reach public tables through PostgREST). Add the statement to the migration that creates them:\n${lines.join('\n')}`,
  );
}

// `git diff --name-status --no-renames` output -> files added by the PR that the static layer reads.
function addedSqlFiles(nameStatus) {
  const files = [];
  for (const line of nameStatus.split('\n')) {
    if (!line.trim()) continue;
    const [status, file] = line.split('\t');
    const base = path.basename(file).toLowerCase();
    if (status !== 'A' || !base.endsWith('.sql') || base === 'down.sql') continue;
    files.push(file);
  }
  return files;
}

// Removes comments, keeping quotes and dollar-quoted bodies untouched, and optionally blanks string bodies.
function simplify(statement, { blankStrings }) {
  let out = '';
  let i = 0;
  const n = statement.length;
  while (i < n) {
    const ch = statement[i];
    const next = statement[i + 1];
    if (ch === '-' && next === '-') {
      const end = statement.indexOf('\n', i);
      i = end === -1 ? n : end;
    } else if (ch === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (statement[j] === '/' && statement[j + 1] === '*') { depth += 1; j += 2; }
        else if (statement[j] === '*' && statement[j + 1] === '/') { depth -= 1; j += 2; }
        else j += 1;
      }
      out += ' ';
      i = j;
    } else if (ch === "'" || ch === '"') {
      const escapeBackslash = ch === "'" && /[eE]$/.test(out) && !/[A-Za-z0-9_][eE]$/.test(out);
      let j = i + 1;
      while (j < n) {
        if (escapeBackslash && statement[j] === '\\') { j += 2; continue; }
        if (statement[j] === ch) {
          if (statement[j + 1] === ch) { j += 2; continue; }
          break;
        }
        j += 1;
      }
      j = Math.min(j + 1, n);
      out += blankStrings ? `${ch}${ch}` : statement.slice(i, j);
      i = j;
    } else if (ch === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(statement.slice(i));
      const end = tag && !/[A-Za-z0-9_]$/.test(out) ? statement.indexOf(tag[0], i + tag[0].length) : -1;
      if (end === -1) {
        out += ch;
        i += 1;
      } else {
        const stop = end + tag[0].length;
        out += blankStrings ? '$$' : statement.slice(i, stop);
        i = stop;
      }
    } else {
      out += ch;
      i += 1;
    }
  }
  return out.replace(/\s+/g, ' ').trim().toUpperCase();
}

const DISABLE_RLS = /\bDISABLE ROW LEVEL SECURITY\b/;
const DYNAMIC_START = /^(DO|EXECUTE|CREATE( OR REPLACE)? (FUNCTION|PROCEDURE))\b/;
const TOUCHES_RLS = /ROW\s+LEVEL\s+SECURITY|ROW_SECURITY/;

// `files`: [{ file, sql }]. Returns one message per offending statement.
function staticViolations(files) {
  const violations = [];
  for (const { file, sql } of files) {
    let statements;
    try {
      statements = splitStatements(sql);
    } catch (err) {
      violations.push(`${file}: cannot be parsed for the RLS check (${err.message})`);
      continue;
    }
    for (const statement of statements) {
      const code = simplify(statement, { blankStrings: true });
      if (DISABLE_RLS.test(code)) {
        violations.push(`${file}: disables row level security: ${code.slice(0, 120)}`);
      } else if (DYNAMIC_START.test(code) && TOUCHES_RLS.test(simplify(statement, { blankStrings: false }))) {
        violations.push(`${file}: dynamic SQL touching row level security (DO/EXECUTE/CREATE FUNCTION): ${code.slice(0, 120)}`);
      }
    }
  }
  return violations;
}

function assertStaticClean(files) {
  const violations = staticViolations(files);
  if (violations.length > 0) {
    throw new Error(`RLS gate: migration files added by this PR must not disable row level security:\n  - ${violations.join('\n  - ')}`);
  }
}

module.exports = { addedSqlFiles, assertRlsEnabled, assertStaticClean, rlsRegressions, rlsViolations, snapshotTables, staticViolations };
