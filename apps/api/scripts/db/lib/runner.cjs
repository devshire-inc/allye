'use strict';

const fs = require('node:fs');
const { splitStatements } = require('./directives.cjs');
const {
  LOCK_NAME,
  bootstrapLedger,
  deleteLedgerRows,
  insertLedgerRow,
  ledgerExists,
  readLedger,
} = require('./ledger.cjs');

const TIMEOUT_PATTERN = /^\d+(ms|s|min|h)?$/;
const DEFAULT_LOCK_WAIT = '60s';
const VERIFY_STATEMENT_TIMEOUT = '5min';
const PHASES = ['pre', 'post'];

const readSql = file => fs.readFileSync(file, 'utf8');
const keyOf = (migrationId, fileName) => `${migrationId}/${fileName}`;

function assertTimeout(value, name) {
  if (!TIMEOUT_PATTERN.test(String(value))) throw new Error(`${name} must look like 30s, 500ms, 5min or 1h`);
  return String(value);
}

function describePgError(error) {
  const parts = [error.message];
  if (error.code) parts.push(`(SQLSTATE ${error.code})`);
  if (error.detail) parts.push(`detail: ${error.detail}`);
  if (error.hint) parts.push(`hint: ${error.hint}`);
  if (error.where) parts.push(`where: ${error.where}`);
  if (error.position) parts.push(`at character ${error.position}`);
  return parts.join(' ');
}

function allSteps(folders) {
  return folders.flatMap(folder => folder.steps);
}

// Pure comparison between files on disk and ledger rows.
function computePlan(folders, ledgerRows) {
  const rows = new Map(ledgerRows.map(row => [keyOf(row.migration_id, row.file_name), row]));
  const seen = new Set();
  const plan = { applied: [], pending: [], mismatched: [], missing: [] };
  for (const step of allSteps(folders)) {
    const key = keyOf(step.migrationId, step.fileName);
    seen.add(key);
    const row = rows.get(key);
    if (!row) plan.pending.push(step);
    else if (row.checksum !== step.checksum || row.phase !== step.phase) plan.mismatched.push({ step, row });
    else plan.applied.push({ step, row });
  }
  for (const [key, row] of rows) if (!seen.has(key)) plan.missing.push(row);
  return plan;
}

function integrityErrors(plan) {
  const errors = [];
  for (const { step, row } of plan.mismatched) {
    errors.push(
      row.phase !== step.phase
        ? `${keyOf(step.migrationId, step.fileName)} was applied as phase "${row.phase}" but is now "${step.phase}"`
        : `${keyOf(step.migrationId, step.fileName)} changed after it was applied (ledger ${row.checksum.slice(0, 12)}…, file ${step.checksum.slice(0, 12)}…)`,
    );
  }
  for (const row of plan.missing) {
    errors.push(`${keyOf(row.migration_id, row.file_name)} is recorded as applied but the file no longer exists`);
  }
  return errors;
}

function assertIntegrity(plan) {
  const errors = integrityErrors(plan);
  if (errors.length === 0) return;
  throw new Error(
    `Applied migrations are immutable; refusing to execute anything:\n  - ${errors.join('\n  - ')}\n` +
      'Restore the original files and ship the fix as a new migration folder.',
  );
}

function stepsToRun(plan, phase) {
  const phases = phase === 'all' ? PHASES : [phase];
  if (!phases.every(p => PHASES.includes(p))) throw new Error('--phase must be pre, post or all');
  if (phase === 'post') {
    const pre = plan.pending.filter(step => step.phase === 'pre');
    if (pre.length > 0) {
      throw new Error(
        `Pre-deploy migrations are still pending (${pre.map(s => keyOf(s.migrationId, s.fileName)).join(', ')}); ` +
          'run "apply --phase pre" before the post-deploy phase.',
      );
    }
  }
  // "all" runs every pending pre step before any post step.
  return phases.flatMap(p => plan.pending.filter(step => step.phase === p));
}

function outOfOrderWarnings(plan, steps) {
  const appliedIds = plan.applied.map(({ step }) => step.migrationId);
  if (appliedIds.length === 0) return [];
  const latest = appliedIds.reduce((a, b) => (a > b ? a : b));
  const late = [...new Set(steps.filter(step => step.migrationId < latest).map(step => step.migrationId))];
  return late.map(id => `${id} is older than already-applied ${latest}; applying it out of order`);
}

