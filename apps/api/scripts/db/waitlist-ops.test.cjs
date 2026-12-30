'use strict';

// Unit tests for the waitlist operator script (ALY-243 AC-10, AC-20, BR-10, D-54, NFR-02) with a fake pg
// Pool (no database). Run: node --test --test-concurrency=4 scripts/db/waitlist-ops.test.cjs

const test = require('node:test');
const assert = require('node:assert/strict');
const { main } = require('./waitlist-ops.cjs');
const { describeHostAndDatabase } = require('./lib/connection.cjs');

const PASSWORD = 'S3ntinelPw9';
const URL_OK = `postgresql://op:${PASSWORD}@db.example.test:5432/allye_hml`;
const MARKER = 'hml';
const uuid = n => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`;
const EMAIL_LIKE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/;

function entry(n, extra = {}) {
  return { id: uuid(n), domain: 'corp.example', created_at: new Date('2026-10-20T10:00:00Z'), source: 'landing', priority: false, ...extra };
}

// Fake Pool: records every query; waitlist_decide honours the room like the SQL function (state shared by calls).
function fake({ pending = [], state = {}, marker = MARKER } = {}) {
  const s = { used: 3, reserved: 1, cap: 10, ...state };
  const queries = [];
  const decides = [];
  let pools = 0;
  class Pool {
    constructor(opts) {
      pools += 1;
      this.opts = opts;
    }
    on() {}
    async connect() {
      return {
        release() {},
        async query(text, values) {
          queries.push({ text, values });
          if (text.includes('waitlist_counts')) {
            return { rows: [{ used: s.used, reserved: s.reserved, cap: s.cap, env_marker: marker, pending: pending.length }] };
          }
          if (text.includes('waitlist_list')) return { rows: pending.slice(0, values[0]) };
          if (text.includes('waitlist_decide')) {
            decides.push({ ids: values[0], decision: values[1] });
            const ids = values[0];
            await new Promise(r => setImmediate(r));
            if (values[1] === 'approve') {
              const room = Math.max(s.cap - s.used - s.reserved, 0);
              const take = ids.slice(0, room);
              s.reserved += take.length;
              return { rows: [{ used: s.used, reserved: s.reserved, cap: s.cap, approved: take.length, rejected: 0, skipped: ids.length - take.length, approved_ids: take }] };
            }
            return { rows: [{ used: s.used, reserved: s.reserved, cap: s.cap, approved: 0, rejected: ids.length - 1, skipped: 1, approved_ids: [] }] };
          }
          return { rows: [] };
        },
      };
    }
    async end() {}
  }
  return { Pool, queries, decides, state: s, pools: () => pools };
}

async function run(argv, { env = {}, pool = fake() } = {}) {
  const out = [];
  const err = [];
  const code = await main({
    argv,
    env: { WAITLIST_OPS_DATABASE_URL: URL_OK, ...env },
    deps: { Pool: pool.Pool, stdout: t => out.push(t), stderr: t => err.push(t) },
  });
  return { code, out: out.join(''), err: err.join(''), all: out.join('') + err.join('') };
}

const WRITE = { DRY_RUN: 'false', CONFIRM: MARKER };

test('describeHostAndDatabase returns host and database only', () => {
  const text = describeHostAndDatabase(new URL(URL_OK));
  assert.equal(text, 'db.example.test/allye_hml');
  assert.ok(!text.includes(PASSWORD) && !text.includes('op'));
});

test('list prints short id, domain, date, source, priority and counts, read only', async () => {
  const pool = fake({ pending: [entry(1, { priority: true }), entry(2, { source: 'invite' })] });
  const r = await run(['list'], { pool });
  assert.equal(r.code, 0);
  assert.match(r.out, /00000001\s+corp\.example\s+2026-10-20\s+landing\s+priority/);
  assert.match(r.out, /00000002\s+corp\.example\s+2026-10-20\s+invite/);
  assert.ok(!r.out.includes(uuid(1)), 'full uuid is not printed');
  assert.match(r.out, /used: 3/);
  assert.match(r.out, /reserved: 1/);
  assert.match(r.out, /cap: 10/);
  assert.match(r.out, /pending: 2/);
  assert.equal(pool.decides.length, 0);
});

test('prints only host and database name, never credentials, local parts or the marker', async () => {
  const pool = fake({ pending: [entry(1)] });
  const r = await run(['list'], { pool, env: { CONFIRM: 'whatever' } });
  assert.match(r.out, /db\.example\.test\/allye_hml/);
  assert.ok(!r.all.includes(PASSWORD));
  assert.ok(!r.all.includes('op:'));
  assert.ok(!r.all.includes('postgresql://'));
  assert.ok(!EMAIL_LIKE.test(r.all), 'no email-like string');
});

test('dry-run approve calls no waitlist_decide and says what would happen with the room', async () => {
  const pool = fake({ pending: [entry(1), entry(2), entry(3)], state: { used: 3, reserved: 1, cap: 5 } });
  const r = await run(['approve', uuid(1), uuid(2), uuid(3)], { pool });
  assert.equal(r.code, 0);
  assert.equal(pool.decides.length, 0);
  assert.match(r.out, /dry run/i);
  assert.match(r.out, /would approve: 3/);
  assert.match(r.out, /room: 1/);
  assert.match(r.out, /at most 1/);
});

test('DRY_RUN=false without CONFIRM, or with a wrong one, refuses and changes nothing', async () => {
  for (const env of [{ DRY_RUN: 'false' }, { DRY_RUN: 'false', CONFIRM: 'prod' }, { DRY_RUN: 'true', CONFIRM: MARKER }]) {
    const pool = fake({ pending: [entry(1)] });
    const r = await run(['approve', uuid(1)], { pool, env });
    assert.equal(pool.decides.length, 0);
    if (env.DRY_RUN === 'true') assert.equal(r.code, 0);
    else {
      assert.notEqual(r.code, 0);
      assert.match(r.err, /refused: confirm_mismatch/);
    }
  }
});

test('an empty environment marker always refuses, even with an empty CONFIRM', async () => {
  const pool = fake({ pending: [entry(1)], marker: '' });
  const r = await run(['approve', uuid(1)], { pool, env: { DRY_RUN: 'false', CONFIRM: '' } });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /confirm_mismatch/);
  assert.equal(pool.decides.length, 0);
});

test('DRY_RUN=false with matching CONFIRM applies, reports skipped, used, reserved, cap and exits 0', async () => {
  const pool = fake({ pending: [entry(1), entry(2), entry(3)], state: { used: 3, reserved: 1, cap: 5 } });
  const r = await run(['approve', uuid(1), uuid(2), uuid(3)], { pool, env: WRITE });
  assert.equal(r.code, 0);
  assert.equal(pool.decides.length, 1);
  assert.equal(pool.decides[0].decision, 'approve');
  assert.match(r.out, /approved: 1/);
  assert.match(r.out, /rejected: 0/);
  assert.match(r.out, /skipped: 2/);
  assert.match(r.out, /used: 3/);
  assert.match(r.out, /reserved: 2/);
  assert.match(r.out, /cap: 5/);
  assert.match(r.out, /within a minute/);
  assert.ok(!r.all.includes(PASSWORD));
});

test('reject applies with matching CONFIRM and reports the rejected count', async () => {
  const pool = fake({ pending: [entry(1), entry(2)] });
  const r = await run(['reject', uuid(1), uuid(2)], { pool, env: WRITE });
  assert.equal(r.code, 0);
  assert.equal(pool.decides[0].decision, 'reject');
  assert.match(r.out, /rejected: 1/);
  assert.match(r.out, /skipped: 1/);
});

test('accepts a unique short-id prefix and resolves it to the full uuid', async () => {
  const pool = fake({ pending: [entry(1), entry(2)] });
  const r = await run(['approve', '00000002'], { pool, env: WRITE });
  assert.equal(r.code, 0);
  assert.deepEqual(pool.decides[0].ids, [uuid(2)]);
});

test('zero match, ambiguous prefix, too-short prefix and non-hex ids abort without deciding', async () => {
  const pending = [entry(1, {}), { ...entry(2), id: '0000000f-aaaa-4bbb-8ccc-000000000002' }, { ...entry(3), id: '0000000f-bbbb-4bbb-8ccc-000000000003' }];
  const cases = [
    ['deadbeef', /id_no_match/],
    ['0000000f', /id_ambiguous/],
    ['00000', /id_invalid/],
    ['zzzzzzzz', /id_invalid/],
  ];
  for (const [id, re] of cases) {
    const pool = fake({ pending });
    const r = await run(['approve', id], { pool, env: WRITE });
    assert.notEqual(r.code, 0, id);
    assert.match(r.err, re, id);
    assert.equal(pool.decides.length, 0);
  }
});

test('approve with no ids aborts', async () => {
  const pool = fake({ pending: [entry(1)] });
  const r = await run(['approve'], { pool, env: WRITE });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /no_ids/);
});

test('approve --next N takes the first N in list order', async () => {
  const pool = fake({ pending: [entry(7), entry(3), entry(9)], state: { cap: 100 } });
  const r = await run(['approve', '--next', '2'], { pool, env: WRITE });
  assert.equal(r.code, 0);
  assert.deepEqual(pool.decides[0].ids, [uuid(7), uuid(3)]);
});

test('more than 500 explicit ids are refused before any decide call', async () => {
  const ids = Array.from({ length: 501 }, (_, i) => uuid(i + 1));
  const pool = fake({ state: { used: 0, reserved: 0, cap: 5000 } });
  const r = await run(['approve', ...ids], { pool, env: WRITE });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /refused: ids_too_many/);
  assert.equal(pool.decides.length, 0);
  const ok = await run(['approve', ...ids.slice(0, 500)], { pool: fake({ state: { used: 0, reserved: 0, cap: 5000 } }), env: WRITE });
  assert.equal(ok.code, 0);
  assert.match(ok.out, /approved: 500/);
});

test('URL query parameters outside sslmode=require|verify-full are refused without echoing the URL', async () => {
  const base = `postgresql://op:${PASSWORD}@db.example.test:5432/allye_hml`;
  for (const q of ['host=evil.test', 'port=6543', 'sslmode=disable', 'options=-c%20x%3D1', 'application_name=x', 'sslmode=require&host=evil.test']) {
    const pool = fake();
    const r = await run(['list'], { pool, env: { WAITLIST_OPS_DATABASE_URL: `${base}?${q}` } });
    assert.notEqual(r.code, 0, q);
    assert.match(r.err, /url_params_not_allowed/, q);
    assert.equal(pool.pools(), 0);
    assert.ok(!r.all.includes(PASSWORD) && !r.all.includes('evil.test'));
  }
  for (const q of ['sslmode=require', 'sslmode=verify-full']) {
    const r = await run(['list'], { env: { WAITLIST_OPS_DATABASE_URL: `${base}?${q}` } });
    assert.equal(r.code, 0, q);
  }
});

