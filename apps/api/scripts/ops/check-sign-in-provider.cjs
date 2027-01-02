'use strict';

// Proves that the sign-in provider refuses public callers, so that only our API makes accounts and sends codes or links.
// Run by the operator in each environment before sign-up opens, and after every change of the provider settings.
//
// Usage (apps/api):
//   SUPABASE_URL=... SUPABASE_ANON_KEY=... SUPABASE_SERVICE_ROLE_KEY=... CONFIRM="<host of SUPABASE_URL>" \
//     node scripts/ops/check-sign-in-provider.cjs --mailbox <address you can read>
// It makes one test user with the secret key, asks the provider as a public caller would, and deletes what it made. The test
// addresses are <name>+check-...@<domain> of your mailbox. The provider does not tell whether it sent a mail: look into the
// mailbox afterwards, no message may have arrived.
// Exit code 0 only when every check passed. Output: the host and the checks; never a key, a password, a token or an address.

const { randomBytes } = require('node:crypto');

const TIMEOUT_MS = 30_000;
const PAGE_SIZE = 1000;
const MAX_PAGES = 100;
/** A number for tests only, which nobody owns. */
const TEST_PHONE = '15005550006';
const USAGE = 'usage: check-sign-in-provider --mailbox <address you can read>';

class Refusal extends Error {}

function mailboxOf(argv) {
  const match = argv.length === 2 && argv[0] === '--mailbox' ? /^([a-z0-9._-]+)@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i.exec(argv[1]) : null;
  if (!match) throw new Refusal(USAGE);
  return { name: match[1].toLowerCase(), domain: match[2].toLowerCase() };
}

function providerOrigin(env) {
  let url;
  try {
    url = new URL(env.SUPABASE_URL);
  } catch {
    throw new Refusal('SUPABASE_URL is missing or not a URL');
  }
  if (url.protocol !== 'https:') throw new Refusal('SUPABASE_URL must use https');
  return url;
}

function setting(env, name) {
  const value = String(env[name] || '').trim();
  if (!value) throw new Refusal(`${name} is missing`);
  return value;
}

const randomPassword = () => `${randomBytes(32).toString('base64url')}aA1!`;

