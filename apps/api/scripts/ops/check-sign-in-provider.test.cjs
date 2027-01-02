'use strict';

// Run: node --test scripts/ops/check-sign-in-provider.test.cjs (no network: the provider is a fake)

const test = require('node:test');
const assert = require('node:assert/strict');
const { main } = require('./check-sign-in-provider.cjs');

const SECRET = 'secret-key-sentinel';
const PUBLIC = 'public-key-sentinel';
const ENV = { SUPABASE_URL: 'https://ref.example.test', SUPABASE_ANON_KEY: PUBLIC, SUPABASE_SERVICE_ROLE_KEY: SECRET, CONFIRM: 'ref.example.test' };
const ARGV = ['--mailbox', 'operator@example.test'];
const reply = (status, body) => new Response(JSON.stringify(body), { status });
const error = (status, code) => reply(status, { code: status, error_code: code, msg: 'operator@example.test' });

const HOOK_REFUSAL = { code: 403, msg: 'New accounts are made by the server only.' };

/** A provider that behaves like the real one: the human check comes before everything else and is not asked of the secret key. */
async function run({ env = ENV, argv = ARGV, captcha = true, hook = true, settings = {}, external = {}, autoChange = false, before = () => null } = {}) {
  const users = new Map([['old', { id: 'old', email: 'somebody@example.test' }]]);
  const calls = [];
  const lines = [];
  let serial = 0;
  const add = user => (users.set(`id-${(serial += 1)}`, { id: `id-${serial}`, ...user }), users.get(`id-${serial}`));
  const fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace('/auth/v1', '');
    const body = init.body ? JSON.parse(init.body) : {};
    const key = init.headers.apikey;
    const token = init.headers.authorization.replace('Bearer ', '');
    const call = { method: init.method, path, search: url.search, body, key };
    calls.push(call);
    const forced = before(call, calls);
    if (forced) return forced;
    if (path === '/settings') return reply(200, { disable_signup: false, mailer_autoconfirm: false, ...settings, external: { google: true, github: true, email: true, phone: false, anonymous_users: false, ...external } });
    if (path.startsWith('/admin/')) {
      if (key !== SECRET) return error(401, 'no_authorization');
      const id = path.split('/')[3];
      if (init.method === 'POST') return reply(200, add({ email: body.email, password: body.password }));
      if (init.method === 'DELETE') return users.delete(id) ? reply(200, {}) : error(404, 'user_not_found');
      if (id) return users.has(id) ? reply(200, users.get(id)) : error(404, 'user_not_found');
      return reply(200, { users: [...users.values()] });
    }
    if (path === '/user') {
      const user = users.get(token.replace('token-of-', ''));
      if (!user) return error(403, 'bad_jwt');
      user[autoChange ? 'email' : 'new_email'] = body.email;
      return reply(200, user);
    }
    if (captcha && key !== SECRET) return error(400, 'captcha_failed');
    if (path === '/signup' && hook && !body.phone && !body.data) return reply(403, HOOK_REFUSAL);
    if (path === '/signup') return reply(200, { user: add({ email: body.email }) });
    if (path === '/token') {
      const user = [...users.values()].find(u => u.email === body.email && u.password === body.password);
      return user ? reply(200, { access_token: `token-of-${user.id}`, user }) : error(400, 'invalid_credentials');
    }
    if (path === '/otp' && body.create_user) add({ email: body.email, phone: body.phone?.replace('+', '') });
    return reply(200, {});
  };
  const code = await main({ argv, env, deps: { fetch, log: l => lines.push(l), fail: l => lines.push(l) } });
  return { code, calls, users, out: lines.join('\n'), failed: lines.filter(l => l.startsWith('FAILED')).map(l => l.slice(7).split(':')[0]) };
}