test('source is printed only as a closed token; anything else shows ?', async () => {
  const pool = fake({ pending: [entry(1, { source: 'jane.doe@x.com' }), entry(2, { source: 'invite_2-b' })] });
  const r = await run(['list'], { pool });
  assert.ok(!r.all.includes('jane') && !r.all.includes('@'));
  assert.match(r.out, /00000001\s+corp\.example\s+2026-10-20\s+\?/);
  assert.match(r.out, /invite_2-b/);
});

test('every query is parameterized: constant text, values separate, ids never in the text', async () => {
  const pool = fake({ pending: [entry(1)] });
  await run(['approve', '00000001'], { pool, env: WRITE });
  for (const q of pool.queries) {
    assert.ok(!q.text.includes(uuid(1)) && !q.text.includes('00000001'));
    if (/waitlist_decide/.test(q.text)) {
      assert.equal(q.text.trim(), 'SELECT * FROM public.waitlist_decide($1::uuid[], $2::text)');
      assert.deepEqual(q.values, [[uuid(1)], 'approve']);
    }
    if (/waitlist_list/.test(q.text)) assert.match(q.text, /\$1/);
  }
  assert.ok(pool.queries.some(q => /statement_timeout/i.test(q.text)));
});

test('two concurrent runs each call waitlist_decide once and never exceed the room', async () => {
  const pending = [entry(1), entry(2), entry(3), entry(4)];
  const state = { used: 0, reserved: 0, cap: 3 };
  const pool = fake({ pending, state });
  const a = run(['approve', uuid(1), uuid(2)], { pool, env: WRITE });
  const b = run(['approve', uuid(3), uuid(4)], { pool, env: WRITE });
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.code, 0);
  assert.equal(rb.code, 0);
  assert.equal(pool.decides.length, 2);
  assert.ok(state.used + state.reserved <= state.cap);
});

