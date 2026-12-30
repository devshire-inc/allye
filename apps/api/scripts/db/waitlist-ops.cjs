'use strict';

// Waitlist operator tool (ALY-243.6; AC-10, AC-20, BR-10, D-54, NFR-02). Run locally by the operator with a login
// user granted the NOLOGIN role waitlist_operator, which can only EXECUTE three SECURITY DEFINER functions
// (db/migrations/202610260416_gated_access/01_operator.sql): waitlist_list, waitlist_counts, waitlist_decide.
//
// Usage (repo root):
//   WAITLIST_OPS_DATABASE_URL=... node scripts/db/waitlist-ops.cjs list [--limit N]
//   WAITLIST_OPS_DATABASE_URL=... node scripts/db/waitlist-ops.cjs approve <id|short-id>... | --next N
//   WAITLIST_OPS_DATABASE_URL=... node scripts/db/waitlist-ops.cjs reject <id|short-id>...
//   npm run waitlist:ops -- list
// Connection: WAITLIST_OPS_DATABASE_URL only (never DATABASE_URL); transaction-pooler URLs are refused.
// Only the host and database name are printed, never the user, password or connection string.
// Dry run by default: list is read only; approve/reject print what would happen and change nothing. They apply
// only with DRY_RUN=false AND CONFIRM equal to the environment marker (alpha_settings.env_marker, read through
// waitlist_counts; an empty marker always refuses).
// Ids: a full uuid, or a unique hex prefix of at least 6 characters resolved against the pending list (first 500).
// Batches of at most 500 ids per waitlist_decide call. waitlist_decide takes the advisory lock itself, so two
// parallel runs serialize inside the database and never exceed the room. The script sends no mail: the API
// dispatcher sends the access email within a minute of approval.
// Output: short ids (8 chars), domains, counts and closed tokens only; never an email local part or a secret.

const { assertNotTransactionPooler, describeHostAndDatabase, parseDatabaseUrl, poolOptions } = require('./lib/connection.cjs');

const URL_ENV = 'WAITLIST_OPS_DATABASE_URL';
const BATCH = 500;
const FULL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SOURCE_TOKEN = /^[a-z0-9_-]{1,30}$/;
const PREFIX = /^[0-9a-f]{6,32}$/;
const SQL = {
  timeout: "SET statement_timeout = '60s'",
  counts: 'SELECT * FROM public.waitlist_counts()',
  list: 'SELECT * FROM public.waitlist_list($1::integer)',
  decide: 'SELECT * FROM public.waitlist_decide($1::uuid[], $2::text)',
};
const USAGE = 'usage: waitlist-ops <list [--limit N] | approve <id>... | approve --next N | reject <id>...>';

class Refusal extends Error {
  constructor(token) {
    super(token);
    this.token = token;
  }
}

const n = value => Number(value) || 0;

// Database-sourced text: printable ASCII only, truncated.
function safe(value, max = 60) {
  return String(value == null ? '' : value)
    .replace(/[^\x20-\x7e]/g, '?')
    .slice(0, max);
}

function errorToken(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  if (code === '42501') return 'permission_denied';
  if (code === '42P01' || code === '3F000' || code === '42883') return 'not_installed';
  if (/^[0-9A-Z]{5}$/.test(code) || /^E[A-Z]{2,20}$/.test(code)) return `error ${code}`;
  return 'error';
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!['list', 'approve', 'reject'].includes(command)) throw new Refusal('usage');
  const opts = { command, ids: [], next: null, limit: 50 };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--next' && command === 'approve') {
      opts.next = Number(rest[(i += 1)]);
      if (!Number.isInteger(opts.next) || opts.next < 1 || opts.next > BATCH) throw new Refusal('next_invalid');
    } else if (arg === '--limit' && command === 'list') {
      opts.limit = Number(rest[(i += 1)]);
      if (!Number.isInteger(opts.limit) || opts.limit < 1 || opts.limit > BATCH) throw new Refusal('limit_invalid');
    } else if (!arg.startsWith('-') && command !== 'list') {
      opts.ids.push(arg.toLowerCase());
    } else throw new Refusal('usage');
  }
  if (command !== 'list' && opts.next === null && opts.ids.length === 0) throw new Refusal('no_ids');
  if (opts.ids.length > BATCH) throw new Refusal('ids_too_many');
  if (opts.next !== null && opts.ids.length > 0) throw new Refusal('usage');
  return opts;
}

function connectionUrl(env) {
  let url;
  try {
    url = parseDatabaseUrl(env[URL_ENV], URL_ENV);
    assertNotTransactionPooler(url, URL_ENV);
  } catch (err) {
    throw new Refusal(url ? 'transaction_pooler' : 'database_url_invalid');
  }
  // Query parameters can redirect pg (host, port, options) or weaken TLS: only sslmode=require|verify-full passes.
  for (const [key, value] of url.searchParams) {
    if (key !== 'sslmode' || !['require', 'verify-full'].includes(value)) throw new Refusal('url_params_not_allowed');
  }
  return url;
}

