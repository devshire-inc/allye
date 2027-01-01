'use strict';

// Run: node --test scripts/ops/end-passwords.test.cjs (no network: the API and the provider are fakes)

const test = require('node:test');
const assert = require('node:assert/strict');
const { main } = require('./end-passwords.cjs');

const KEY = 'service-key-sentinel';
const ENV = { API_URL: 'https://api.example.test', SUPABASE_URL: 'https://ref.example.test', SUPABASE_SERVICE_ROLE_KEY: KEY };
const WRITE = { ...ENV, DRY_RUN: 'false', CONFIRM: 'api.example.test ref.example.test' };
const people = count => Array.from({ length: count }, (_, i) => ({ id: `id-${i}`, email: `p${i}@example.test`, password: `old-${i}`, app_metadata: { provider: 'email' } }));
const reply = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers });

async function run({ env = WRITE, argv = [], users = people(3), ended = true, broken = () => false, total, onPut } = {}) {
  const calls = [];
  const lines = [];
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const call = { method: init.method || 'GET', path: url.pathname, host: url.host, headers: init.headers, body: init.body && JSON.parse(init.body) };
    calls.push(call);
    if (broken(call, calls)) return reply(500, { msg: 'p0@example.test' });
    if (url.pathname === '/api/auth/login') return ended ? reply(410, { success: false, error: { code: 'PASSWORDS_ENDED' } }) : reply(400, { code: 'VALIDATION_FAILED' });
    assert.equal(init.headers.authorization, `Bearer ${KEY}`);
    if (call.method === 'PUT') {
      const user = users.find(u => url.pathname.endsWith(`/${u.id}`));
      if (!user) return reply(404, {});
      user.password = call.body.password;
      Object.assign(user.app_metadata, call.body.app_metadata);
      onPut?.(users);
      return reply(200, user);
    }
    const page = Number(url.searchParams.get('page'));
    const size = Number(url.searchParams.get('per_page'));
    return reply(200, { users: users.slice((page - 1) * size, page * size) }, { 'x-total-count': String(total ?? users.length) });
  };
  const deps = { fetch, sleep: async () => {}, now: () => new Date('2027-02-01T10:00:00Z'), log: l => lines.push(l), fail: l => lines.push(l) };
  const code = await main({ argv, env, deps });
  return { code, calls, users, out: lines.join('\n'), puts: calls.filter(c => c.method === 'PUT') };
}

test('the default is a dry run: it counts and changes nothing', async () => {
  for (const env of [ENV, { ...WRITE, DRY_RUN: 'true' }, { ...WRITE, DRY_RUN: undefined }]) {
    const r = await run({ env });
    assert.equal(r.puts.length, 0);
    assert.equal(r.code, 2);
    assert.match(r.out, /^api: api\.example\.test\nprovider: ref\.example\.test\n/);
    assert.match(r.out, /accounts: 3\nto replace: 3\ndry run/);
  }
});

test('without the right confirmation nothing is called', async () => {
  for (const CONFIRM of [undefined, '', 'yes', 'api.example.test', 'ref.example.test', 'ref.example.test api.example.test', 'other.example.test ref.example.test', 'api.example.test other.example.test']) {
    const r = await run({ env: { ...WRITE, CONFIRM } });
    assert.deepEqual([r.code, r.calls.length], [1, 0]);
  }
});

test('refuses while the API still takes passwords, or cannot be asked', async () => {
  for (const options of [{ ended: false }, { broken: c => c.path === '/api/auth/login' }]) {
    const r = await run(options);
    assert.equal(r.code, 1);
    assert.ok(r.calls.every(c => c.path === '/api/auth/login'));
  }
});

test('replaces every password over many pages, each with another long random one', async () => {
  const r = await run({ users: people(450) });
  assert.equal(r.code, 0);
  const passwords = r.users.map(u => u.password);
  assert.equal(new Set(passwords).size, 450);
  assert.ok(passwords.every(p => p.length >= 43 && p.length <= 72 && /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p) && /[^A-Za-z0-9]/.test(p)));
  assert.deepEqual(Object.keys(r.puts[0].body).sort(), ['app_metadata', 'password']);
  assert.equal(r.users[0].app_metadata.provider, 'email');
  assert.match(r.out, /replaced: 450\nleft: 0/);
});

test('safe to repeat: done accounts are skipped, and --since does older ones again', async () => {
  const { users } = await run();
  assert.equal((await run({ users })).puts.length, 0);
  assert.equal((await run({ users, env: ENV })).code, 0);
  assert.equal((await run({ users, argv: ['--since', '2027-01-31T00:00:00Z'] })).puts.length, 0);
  users[1].app_metadata.password_ended_at = '2027-01-01T00:00:00Z';
  assert.equal((await run({ users, argv: ['--since', '2027-01-31T00:00:00Z'] })).puts.length, 1);
});

test('fails while one account is left, and the next run finishes', async () => {
  const first = await run({ broken: c => c.method === 'PUT' && c.path.endsWith('id-1') });
  assert.equal(first.code, 1);
  assert.match(first.out, /replaced: 2\nleft: 1/);
  const second = await run({ users: first.users });
  assert.deepEqual([second.code, second.puts.length], [0, 1]);
});

test('an account made during the run counts as left', async () => {
  let added = false;
  const r = await run({ onPut: users => { if (!added) users.push({ id: 'id-new', app_metadata: {} }); added = true; } });
  assert.equal(r.code, 1);
  assert.match(r.out, /left: 1/);
});

test('a list that cannot be read or is not complete is refused', async () => {
  for (const options of [{ broken: c => c.method === 'GET' }, { total: 4 }, { total: '' }]) {
    const r = await run(options);
    assert.deepEqual([r.code, r.puts.length], [1, 0]);
  }
});

test('a short failure of the provider is tried again', async () => {
  let failed = 0;
  const r = await run({ broken: c => c.method === 'PUT' && failed++ < 2 });
  assert.equal(r.code, 0);
});

test('bad input is refused before any call', async () => {
  for (const options of [{ argv: ['--all'] }, { argv: ['--since', 'soon'] }, { env: { ...WRITE, SUPABASE_URL: 'http://ref.example.test' } }, { env: { ...WRITE, API_URL: '' } }, { env: { ...WRITE, SUPABASE_SERVICE_ROLE_KEY: ' ' } }]) {
    const r = await run(options);
    assert.deepEqual([r.code, r.calls.length], [1, 0]);
  }
});

test('the output has counts only: no id, address, password or key', async () => {
  const r = await run({ broken: c => c.method === 'PUT' && c.path.endsWith('id-1') });
  const secrets = [KEY, '@', 'id-', ...r.users.map(u => u.password)];
  for (const secret of secrets) assert.ok(!r.out.includes(secret));
});