test('transaction pooler URLs, a missing URL and a bad URL are refused before connecting', async () => {
  for (const url of [
    `postgresql://op:${PASSWORD}@db.example.test:6543/x`,
    `postgresql://op:${PASSWORD}@db.example.test:5432/x?pgbouncer=true`,
    `postgresql://op:${PASSWORD}@aws-0-eu.pooler.supabase.com:6543/postgres`,
    'not a url',
    '',
  ]) {
    const pool = fake();
    const r = await run(['list'], { pool, env: { WAITLIST_OPS_DATABASE_URL: url } });
    assert.notEqual(r.code, 0, url);
    assert.equal(pool.pools(), 0);
    assert.ok(!r.all.includes(PASSWORD));
  }
});

test('never falls back to DATABASE_URL', async () => {
  const pool = fake();
  const r = await run(['list'], { pool, env: { WAITLIST_OPS_DATABASE_URL: '', DATABASE_URL: URL_OK } });
  assert.notEqual(r.code, 0);
  assert.equal(pool.pools(), 0);
});

test('unknown command exits non-zero with usage; database errors print a closed token only', async () => {
  const pool = fake();
  const r = await run(['frobnicate'], { pool });
  assert.notEqual(r.code, 0);
  assert.match(r.err, /usage/i);

  class Boom {
    on() {}
    async connect() {
      throw Object.assign(new Error(`connect failed for ${URL_OK}`), { code: 'ECONNREFUSED' });
    }
    async end() {}
  }
  const r2 = await run(['list'], { pool: { Pool: Boom } });
  assert.notEqual(r2.code, 0);
  assert.ok(!r2.all.includes(PASSWORD));
  assert.match(r2.err, /ECONNREFUSED/);
});

test('output is sanitized: no password, no email-like string, control characters escaped', async () => {
  const pool = fake({ pending: [entry(1, { domain: 'corp.example\u001b[31m', source: 'a\nb' })] });
  const all = [];
  for (const argv of [['list'], ['approve', '00000001'], ['reject', '00000001']]) {
    const r = await run(argv, { pool, env: argv[0] === 'list' ? {} : WRITE });
    all.push(r.all);
  }
  const text = all.join('\n');
  assert.ok(!text.includes(PASSWORD));
  assert.ok(!EMAIL_LIKE.test(text));
  assert.ok(!text.includes('\u001b'));
});