async function main({ argv = process.argv.slice(2), env = process.env, deps = {} } = {}) {
  const fetch = deps.fetch || globalThis.fetch;
  const log = deps.log || (line => process.stdout.write(`${line}\n`));
  const fail = deps.fail || (line => process.stderr.write(`${line}\n`));
  let failed = 0;
  const result = (name, problem) => {
    if (problem) failed += 1;
    (problem ? fail : log)(problem ? `FAILED ${name}: ${problem}` : `ok ${name}`);
  };

  try {
    const mailbox = mailboxOf(argv);
    const provider = providerOrigin(env);
    const publicKey = setting(env, 'SUPABASE_ANON_KEY');
    const secretKey = setting(env, 'SUPABASE_SERVICE_ROLE_KEY');
    log(`provider: ${provider.host}`);
    if (env.CONFIRM !== provider.host) throw new Refusal('CONFIRM must be the host of SUPABASE_URL');

    const run = randomBytes(6).toString('hex');
    let serial = 0;
    const address = () => `${mailbox.name}+check-${run}-${(serial += 1)}@${mailbox.domain}`;
    const ours = email => typeof email === 'string' && email.startsWith(`${mailbox.name}+check-${run}-`) && email.endsWith(`@${mailbox.domain}`);

    /** { status: 0 } when the provider did not answer. */
    async function call(key, method, path, body, token = key) {
      const response = await fetch(`${provider.origin}/auth/v1${path}`, {
        method,
        headers: { apikey: key, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body && { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }).catch(() => null);
      if (!response) return { status: 0, body: {} };
      const answer = await response.json().catch(() => null);
      return { status: response.status, body: answer && typeof answer === 'object' ? answer : {} };
    }
    const asPublic = (method, path, body, token) => call(publicKey, method, path, body, token);
    const asServer = (method, path, body, token) => call(secretKey, method, path, body, token);

    /** Every user this run may have made. */
    async function madeUsers() {
      const found = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const { status, body } = await asServer('GET', `/admin/users?page=${page}&per_page=${PAGE_SIZE}`);
        if (status !== 200 || !Array.isArray(body.users)) throw new Refusal('the users could not be read');
        found.push(...body.users.filter(user => ours(user.email) || ours(user.new_email) || user.phone === TEST_PHONE));
        if (body.users.length < PAGE_SIZE) return found;
      }
      throw new Refusal('too many users to read');
    }

    // ---- settings ----
    const { status, body: settings } = await asPublic('GET', '/settings');
    if (status !== 200 || !settings.external) throw new Refusal('the settings could not be read');
    result('e-mail confirmation is on', settings.mailer_autoconfirm === false ? null : 'new addresses count as confirmed');
    result('Google and GitHub can make a user', settings.disable_signup === false && settings.external.google === true && settings.external.github === true ? null : 'sign-up or one of them is off');
    const others = Object.keys(settings.external).filter(name => settings.external[name] === true && !['google', 'github', 'email'].includes(name));
    result('no other way in is on', others.length === 0 ? null : others.join(', '));

    const known = address();
    const password = randomPassword();
    const extraIds = [];
    try {
      const made = await asServer('POST', '/admin/users', { email: known, password, email_confirm: true });
      if (made.status !== 200 || !made.body.id) throw new Refusal('the test user could not be made');

      // ---- what a public caller may not do ----
      // Only the refusal of the human check counts: another one, such as "wrong password", shows that the door is open.
      const refused = async (name, path, body, alsoFine = []) => {
        const answer = await asPublic('POST', path, body);
        if (answer.body.user?.id || (path === '/signup' && answer.body.id)) extraIds.push(answer.body.user?.id ?? answer.body.id);
        const code = String(answer.body.error_code ?? '');
        const closed = answer.status >= 400 && answer.status < 500 && answer.status !== 429 && ['captcha_failed', ...alsoFine].includes(code);
        result(`public ${name} is refused`, closed ? null : `status ${answer.status}${/^[a-z_]{1,60}$/.test(code) ? ` ${code}` : ''}`);
      };
      await refused('sign-up', '/signup', { email: address(), password: randomPassword() });
      await refused('sign-up with a made-up human check', '/signup', { email: address(), password: randomPassword(), gotrue_meta_security: { captcha_token: 'XXXX.DUMMY.TOKEN.XXXX' } });
      await refused('password sign-in', '/token?grant_type=password', { email: known, password });
      await refused('code for a new address', '/otp', { email: address(), create_user: true });
      await refused('code for a known address', '/otp', { email: known, create_user: false });
      await refused('link', '/magiclink', { email: known });
      await refused('recovery', '/recover', { email: known });
      await refused('resend of a confirmation', '/resend', { type: 'signup', email: known });
      await refused('resend of an address change', '/resend', { type: 'email_change', email: known });
      await refused('anonymous sign-in', '/signup', { data: {} }, ['anonymous_provider_disabled']);
      await refused('phone sign-up', '/signup', { phone: `+${TEST_PHONE}`, password: randomPassword() }, ['phone_provider_disabled']);
      await refused('phone code', '/otp', { phone: `+${TEST_PHONE}`, create_user: true }, ['phone_provider_disabled']);

      // ---- what our server must still do ----
      const session = await asServer('POST', '/token?grant_type=password', { email: known, password });
      const token = session.body.access_token;
      result('our server signs in with a password', session.status === 200 && token ? null : `status ${session.status}`);

      // The provider may take the request, but without a mail nobody can confirm it
      if (token) await asPublic('PUT', '/user', { email: address() }, token);
      const after = token ? await asServer('GET', `/admin/users/${encodeURIComponent(made.body.id)}`) : null;
      result('a signed-in person cannot change the address alone', after?.status === 200 && after.body.email === known ? null : 'the address changed or could not be read');

      const strangers = (await madeUsers()).filter(user => user.id !== made.body.id);
      result('no user was made', strangers.length === 0 && extraIds.length === 0 ? null : `${new Set([...strangers.map(user => user.id), ...extraIds]).size} users`);
    } finally {
      const ids = new Set([...(await madeUsers().catch(() => [])).map(user => user.id), ...extraIds]);
      let left = 0;
      for (const id of ids) {
        const { status: deleted } = await asServer('DELETE', `/admin/users/${encodeURIComponent(id)}`);
        if (deleted !== 200 && deleted !== 404) left += 1;
      }
      result('the test users are deleted', ids.size > 0 && left === 0 ? null : 'look for users with +check- in the address');
    }
    log('now look into the mailbox: no message may have arrived');
    return failed === 0 ? 0 : 1;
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