async function withLock(client, { lockWait = DEFAULT_LOCK_WAIT } = {}, fn) {
  const wait = assertTimeout(lockWait, 'lock wait');
  await client.query(`SET lock_timeout = '${wait}'`);
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [LOCK_NAME]);
  } catch (error) {
    if (error && error.code === '55P03') {
      throw new Error(
        `Could not acquire the migration lock "${LOCK_NAME}" within ${wait}: another migration run is in progress ` +
          '(concurrent deploy, CI re-run or a manual run). Nothing was executed; retry after it finishes.',
      );
    }
    throw error;
  }
  try {
    await client.query('RESET lock_timeout');
    return await fn();
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [LOCK_NAME]);
    } catch {
      client.allyeConnectionBroken = true;
    }
  }
}

async function rollbackQuietly(client) {
  await client.query('ROLLBACK').catch(() => undefined);
}

async function applyStep(client, step, ctx) {
  const label = keyOf(step.migrationId, step.fileName);
  const lockTimeout = assertTimeout(step.directives.lockTimeout, `${label} lock-timeout`);
  const statementTimeout = assertTimeout(step.directives.statementTimeout, `${label} statement-timeout`);
  const started = Date.now();
  const ledgerRow = () => ({
    migrationId: step.migrationId,
    fileName: step.fileName,
    phase: step.phase,
    checksum: step.checksum,
    appliedBy: ctx.appliedBy,
    gitSha: ctx.gitSha,
    durationMs: Date.now() - started,
  });

  if (step.directives.transaction) {
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL lock_timeout = '${lockTimeout}'`);
      await client.query(`SET LOCAL statement_timeout = '${statementTimeout}'`);
      await client.query(step.sql);
      await insertLedgerRow(client, ledgerRow());
      await client.query('COMMIT');
    } catch (error) {
      await rollbackQuietly(client);
      throw new Error(`Migration ${label} failed and was rolled back: ${describePgError(error)}`);
    }
    return Date.now() - started;
  }

  await client.query(`SET lock_timeout = '${lockTimeout}'`);
  await client.query(`SET statement_timeout = '${statementTimeout}'`);
  try {
    for (const statement of splitStatements(step.sql)) {
      try {
        await client.query(statement);
      } catch (error) {
        throw new Error(
          `Migration ${label} (no-transaction) failed: ${describePgError(error)}. Earlier statements of this file ` +
            'may already be committed; the file must be idempotent so a re-run can complete it.',
        );
      }
    }
  } finally {
    await client.query('RESET lock_timeout').catch(() => undefined);
    await client.query('RESET statement_timeout').catch(() => undefined);
  }
  try {
    await insertLedgerRow(client, ledgerRow());
  } catch (error) {
    throw new Error(
      `Migration ${label} executed but recording it in the ledger failed: ${describePgError(error)}. ` +
        `After verifying the database state run: node scripts/db/migrate.cjs mark-applied ${step.migrationId} ${step.fileName}`,
    );
  }
  return Date.now() - started;
}

// verify.sql runs inside a transaction that is always rolled back; it must RAISE to signal failure.
async function runVerify(client, folder) {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL statement_timeout = '${VERIFY_STATEMENT_TIMEOUT}'`);
    await client.query(readSql(folder.verify));
  } catch (error) {
    await rollbackQuietly(client);
    throw new Error(`verify.sql of ${folder.id} failed: ${describePgError(error)}`);
  }
  await rollbackQuietly(client);
}

async function loadState(client, folders) {
  const present = await ledgerExists(client);
  const rows = present ? await readLedger(client) : [];
  return { ledgerPresent: present, plan: computePlan(folders, rows) };
}

async function status(client, folders) {
  return loadState(client, folders);
}

async function dryRun(client, folders, phase) {
  const state = await loadState(client, folders);
  assertIntegrity(state.plan);
  const steps = stepsToRun(state.plan, phase);
  return { ...state, steps, warnings: outOfOrderWarnings(state.plan, steps) };
}