function resolveIds(inputs, pending) {
  const out = [];
  for (const input of inputs) {
    if (FULL_UUID.test(input)) out.push(input);
    else if (PREFIX.test(input)) {
      const hits = pending.filter(r => String(r.id).startsWith(input));
      if (hits.length === 0) throw new Refusal('id_no_match');
      if (hits.length > 1) throw new Refusal('id_ambiguous');
      out.push(String(hits[0].id));
    } else throw new Refusal('id_invalid');
  }
  return [...new Set(out)];
}

function day(value) {
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? '?' : d.toISOString().slice(0, 10);
}

async function main({ argv = process.argv.slice(2), env = process.env, deps = {} } = {}) {
  const Pool = deps.Pool || require('pg').Pool;
  const out = deps.stdout || (t => process.stdout.write(t));
  const err = deps.stderr || (t => process.stderr.write(t));
  const log = line => out(`${line}\n`);
  let pool;
  let client;
  try {
    const opts = parseArgs(argv);
    const url = connectionUrl(env);
    log(`target: ${safe(describeHostAndDatabase(url), 200)}`);
    pool = new Pool({ ...poolOptions(url.href, env), application_name: 'allye-waitlist-ops' });
    pool.on('error', () => undefined);
    client = await pool.connect();
    await client.query(SQL.timeout);
    const counts = (await client.query(SQL.counts)).rows[0] || {};
    const marker = String(counts.env_marker == null ? '' : counts.env_marker);
    const room = Math.max(n(counts.cap) - n(counts.used) - n(counts.reserved), 0);
    log(`used: ${n(counts.used)}`);
    log(`reserved: ${n(counts.reserved)}`);
    log(`cap: ${n(counts.cap)}`);
    log(`pending: ${n(counts.pending)}`);

    const write = env.DRY_RUN === 'false';
    if (opts.command !== 'list' && write && (marker === '' || env.CONFIRM !== marker)) throw new Refusal('confirm_mismatch');

    if (opts.command === 'list') {
      const { rows } = await client.query(SQL.list, [opts.limit]);
      log('id       domain  date  source  priority');
      for (const r of rows) {
        log(`${safe(r.id, 8)}  ${safe(r.domain)}  ${day(r.created_at)}  ${SOURCE_TOKEN.test(String(r.source)) ? r.source : '?'}  ${r.priority ? 'priority' : '-'}`);
      }
      return 0;
    }

    let ids;
    if (opts.next !== null) {
      const { rows } = await client.query(SQL.list, [opts.next]);
      ids = rows.slice(0, opts.next).map(r => String(r.id));
    } else {
      const needsList = opts.ids.some(id => !FULL_UUID.test(id));
      const rows = needsList ? (await client.query(SQL.list, [BATCH])).rows : [];
      ids = resolveIds(opts.ids, rows);
    }
    if (ids.length === 0) throw new Refusal('no_ids');

    const verb = opts.command;
    if (!write) {
      log(`dry run: nothing changed (set DRY_RUN=false and CONFIRM=<environment marker> to apply)`);
      log(`would ${verb}: ${ids.length}`);
      if (verb === 'approve') {
        log(`room: ${room}`);
        log(`at most ${Math.min(ids.length, room)} would be approved, the rest skipped`);
      }
      return 0;
    }

    const total = { approved: 0, rejected: 0, skipped: 0 };
    let last = counts;
    for (let i = 0; i < ids.length; i += BATCH) {
      const { rows } = await client.query(SQL.decide, [ids.slice(i, i + BATCH), verb]);
      const r = rows[0] || {};
      total.approved += n(r.approved);
      total.rejected += n(r.rejected);
      total.skipped += n(r.skipped);
      last = r;
    }
    log(`approved: ${total.approved}`);
    log(`rejected: ${total.rejected}`);
    log(`skipped: ${total.skipped}`);
    log(`used: ${n(last.used)}`);
    log(`reserved: ${n(last.reserved)}`);
    log(`cap: ${n(last.cap)}`);
    if (total.approved > 0) log('the API dispatcher sends the access email within a minute');
    return 0;
  } catch (e) {
    if (e instanceof Refusal) {
      err(e.token === 'usage' ? `${USAGE}\n` : `refused: ${e.token}\n`);
    } else {
      err(`waitlist-ops failed: ${errorToken(e)}\n`);
    }
    return 1;
  } finally {
    if (client) client.release();
    if (pool) await pool.end().catch(() => undefined);
  }
}

if (require.main === module) {
  main().then(code => process.exit(code));
}

module.exports = { main, parseArgs, resolveIds, safe, errorToken, SQL, BATCH };