test('a closed provider passes, and nothing of the run is left', async () => {
  const r = await run();
  assert.deepEqual([r.code, r.failed], [0, []]);
  assert.deepEqual([...r.users.keys()], ['old']);
  assert.match(r.out, /^provider: ref\.example\.test\n/);
  assert.match(r.out, /look into the mailbox: no message may have arrived$/);
});

test('every public door is tried with the public key and without a human check', async () => {
  const { calls } = await run();
  const tried = calls.filter(c => c.key === PUBLIC && c.method === 'POST').map(c => `${c.path}${c.search} ${Object.keys(c.body).filter(k => k !== 'password' && k !== 'create_user').join(',')}`);
  assert.deepEqual(tried, [
    '/signup email', '/signup email,gotrue_meta_security', '/token?grant_type=password email', '/otp email', '/otp email', '/magiclink email', '/recover email',
    '/resend type,email', '/resend type,email', '/signup data', '/signup phone', '/otp phone',
  ]);
  const made = calls.find(c => c.path === '/admin/users' && c.method === 'POST').body;
  assert.deepEqual(calls.find(c => c.path === '/token' && c.key === PUBLIC).body, { email: made.email, password: made.password });
  for (const { body } of calls) for (const email of [body.email].filter(Boolean)) assert.match(email, /^operator\+check-[0-9a-f]{12}-\d+@example\.test$/);
});

test('a provider without the human check fails every public door, and the users it made are deleted', async () => {
  const r = await run({ captcha: false, hook: false });
  assert.equal(r.code, 1);
  assert.equal(r.failed.filter(name => name.startsWith('public ')).length, 12);
  assert.ok(r.failed.includes('no user was made'));
  assert.deepEqual([...r.users.keys()], ['old']);
});

test('only the refusal of the human check counts: a wrong password, a full limit or no answer does not', async () => {
  for (const answer of [() => error(400, 'invalid_credentials'), () => error(429, 'over_request_rate_limit'), () => error(429, 'captcha_failed'), () => error(500, 'captcha_failed'), () => Promise.reject(new Error('down'))]) {
    const r = await run({ before: c => (c.path === '/token' && c.key === PUBLIC ? answer() : null) });
    assert.deepEqual([r.code, r.failed], [1, ['public password sign-in is refused']]);
  }
});

test('anonymous and phone sign-in may also be switched off', async () => {
  const off = c => c.key === PUBLIC && (c.body.phone ? error(400, 'phone_provider_disabled') : c.path === '/signup' && c.body.data ? error(422, 'anonymous_provider_disabled') : null);
  assert.equal((await run({ before: off })).code, 0);
});

test('fails when the settings are wrong', async () => {
  for (const [options, name] of [
    [{ settings: { mailer_autoconfirm: true } }, 'e-mail confirmation is on'],
    [{ settings: { mailer_autoconfirm: undefined } }, 'e-mail confirmation is on'],
    [{ settings: { disable_signup: true } }, 'Google and GitHub can make a user'],
    [{ external: { github: false } }, 'Google and GitHub can make a user'],
    [{ external: { anonymous_users: true } }, 'no other way in is on'],
    [{ external: { gitlab: true } }, 'no other way in is on'],
  ]) {
    const r = await run(options);
    assert.deepEqual([r.code, r.failed], [1, [name]]);
  }
});

test('fails when a signed-in person changes the address without a confirmation', async () => {
  const r = await run({ autoChange: true });
  assert.deepEqual([r.code, r.failed.includes('a signed-in person cannot change the address alone')], [1, true]);
  assert.deepEqual([...r.users.keys()], ['old']);
});

