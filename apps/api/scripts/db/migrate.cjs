#!/usr/bin/env node
'use strict';

// Generic SQL migration runner for db/migrations (see db/migrations/README.md).
// Usage: node scripts/db/migrate.cjs <command> [options]   (env MIGRATION_DATABASE_URL)

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Pool } = require('pg');
const { assertNotTransactionPooler, describeTarget, parseDatabaseUrl, poolOptions, useSupabaseSessionPooler } = require('./lib/connection.cjs');
const { discover } = require('./lib/discover.cjs');
const { LEDGER_TABLE } = require('./lib/ledger.cjs');
const runner = require('./lib/runner.cjs');

const root = path.resolve(__dirname, '../..');

const USAGE = `Usage: node scripts/db/migrate.cjs <command> [options]

Commands
  status [--phase pre|post|all]       Read-only: applied / pending / changed / missing files.
  apply --phase pre|post|all [--dry-run]
                                      Apply pending files of the phase under an advisory lock.
                                      --dry-run validates checksums and prints the plan; no lock, no writes.
  mark-applied <migration_id> [file]  Record files as applied without executing them (recovery only).
  rollback <migration_id> --yes       Run down.sql in a transaction and delete the folder's ledger rows (manual only).
  new <slug>                          Scaffold db/migrations/<YYYYMMDDHHmm>_<slug>/.
  check --base-ref <ref> [--schema prisma/schema.prisma] [--base-schema <file>]
                                      PR gate on a disposable loopback *_test database: immutability, apply, drift.

Environment
  MIGRATION_DATABASE_URL                     Target database (required; never falls back to DATABASE_URL).
  MIGRATION_DATABASE_SSL_REJECT_UNAUTHORIZED exactly "false" is the way back: no certificate check (non-loopback hosts).
  MIGRATION_LOCK_WAIT                        How long to wait for the advisory lock (default 60s).
  MIGRATION_DIR                              Override the migrations directory (default db/migrations).`;

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split('=', 2);
    if (['dry-run', 'yes', 'help'].includes(name)) flags[name] = true;
    else if (['phase', 'dir', 'base-ref', 'schema', 'base-schema'].includes(name)) {
      const value = inline !== undefined ? inline : argv[(i += 1)];
      if (value === undefined || value.startsWith('--')) throw new Error(`--${name} requires a value`);
      flags[name] = value;
    } else throw new Error(`Unknown option --${name}`);
  }
  return { command: positional[0], args: positional.slice(1), flags };
}

function gitSha(env) {
  if (env.GITHUB_SHA) return env.GITHUB_SHA;
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function appliedBy(env) {
  if (env.GITHUB_ACTIONS === 'true') return `gha:${env.GITHUB_RUN_ID || 'unknown'}/${env.GITHUB_RUN_ATTEMPT || '1'}`;
  let user = 'unknown';
  try { user = os.userInfo().username; } catch { /* ignore */ }
  return `local:${user}`;
}

function summary(env, markdown) {
  if (!env.GITHUB_STEP_SUMMARY) return;
  try { fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`); } catch { /* best effort */ }
}

function output(env, name, value) {
  if (!env.GITHUB_OUTPUT) return;
  try { fs.appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`); } catch { /* best effort */ }
}

function phaseFilter(phase) {
  if (!phase || phase === 'all') return () => true;
  if (!['pre', 'post'].includes(phase)) throw new Error('--phase must be pre, post or all');
  return step => step.phase === phase;
}

function renderStatus(state, phase) {
  const keep = phaseFilter(phase);
  const { plan, ledgerPresent } = state;
  const lines = [];
  const rows = [];
  lines.push(`Ledger ${LEDGER_TABLE}: ${ledgerPresent ? 'present' : 'absent (nothing applied yet; created on first apply)'}`);
  for (const { step, row } of plan.applied.filter(a => keep(a.step))) {
    const when = row.applied_at instanceof Date ? row.applied_at.toISOString() : String(row.applied_at);
    rows.push(['applied', step, `${when} by ${row.applied_by}`]);
  }
  for (const step of plan.pending.filter(keep)) rows.push(['pending', step, '']);
  for (const { step } of plan.mismatched.filter(m => keep(m.step))) rows.push(['CHANGED', step, 'checksum/phase differs from ledger']);
  for (const row of plan.missing) rows.push(['MISSING', { migrationId: row.migration_id, fileName: row.file_name, phase: row.phase }, 'ledger row without file']);
  rows.sort((a, b) => runner.keyOf(a[1].migrationId, a[1].fileName).localeCompare(runner.keyOf(b[1].migrationId, b[1].fileName)));
  if (rows.length === 0) lines.push('No migrations in db/migrations.');
  for (const [state_, step, note] of rows) {
    lines.push(`  ${state_.padEnd(8)} ${runner.keyOf(step.migrationId, step.fileName)} [${step.phase}]${note ? `  ${note}` : ''}`);
  }
  const pendingPre = plan.pending.filter(s => s.phase === 'pre').length;
  const pendingPost = plan.pending.filter(s => s.phase === 'post').length;
  const totals = `applied ${plan.applied.length}, pending pre ${pendingPre}, pending post ${pendingPost}, changed ${plan.mismatched.length}, missing ${plan.missing.length}`;
  lines.push(`Summary: ${totals}`);
  const markdown = [
    '### DB migrations: status',
    '',
    `Ledger: ${ledgerPresent ? 'present' : 'absent'} · ${totals}`,
    '',
    ...(rows.length ? ['| state | file | phase | note |', '|---|---|---|---|', ...rows.map(([s, step, note]) => `| ${s} | \`${runner.keyOf(step.migrationId, step.fileName)}\` | ${step.phase} | ${note} |`)] : ['No migrations.']),
  ].join('\n');
  return { text: lines.join('\n'), markdown };
}