async function apply(client, folders, phase, ctx) {
  const log = ctx.log || (() => undefined);
  return withLock(client, ctx, async () => {
    if (await bootstrapLedger(client)) log('Created ledger allye_ops.schema_migrations');
    const plan = computePlan(folders, await readLedger(client));
    assertIntegrity(plan);
    const steps = stepsToRun(plan, phase);
    for (const warning of outOfOrderWarnings(plan, steps)) log(`warning: ${warning}`);
    if (steps.length === 0) {
      log(`No pending ${phase} migrations.`);
      return [];
    }
    const results = [];
    const byFolder = new Map(folders.map(folder => [folder.id, folder]));
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      log(`Applying ${keyOf(step.migrationId, step.fileName)} [${step.phase}${step.directives.transaction ? '' : ', no-transaction'}]`);
      const durationMs = await applyStep(client, step, ctx);
      results.push({ migrationId: step.migrationId, fileName: step.fileName, phase: step.phase, durationMs });
      log(`  done in ${durationMs} ms`);
      const next = steps[i + 1];
      const folderDone = !next || next.migrationId !== step.migrationId || next.phase !== step.phase;
      const folder = byFolder.get(step.migrationId);
      if (folderDone && folder.verify) {
        log(`Verifying ${folder.id} (verify.sql)`);
        await runVerify(client, folder);
      }
    }
    return results;
  });
}

async function markApplied(client, folders, migrationId, fileName, ctx) {
  const folder = folders.find(f => f.id === migrationId);
  if (!folder) throw new Error(`Unknown migration ${migrationId}`);
  const steps = fileName ? folder.steps.filter(step => step.fileName === fileName) : folder.steps;
  if (steps.length === 0) throw new Error(`Unknown migration file ${migrationId}/${fileName}`);
  return withLock(client, ctx, async () => {
    await bootstrapLedger(client);
    const plan = computePlan(folders, await readLedger(client));
    const marked = [];
    for (const step of steps) {
      const key = keyOf(step.migrationId, step.fileName);
      if (plan.mismatched.some(m => keyOf(m.step.migrationId, m.step.fileName) === key)) {
        throw new Error(`${key} is already recorded with a different checksum or phase`);
      }
      if (plan.applied.some(a => keyOf(a.step.migrationId, a.step.fileName) === key)) continue;
      await insertLedgerRow(client, {
        migrationId: step.migrationId,
        fileName: step.fileName,
        phase: step.phase,
        checksum: step.checksum,
        appliedBy: `${ctx.appliedBy} (mark-applied)`,
        gitSha: ctx.gitSha,
        durationMs: 0,
      });
      marked.push(key);
    }
    return marked;
  });
}

async function runInventory(client, folder) {
  if (!folder.inventory) return null;
  await client.query('BEGIN READ ONLY');
  try {
    const result = await client.query(readSql(folder.inventory));
    const results = Array.isArray(result) ? result : [result];
    return results.filter(r => r && Array.isArray(r.rows) && r.fields && r.fields.length > 0).map(r => r.rows);
  } finally {
    await rollbackQuietly(client);
  }
}

async function rollback(client, folders, migrationId, ctx) {
  const log = ctx.log || (() => undefined);
  const folder = folders.find(f => f.id === migrationId);
  if (!folder) throw new Error(`Unknown migration ${migrationId}`);
  if (!folder.down) throw new Error(`${migrationId} has no down.sql`);
  return withLock(client, ctx, async () => {
    if (!(await ledgerExists(client))) throw new Error('The migration ledger does not exist; nothing to roll back');
    const rows = await readLedger(client);
    if (!rows.some(row => row.migration_id === migrationId)) throw new Error(`${migrationId} is not applied`);
    const newer = [...new Set(rows.filter(row => row.migration_id > migrationId).map(row => row.migration_id))];
    if (newer.length > 0) throw new Error(`Roll back newer migrations first: ${newer.join(', ')}`);
    const before = await runInventory(client, folder);
    if (before) log(`inventory before: ${JSON.stringify(before)}`);
    await client.query('BEGIN');
    try {
      await client.query(`SET LOCAL lock_timeout = '10s'`);
      await client.query(readSql(folder.down));
      const deleted = await deleteLedgerRows(client, migrationId);
      await client.query('COMMIT');
      log(`Rolled back ${migrationId} (${deleted} ledger rows removed)`);
    } catch (error) {
      await rollbackQuietly(client);
      throw new Error(`Rollback of ${migrationId} failed and was rolled back: ${describePgError(error)}`);
    }
    const after = await runInventory(client, folder);
    if (after) log(`inventory after: ${JSON.stringify(after)}`);
    return { before, after };
  });
}

module.exports = {
  DEFAULT_LOCK_WAIT,
  apply,
  assertIntegrity,
  computePlan,
  dryRun,
  integrityErrors,
  keyOf,
  markApplied,
  rollback,
  status,
  stepsToRun,
  withLock,
};
