'use strict';

// Prints a libpq-safe version of DATABASE_URL for psql: Prisma-only query parameters are removed,
// everything else (order and encoding included) is kept. Errors never contain the URL value.
// Usage (repo root): PSQL_URL="$(node scripts/db/psql-url.cjs)"

const PRISMA_ONLY_PARAMS = new Set([
  'pgbouncer',
  'connection_limit',
  'pool_timeout',
  'schema',
  'statement_cache_size',
  'socket_timeout',
]);

function paramName(pair) {
  const raw = pair.split('=', 1)[0];
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return raw;
  }
}

// Validates value as a PostgreSQL URL, then rewrites only its query at string level so a URL
// without Prisma-only parameters comes back byte-identical.
function toPsqlUrl(value, name = 'DATABASE_URL') {
  if (!value) throw new Error(`${name} is required`);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL`);
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error(`${name} must be a postgres:// or postgresql:// URL`);
  }

  const hashAt = value.indexOf('#');
  const beforeHash = hashAt === -1 ? value : value.slice(0, hashAt);
  const fragment = hashAt === -1 ? '' : value.slice(hashAt);
  const queryAt = beforeHash.indexOf('?');
  if (queryAt === -1) return value;

  const pairs = beforeHash.slice(queryAt + 1).split('&');
  const kept = pairs.filter(pair => !PRISMA_ONLY_PARAMS.has(paramName(pair)));
  if (kept.length === pairs.length) return value;

  const base = beforeHash.slice(0, queryAt);
  return `${base}${kept.length ? `?${kept.join('&')}` : ''}${fragment}`;
}

if (require.main === module) {
  try {
    process.stdout.write(`${toPsqlUrl(process.env.DATABASE_URL, 'DATABASE_URL')}\n`);
  } catch (err) {
    process.stderr.write(`psql-url: ${err.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { PRISMA_ONLY_PARAMS, toPsqlUrl };