async function withClient(env, log, fn) {
  const { url, notice } = useSupabaseSessionPooler(parseDatabaseUrl(env.MIGRATION_DATABASE_URL));
  if (notice) log(notice);
  assertNotTransactionPooler(url);
  log(`Target: ${describeTarget(url)}`);
  const pool = new Pool(poolOptions(url.href, env));
  pool.on('error', () => undefined);
  let client;
  try {
    client = await pool.connect();
    return await fn(client);
  } finally {
    if (client) client.release(Boolean(client.allyeConnectionBroken));
    await pool.end();
  }
}

async function main(argv = process.argv.slice(2), env = process.env, log = console.log) {
  const { command, args, flags } = parseArgs(argv);
  if (!command || flags.help) {
    log(USAGE);
    return command || flags.help ? 0 : 1;
  }
  const migrationsDir = path.resolve(flags.dir || env.MIGRATION_DIR || path.join(root, 'db/migrations'));
  const ctx = { appliedBy: appliedBy(env), gitSha: gitSha(env), lockWait: env.MIGRATION_LOCK_WAIT || runner.DEFAULT_LOCK_WAIT, log };

  switch (command) {
    case 'new': {
      if (!args[0]) throw new Error('new requires a <slug>');
      const { folder } = require('./lib/scaffold.cjs').scaffold(migrationsDir, args[0]);
      log(`Created ${path.relative(process.cwd(), folder)}`);
      return 0;
    }
    case 'status': {
      phaseFilter(flags.phase);
      const folders = discover(migrationsDir);
      return withClient(env, log, async client => {
        const rendered = renderStatus(await runner.status(client, folders), flags.phase);
        log(rendered.text);
        summary(env, rendered.markdown);
        return 0;
      });
    }
    case 'apply': {
      if (!flags.phase) throw new Error('apply requires --phase pre|post|all');
      phaseFilter(flags.phase);
      const folders = discover(migrationsDir);
      return withClient(env, log, async client => {
        if (flags['dry-run']) {
          const plan = await runner.dryRun(client, folders, flags.phase);
          for (const warning of plan.warnings) log(`warning: ${warning}`);
          log(plan.steps.length ? `Dry run: would apply ${plan.steps.length} file(s) for phase ${flags.phase}:` : `Dry run: no pending ${flags.phase} migrations.`);
          for (const step of plan.steps) log(`  ${runner.keyOf(step.migrationId, step.fileName)} [${step.phase}${step.directives.transaction ? '' : ', no-transaction'}]`);
          return 0;
        }
        const applied = await runner.apply(client, folders, flags.phase, ctx);
        log(`Applied ${applied.length} file(s) for phase ${flags.phase}.`);
        const { plan } = await runner.status(client, folders);
        const pendingPost = plan.pending.filter(step => step.phase === 'post').length;
        output(env, 'applied', applied.length);
        output(env, 'pending_post', pendingPost);
        summary(env, `### DB migrations: apply ${flags.phase}\n\n${applied.length ? applied.map(r => `- \`${runner.keyOf(r.migrationId, r.fileName)}\` (${r.durationMs} ms)`).join('\n') : 'Nothing pending.'}`);
        return 0;
      });
    }
    case 'mark-applied': {
      if (!args[0]) throw new Error('mark-applied requires <migration_id> [file]');
      const folders = discover(migrationsDir);
      return withClient(env, log, async client => {
        const marked = await runner.markApplied(client, folders, args[0], args[1], ctx);
        log(marked.length ? `Marked as applied: ${marked.join(', ')}` : 'Already recorded; nothing to do.');
        return 0;
      });
    }
    case 'rollback': {
      if (!args[0]) throw new Error('rollback requires <migration_id>');
      if (!flags.yes) throw new Error('rollback is destructive; re-run with --yes after taking a backup');
      const folders = discover(migrationsDir);
      return withClient(env, log, async client => {
        await runner.rollback(client, folders, args[0], ctx);
        return 0;
      });
    }
    case 'check': {
      const { check } = require('./lib/check.cjs');
      await check({
        root,
        migrationsDir,
        baseRef: flags['base-ref'],
        schemaPath: path.resolve(flags.schema || path.join(root, 'prisma/schema.prisma')),
        baseSchemaPath: flags['base-schema'] ? path.resolve(flags['base-schema']) : null,
        connectionString: env.MIGRATION_DATABASE_URL,
        ctx,
      });
      log('check: passed');
      return 0;
    }
    default:
      throw new Error(`Unknown command "${command}"\n\n${USAGE}`);
  }
}

if (require.main === module) {
  main()
    .then(code => { process.exitCode = code; })
    .catch(error => {
      const message = error instanceof Error ? error.message : String(error);
      if (process.env.GITHUB_ACTIONS === 'true') console.error(`::error title=DB migrations::${message.replace(/\r?\n/g, '%0A')}`);
      else console.error(message);
      process.exitCode = 1;
    });
}

module.exports = { main, parseArgs, renderStatus };
