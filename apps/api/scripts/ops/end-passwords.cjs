'use strict';

// Replaces the password of every account at the sign-in provider with a random one that nobody knows and that is not kept.
// This cannot be undone. Run by the operator after AUTH_PASSWORDS_ENDED is on and every other way to sign in was proved to work.
//
// Usage (apps/api):
//   API_URL=... SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/ops/end-passwords.cjs [--since <ISO time>]
//   bun run passwords:end
// Dry run by default: it only counts. It replaces only with DRY_RUN=false AND CONFIRM="<host of API_URL> <host of SUPABASE_URL>",
// so that the API that was asked and the provider that is changed are both named.
// It refuses while the API at API_URL still takes passwords: POST /api/auth/login must answer 410 PASSWORDS_ENDED.
// Safe to repeat: an account that is done carries the time in its app_metadata and is skipped. With --since, accounts done
// before that time are done again; use it when passwords were allowed again in between.
// Exit code 0 only when nothing is left. Output: the two hosts and counts; never an id, an address, a password or a key.

const { randomBytes } = require('node:crypto');

const MARK = 'password_ended_at';
const PAGE_SIZE = 200;
const TRIES = 5;
const TIMEOUT_MS = 30_000;
const USAGE = 'usage: end-passwords [--since <ISO time>]';

class Refusal extends Error {}

function parseArgs(argv) {
  if (argv.length === 0) return { since: 0 };
  const since = argv.length === 2 && argv[0] === '--since' ? Date.parse(argv[1]) : NaN;
  if (Number.isNaN(since)) throw new Refusal(USAGE);
  return { since };
}

function origin(env, name) {
  let url;
  try {
    url = new URL(env[name]);
  } catch {
    throw new Refusal(`${name} is missing or not a URL`);
  }
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Refusal(`${name} must use https`);
  return url;
}

/** Letters of both cases, digits and a symbol, so that it passes every password policy; at most 72 bytes. */
const randomPassword = () => `${randomBytes(32).toString('base64url')}aA1!`;

async function main({ argv = process.argv.slice(2), env = process.env, deps = {} } = {}) {
  const fetch = deps.fetch || globalThis.fetch;
  const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const now = deps.now || (() => new Date());
  const log = deps.log || (line => process.stdout.write(`${line}\n`));
  const fail = deps.fail || (line => process.stderr.write(`${line}\n`));

  /** One request; a full provider or a broken connection is tried again. The cause is never printed: it can hold a URL. */
  async function call(url, init) {
    for (let attempt = 1; ; attempt += 1) {
      const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => null);
      if (response && response.status !== 429 && response.status < 500) return response;
      if (attempt === TRIES) return response;
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }

  try {
    const { since } = parseArgs(argv);
    const api = origin(env, 'API_URL');
    const provider = origin(env, 'SUPABASE_URL');
    const key = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
    if (!key) throw new Refusal('SUPABASE_SERVICE_ROLE_KEY is missing');
    const write = env.DRY_RUN === 'false';
    log(`api: ${api.host}`);
    log(`provider: ${provider.host}`);
    log(`mode: ${write ? 'replace' : 'dry run'}`);
    if (write && env.CONFIRM !== `${api.host} ${provider.host}`) throw new Refusal('CONFIRM must be "<host of API_URL> <host of SUPABASE_URL>"');

    const login = await call(new URL('/api/auth/login', api), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const answer = login && login.status === 410 ? await login.json().catch(() => null) : null;
    if (!JSON.stringify(answer ?? '').includes('"PASSWORDS_ENDED"')) throw new Refusal('the API still takes passwords: turn AUTH_PASSWORDS_ENDED on first');

    const headers = { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' };
    const users = new URL('/auth/v1/admin/users', provider);
    const done = user => Date.parse(user.app_metadata?.[MARK]) >= since;

    /** Ids of the accounts that still need it. Refuses a list that is shorter than the provider says. */
    async function left() {
      const all = new Map();
      let total;
      for (let page = 1; ; page += 1) {
        const response = await call(`${users}?page=${page}&per_page=${PAGE_SIZE}`, { headers });
        const body = response && response.ok ? await response.json().catch(() => null) : null;
        if (!Array.isArray(body?.users)) throw new Refusal('the accounts could not be read');
        total = Number(response.headers.get('x-total-count') || NaN);
        if (body.users.length === 0) break;
        for (const user of body.users) all.set(user.id, user);
      }
      if (!(all.size >= total)) throw new Refusal('the list of accounts is not complete; run it again');
      return { total: all.size, ids: [...all.values()].filter(user => !done(user)).map(user => user.id) };
    }

    const before = await left();
    log(`accounts: ${before.total}`);
    log(`to replace: ${before.ids.length}`);
    if (!write) {
      log('dry run: nothing was changed');
      return before.ids.length === 0 ? 0 : 2;
    }

    let replaced = 0;
    for (const id of before.ids) {
      const response = await call(`${users}/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ password: randomPassword(), app_metadata: { [MARK]: now().toISOString() } }),
      });
      if (response && response.ok) replaced += 1;
    }
    // Read again: accounts made meanwhile count too
    const after = await left();
    log(`replaced: ${replaced}`);
    log(`left: ${after.ids.length}`);
    if (after.ids.length > 0) {
      fail('not finished: run it again');
      return 1;
    }
    return 0;
  } catch (error) {
    fail(`refused: ${error instanceof Refusal ? error.message : 'unexpected error'}`);
    return 1;
  }
}

module.exports = { main };

if (require.main === module) {
  main().then(code => {
    process.exitCode = code;
  });
}
