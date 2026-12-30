'use strict';

// Connection helpers for the generic migration runner.
// The certificate check is the same rule as src/database/database-tls.ts (these scripts run with plain node and
// cannot load src/); src/test/unit/database/database-tls.spec.ts runs one set of tests on both. ADR-014.

const { X509Certificate } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DATABASE_CERTIFICATE_FILE = path.resolve(__dirname, '../../../certs/supabase-root-2021.cer');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const TRANSACTION_POOLER_PORT = '6543';
const SESSION_POOLER_PORT = '5432';
const SUPABASE_POOLER_SUFFIX = '.pooler.supabase.com';

function parseDatabaseUrl(connectionString, name = 'MIGRATION_DATABASE_URL') {
  if (!connectionString) {
    throw new Error(`${name} is required (the runner never falls back to DATABASE_URL)`);
  }
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.pathname.slice(1)) {
    throw new Error(`${name} must select a PostgreSQL database`);
  }
  return url;
}

function isLoopback(url) {
  return LOOPBACK_HOSTS.has(url.hostname);
}

// Returns a human readable reason when the URL points at a transaction-mode pooler, else null.
function transactionPoolerReason(url) {
  if (url.port === TRANSACTION_POOLER_PORT) return `port ${TRANSACTION_POOLER_PORT}, a transaction pooler port`;
  const pgbouncer = (url.searchParams.get('pgbouncer') || '').toLowerCase();
  if (pgbouncer === 'true' || pgbouncer === '1') return 'pgbouncer=true';
  return null;
}

function assertNotTransactionPooler(url, name = 'MIGRATION_DATABASE_URL') {
  const reason = transactionPoolerReason(url);
  if (!reason) return;
  throw new Error(
    `Refusing to run migrations: ${name} points at a transaction-mode connection pooler (${reason}). ` +
      'Session advisory locks and multi-statement transactions are not safe through it. ' +
      'Point the secret at the Supabase direct connection (db.<project-ref>.supabase.co:5432) or the ' +
      'session pooler (<region>.pooler.supabase.com:5432, without pgbouncer=true), using the same owner role ' +
      'that owns the existing tables (postgres). In the deploy workflows this value comes from the ' +
      'DATABASE_URL_HML / DATABASE_URL_PROD secret. Nothing was executed.',
  );
}

function isSupabasePoolerHost(url) {
  return url.hostname.toLowerCase().endsWith(SUPABASE_POOLER_SUFFIX);
}

// Supabase serves the transaction pooler (6543) and the session pooler (5432) on the same host with the
// same credentials. When given the transaction pooler URL, switch to the session pooler instead of failing.
// Returns { url, notice }: a new URL (input is not mutated) and a credential-free notice, or notice=null
// when nothing was changed. Non-Supabase pooler URLs are left untouched (assertNotTransactionPooler refuses them).
function useSupabaseSessionPooler(url, name = 'MIGRATION_DATABASE_URL') {
  if (!isSupabasePoolerHost(url) || url.port !== TRANSACTION_POOLER_PORT) return { url, notice: null };
  const rewritten = new URL(url.href);
  rewritten.port = SESSION_POOLER_PORT;
  rewritten.searchParams.delete('pgbouncer');
  const notice =
    `Notice: ${name} points at the Supabase transaction pooler (${url.hostname}:${TRANSACTION_POOLER_PORT}); ` +
    `using the session pooler on the same host instead (${rewritten.hostname}:${SESSION_POOLER_PORT}).`;
  return { url: rewritten, notice };
}

function describeTarget(url) {
  const user = decodeURIComponent(url.username || '') || '(default user)';
  return `${url.hostname}:${url.port || '5432'}/${url.pathname.slice(1)} as ${user}`;
}

// Host and database name only (no user, password, port or query): safe to print for operator tools.
function describeHostAndDatabase(url) {
  return `${url.hostname}/${decodeURIComponent(url.pathname.slice(1))}`;
}

// Fails on a missing, empty or damaged file: with an empty authority Node would trust the public ones.
function readAuthority(certificateFile) {
  try {
    const certificate = fs.readFileSync(certificateFile, 'utf8');
    new X509Certificate(certificate);
    return certificate;
  } catch {
    throw new Error(`Cannot read the certificate of the database authority: ${certificateFile}`);
  }
}

// Connection options for `pg`: a remote server must show a certificate of the stored authority for its host.
// The address wins over the options of `pg`, so its TLS parts are removed. A local database stays as it is.
function pgConnection(connectionString, checkCertificate, certificateFile = DATABASE_CERTIFICATE_FILE) {
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    // The original error carries the address with its password.
    throw new Error('The database address is not a valid URL');
  }
  const names = [...url.searchParams.keys()];
  if (names.some(name => ['host', 'hostaddr', 'port'].includes(name.toLowerCase()))) {
    throw new Error('The query of the database address must not set host, hostaddr or port');
  }
  if (isLoopback(url)) return { connectionString };
  for (const name of names) {
    if (/^(ssl|uselibpqcompat$)/i.test(name)) url.searchParams.delete(name);
  }
  if (!checkCertificate) return { connectionString: url.href, ssl: { rejectUnauthorized: false } };
  return {
    connectionString: url.href,
    // host: pg passes only names on, so for an IP address Node would check the certificate against "localhost".
    ssl: { rejectUnauthorized: true, ca: readAuthority(certificateFile), host: url.hostname.replace(/^\[|\]$/g, '') },
  };
}

function poolOptions(connectionString, env = process.env) {
  return {
    // Only the exact value "false" switches the check off.
    ...pgConnection(connectionString, env.MIGRATION_DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false'),
    connectionTimeoutMillis: 10000,
    max: 1,
    application_name: 'allye-migrate',
  };
}

module.exports = {
  DATABASE_CERTIFICATE_FILE,
  assertNotTransactionPooler,
  describeHostAndDatabase,
  describeTarget,
  isLoopback,
  isSupabasePoolerHost,
  parseDatabaseUrl,
  pgConnection,
  poolOptions,
  transactionPoolerReason,
  useSupabaseSessionPooler,
};