test('the address change needs a clear answer: taken but not done, or refused (S-13)', async () => {
  const name = 'a signed-in person cannot change the address alone';
  const change = answer => run({ before: c => (c.method === 'PUT' ? answer() : null) });
  assert.match((await run()).out, new RegExp(`^ok ${name} \\(status 200\\)$`, 'm'));
  const refused = await change(() => error(422, 'email_exists'));
  assert.equal(refused.code, 0);
  assert.match(refused.out, new RegExp(`^ok ${name} \\(status 422 email_exists\\)$`, 'm'));
  for (const [answer, status] of [[() => Promise.reject(new Error('down')), 0], [() => error(429, 'over_request_rate_limit'), 429], [() => error(500, 'unexpected_failure'), 500]]) {
    const r = await change(answer);
    assert.deepEqual([r.code, r.failed], [1, [name]]);
    assert.match(r.out, new RegExp(`^FAILED ${name}: no clear answer, status ${status}`, 'm'));
  }
});

test('the hook is asked once, with the secret key, and only its own refusal counts (S-14)', async () => {
  const name = 'the before-user-created hook refuses an e-mail sign-up';
  const hooked = c => c.path === '/signup' && c.key === SECRET;
  const good = await run();
  assert.equal(good.calls.filter(hooked).length, 1);
  assert.match(good.out, new RegExp(`^ok ${name}$`, 'm'));
  const open = await run({ hook: false });
  assert.deepEqual([open.code, open.failed, [...open.users.keys()]], [1, [name, 'no user was made'], ['old']]);
  for (const answer of [
    () => error(400, 'captcha_failed'), () => error(422, 'signup_disabled'), () => error(403, 'x'), () => error(429, 'over_request_rate_limit'), () => error(500, 'unexpected_failure'),
    () => reply(500, HOOK_REFUSAL), () => Promise.reject(new Error('down')),
  ]) {
    const r = await run({ before: c => (hooked(c) ? answer() : null) });
    assert.deepEqual([r.code, r.failed], [1, [name]]);
  }
});

test('fails when our server cannot sign in with a password', async () => {
  const r = await run({ before: c => (c.path === '/token' && c.key === SECRET ? error(400, 'captcha_failed') : null) });
  assert.equal(r.code, 1);
  assert.ok(r.failed.includes('our server signs in with a password'));
});

test('says so when a test user could not be deleted', async () => {
  const r = await run({ before: c => (c.method === 'DELETE' ? error(500, 'unexpected_failure') : null) });
  assert.deepEqual([r.code, r.failed], [1, ['the test users are deleted']]);
});

test('without the right arguments, settings or confirmation nothing is called', async () => {
  for (const options of [
    { argv: [] }, { argv: ['--mailbox', 'nobody'] }, { argv: ['--mailbox', 'a+b@example.test'] }, { env: { ...ENV, CONFIRM: undefined } }, { env: { ...ENV, CONFIRM: 'other.example.test' } },
    { env: { ...ENV, SUPABASE_URL: 'http://ref.example.test' } }, { env: { ...ENV, SUPABASE_URL: 'x' } }, { env: { ...ENV, SUPABASE_ANON_KEY: ' ' } }, { env: { ...ENV, SUPABASE_SERVICE_ROLE_KEY: '' } },
  ]) {
    const r = await run(options);
    assert.deepEqual([r.code, r.calls.length], [1, 0]);
    assert.match(r.out, /refused: /);
  }
});

test('stops before any test when settings or users cannot be read or made', async () => {
  for (const broken of [c => c.path === '/settings', c => c.path === '/admin/users' && c.method === 'POST']) {
    const r = await run({ before: c => (broken(c) ? error(500, 'x') : null) });
    assert.equal(r.code, 1);
    assert.equal(r.calls.some(c => c.key === PUBLIC && c.method === 'POST'), false);
  }
});

test('prints no key, password, token or address', async () => {
  for (const options of [{}, { captcha: false, hook: false }, { before: c => (c.path === '/recover' ? error(400, 'operator@example.test') : null) }]) {
    const r = await run(options);
    for (const secret of [SECRET, PUBLIC, 'operator', 'token-of-', ...r.calls.map(c => c.body.password).filter(Boolean)]) assert.equal(r.out.includes(secret), false, secret);
  }
});
