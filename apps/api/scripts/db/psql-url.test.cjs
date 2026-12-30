'use strict';

// Unit tests for the psql URL helper (no database needed).
// Run: node --test scripts/db/psql-url.test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { toPsqlUrl } = require('./psql-url.cjs');

const SCRIPT = path.join(__dirname, 'psql-url.cjs');
const SENTINEL = 'S3NT1NEL';

function runCli(env) {
  return spawnSync(process.execPath, [SCRIPT], { env, encoding: 'utf8' });
}

test('AC-06: removes Prisma-only parameters and keeps sslmode', () => {
  assert.equal(
    toPsqlUrl('postgresql://u:p@h:5432/db?pgbouncer=true&connection_limit=1&sslmode=require'),
    'postgresql://u:p@h:5432/db?sslmode=require',
  );
});

test('AC-06: a URL without Prisma-only parameters is returned byte-identical', () => {
  const urls = [
    'postgresql://u:p@h:5432/db',
    'postgres://u:p@h/db?sslmode=require&application_name=a%20b',
    'postgresql://u:p@h:5432/db?sslmode=require#frag',
  ];
  for (const url of urls) assert.equal(toPsqlUrl(url), url);
});

test('removes every Prisma-only parameter, keeps the others in order and encoding', () => {
  const input =
    'postgresql://u:p@h:5432/db?schema=public&sslmode=verify-full&pool_timeout=10' +
    '&statement_cache_size=0&options=-c%20search_path%3Dx&socket_timeout=5&connect_timeout=3';
  assert.equal(
    toPsqlUrl(input),
    'postgresql://u:p@h:5432/db?sslmode=verify-full&options=-c%20search_path%3Dx&connect_timeout=3',
  );
});

test('keeps a percent-encoded password with special characters untouched', () => {
  assert.equal(
    toPsqlUrl('postgresql://user:p%40ss%3Aw%2Frd%3F%23@h:6543/db?pgbouncer=true&sslmode=require'),
    'postgresql://user:p%40ss%3Aw%2Frd%3F%23@h:6543/db?sslmode=require',
  );
});

test('leaves no trailing "?" when only Prisma-only parameters were present', () => {
  assert.equal(
    toPsqlUrl('postgresql://u:p@h:5432/db?pgbouncer=true&connection_limit=1'),
    'postgresql://u:p@h:5432/db',
  );
  assert.equal(toPsqlUrl('postgresql://u:p@h:5432/db?schema=public#frag'), 'postgresql://u:p@h:5432/db#frag');
});

test('AC-07: missing, empty or non-PostgreSQL input throws a value-free message naming the variable', () => {
  const bad = [undefined, '', `not a url ${SENTINEL}`, `mysql://u:${SENTINEL}@h/db`, `http://${SENTINEL}.example/`];
  for (const value of bad) {
    assert.throws(
      () => toPsqlUrl(value, 'DATABASE_URL'),
      err => {
        assert.match(err.message, /DATABASE_URL/);
        assert.ok(!err.message.includes(SENTINEL), 'message must not contain the input value');
        if (value) assert.ok(!err.message.includes(value));
        return true;
      },
    );
  }
});

test('CLI: prints only the clean URL plus a newline and exits 0', () => {
  const res = runCli({
    PATH: process.env.PATH,
    DATABASE_URL: 'postgresql://u:p@h:5432/db?pgbouncer=true&connection_limit=1&sslmode=require',
  });
  assert.equal(res.status, 0);
  assert.equal(res.stdout, 'postgresql://u:p@h:5432/db?sslmode=require\n');
  assert.equal(res.stderr, '');
});

test('CLI: missing or invalid DATABASE_URL exits 1 with empty stdout and a value-free stderr line', () => {
  for (const env of [{}, { DATABASE_URL: '' }, { DATABASE_URL: `mysql://u:${SENTINEL}@h/db` }, { DATABASE_URL: `garbage-${SENTINEL}` }]) {
    const res = runCli({ PATH: process.env.PATH, ...env });
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /DATABASE_URL/);
    assert.ok(!res.stderr.includes(SENTINEL), 'stderr must not contain the input value');
    assert.equal(res.stderr.trimEnd().split('\n').length, 1, 'stderr is a single line');
  }
});
