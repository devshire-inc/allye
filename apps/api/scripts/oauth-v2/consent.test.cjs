const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, createHash } = require('node:crypto');
const { startProviderFixture } = require('./provider-fixture.cjs');
const { ids } = require('./fixtures.cjs');

const webSecret = 'oauth-test-web-identity-secret';

test('real consent binds identity, tenant, cookie and one atomic decision', async t => {
  const f = await startProviderFixture(t, { interactions: true, webSecret });
  const client = await (await f.register()).json();
  const access = (userId = ids.user, mfaVerifiedAt) => f.webTokens.access(userId, { mfaVerifiedAt });
  const token = await access();
  async function begin() {
    const verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: 'http://127.0.0.1:39991/callback', response_type: 'code', scope: 'mcp:tools', resource: f.resource, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    const response = await fetch(`${f.issuer}/authorize?${params}`, { redirect: 'manual' });
    assert.equal(response.status, 303);
    const url = response.headers.get('location');
    return { url, uid: new URL(url).pathname.split('/').at(-1), cookies: response.headers.getSetCookie().map(cookie => cookie.split(';', 1)[0]).join('; ') };
  }
  async function details(interaction, bearer = token, cookies = interaction.cookies) {
    return fetch(`${interaction.url}/details`, { headers: { Authorization: `Bearer ${bearer}`, Cookie: cookies, Origin: 'http://127.0.0.1:3000' } });
  }
  async function decide(interaction, body, bearer = token, origin = 'http://127.0.0.1:3000') {
    return fetch(`${interaction.url}/decision`, { method: 'POST', headers: { Authorization: `Bearer ${bearer}`, Cookie: interaction.cookies, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }

  const a = await begin();
  const b = await begin();
  const aResponse = await details(a);
  assert.equal(aResponse.status, 200);
  const viewA = await aResponse.json();
  const viewB = await (await details(b)).json();
  assert.equal(viewA.interaction_uid, a.uid);
  assert.deepEqual(new Set(viewA.eligible_tenants.map(tenant => tenant.id)), new Set([ids.tenantA, ids.tenantB]));
  assert.equal((await details(a, token, b.cookies)).status, 400);
  const refreshIdentity = await f.webTokens.refresh(ids.user, ids.tenantA);
  assert.equal((await details(a, refreshIdentity)).status, 401);
  assert.equal((await decide(a, { decision: 'approve', tenant_id: ids.tenantA, csrf_token: viewB.csrf_token })).status, 400);
  assert.equal((await decide(a, { decision: 'approve', tenant_id: ids.tenantA, csrf_token: viewA.csrf_token, resource: f.otherResource })).status, 400);
  assert.equal((await decide(a, { decision: 'approve', tenant_id: ids.tenantA, csrf_token: viewA.csrf_token }, token, 'https://evil.example.invalid')).status, 403);
  await f.database.query('UPDATE tenants SET mfa_required=true WHERE id=$1', [ids.tenantB]);
  const mfaRequired = await decide(b, { decision: 'approve', tenant_id: ids.tenantB, csrf_token: viewB.csrf_token });
  assert.equal(mfaRequired.status, 403);
  assert.equal((await mfaRequired.json()).error, 'mfa_required');
  const secondFactor = await access(ids.user, new Date().toISOString());
  const freshViewB = await (await details(b, secondFactor)).json();
  const approveB = await decide(b, { decision: 'approve', tenant_id: ids.tenantB, csrf_token: freshViewB.csrf_token }, secondFactor);
  assert.equal(approveB.status, 200);
  const approvals = await Promise.all([decide(a, { decision: 'approve', tenant_id: ids.tenantA, csrf_token: viewA.csrf_token }, secondFactor), decide(a, { decision: 'approve', tenant_id: ids.tenantA, csrf_token: viewA.csrf_token }, secondFactor)]);
  assert.equal(approvals.filter(response => response.status === 200).length, 1);
  assert.equal(approvals.filter(response => response.status === 400).length, 1);
  const granted = await f.grants.listOwned(ids.user, undefined, undefined, 100);
  assert.equal(granted.items.length, 2);
  assert.deepEqual(new Set(granted.items.map(grant => grant.tenantId)), new Set([ids.tenantA, ids.tenantB]));
  assert(granted.items.every(grant => grant.expiresAt - grant.createdAt === 7776000000));
  const redirect = (await approveB.json()).redirect_uri;
  assert.equal(new URL(redirect).origin, new URL(f.issuer).origin);
  assert(new URL(redirect).pathname.startsWith('/oauth/v2/authorize/'));
  const denied = await begin();
  const deniedView = await (await details(denied)).json();
  assert.equal((await decide(denied, { decision: 'deny', csrf_token: deniedView.csrf_token })).status, 200);
  assert.equal((await f.grants.listOwned(ids.user, undefined, undefined, 100)).items.length, 2);
  await f.database.query('UPDATE tenants SET mfa_required=false WHERE id=$1', [ids.tenantB]);
  const retryable = await begin();
  const retryView = await (await details(retryable)).json();
  await f.database.query(`CREATE FUNCTION oauth_consent_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'controlled consent failure'; END $$`);
  await f.database.query('CREATE TRIGGER oauth_consent_failure BEFORE INSERT ON oauth_grants FOR EACH ROW EXECUTE FUNCTION oauth_consent_failure()');
  try {
    const response = await decide(retryable, { decision: 'approve', tenant_id: ids.tenantA, csrf_token: retryView.csrf_token });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: 'temporarily_unavailable' });
    assert.equal((await f.grants.listOwned(ids.user, undefined, undefined, 100)).items.length, 2);
  } finally {
    await f.database.query('DROP TRIGGER oauth_consent_failure ON oauth_grants');
    await f.database.query('DROP FUNCTION oauth_consent_failure()');
  }
  assert.equal((await decide(retryable, { decision: 'approve', tenant_id: ids.tenantA, csrf_token: retryView.csrf_token })).status, 200);
  const sameTuple = (await f.grants.listOwned(ids.user, ids.tenantA, undefined, 100)).items;
  assert.equal(sameTuple.length, 2);
  assert.notEqual(sameTuple[0].id, sameTuple[1].id);

  const switched = await begin();
  const originalView = await (await details(switched)).json();
  const otherToken = await access(ids.otherUser);
  const otherView = await (await details(switched, otherToken)).json();
  assert.deepEqual(otherView.eligible_tenants, []);
  assert.equal((await decide(switched, { decision: 'approve', tenant_id: ids.tenantA, csrf_token: originalView.csrf_token })).status, 400);
  assert.equal((await decide(switched, { decision: 'approve', tenant_id: ids.tenantB, csrf_token: otherView.csrf_token }, otherToken)).status, 403);
  await f.database.query(`UPDATE oauth_provider_artifacts SET expires_at=CURRENT_TIMESTAMP - INTERVAL '1 second' WHERE model='Interaction' AND id_hash=$1`, [createHash('sha256').update(switched.uid).digest('hex')]);
  assert.equal((await details(switched)).status, 400);
  assert(!f.logs.some(line => line.includes(token) || line.includes(viewA.csrf_token) || line.includes(a.uid)));
});

test('ALY-337 AC-07, AC-08: a person with an own second factor needs a code of the last 2 hours to approve, not to refuse', async t => {
  const f = await startProviderFixture(t, { interactions: true, webSecret });
  const client = await (await f.register()).json();
  const hoursAgo = hours => new Date(Date.now() - hours * 3600000).toISOString();
  const none = await f.webTokens.access(ids.user);
  async function begin() {
    const verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: 'http://127.0.0.1:39991/callback', response_type: 'code', scope: 'mcp:tools', resource: f.resource, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    const response = await fetch(`${f.issuer}/authorize?${params}`, { redirect: 'manual' });
    const url = response.headers.get('location');
    const headers = { Cookie: response.headers.getSetCookie().map(cookie => cookie.split(';', 1)[0]).join('; '), Origin: 'http://127.0.0.1:3000' };
    const view = await (await fetch(`${url}/details`, { headers: { ...headers, Authorization: `Bearer ${none}` } })).json();
    return async (bearer, decision) => {
      const response = await fetch(`${url}/decision`, { method: 'POST', headers: { ...headers, Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...decision, csrf_token: view.csrf_token }) });
      return [response.status, (await response.json()).error];
    };
  }
  const connections = async () => (await f.grants.listOwned(ids.user, undefined, undefined, 100)).items.length;
  const approve = { decision: 'approve', tenant_id: ids.tenantA };

  f.readFactorsWith(async () => { throw new Error('provider down'); });
  const decide = await begin();
  assert.deepEqual(await decide(none, approve), [503, 'temporarily_unavailable']);
  f.readFactorsWith(async () => ({ factors: [{ factor_type: 'totp', status: 'verified' }] }));
  assert.deepEqual(await decide(none, approve), [403, 'mfa_required']);
  assert.deepEqual(await decide(await f.webTokens.access(ids.user, { mfaVerifiedAt: hoursAgo(2.1) }), approve), [403, 'mfa_required']);
  assert.equal(await connections(), 0);
  assert.deepEqual(await decide(await f.webTokens.access(ids.user, { mfaVerifiedAt: hoursAgo(1.9) }), approve), [200, undefined]);
  assert.equal(await connections(), 1);
  assert.deepEqual(await (await begin())(none, { decision: 'deny' }), [200, undefined]);
  assert.equal(await connections(), 1);
});

test('AC-06 consent details expose the hostname of the validated redirect URI', async t => {
  const f = await startProviderFixture(t, { interactions: true, webSecret });
  const token = await f.webTokens.access(ids.user);
  async function hostFor(redirectUri, application_type = 'native') {
    const registration = await f.register({ redirect_uris: [redirectUri], application_type });
    if (registration.status !== 201) return { registered: false };
    const client = await registration.json();
    const verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({ client_id: client.client_id, redirect_uri: redirectUri, response_type: 'code', scope: 'mcp:tools', resource: f.resource, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
    const authorize = await fetch(`${f.issuer}/authorize?${params}`, { redirect: 'manual' });
    assert.equal(authorize.status, 303, redirectUri);
    const url = authorize.headers.get('location');
    const cookies = authorize.headers.getSetCookie().map(cookie => cookie.split(';', 1)[0]).join('; ');
    const response = await fetch(`${url}/details`, { headers: { Authorization: `Bearer ${token}`, Cookie: cookies, Origin: 'http://127.0.0.1:3000' } });
    assert.equal(response.status, 200, redirectUri);
    return { registered: true, details: await response.json() };
  }

  for (const [label, redirectUri, expected, applicationType] of [
    ['loopback http with port', 'http://127.0.0.1:39991/callback', '127.0.0.1'],
    ['claimed https host', 'https://app.example.com/callback', 'app.example.com'],
    ['punycode as parsed by WHATWG URL', 'https://bücher.example/callback', 'xn--bcher-kva.example'],
    ['IPv6 literal keeps its brackets', 'http://[::1]:39991/callback', '[::1]'],
    ['custom scheme without host is empty', 'com.example.app:/oauth/callback', ''],
  ]) {
    await t.test(`AC-06 redirect_host: ${label}`, async () => {
      const { registered, details } = await hostFor(redirectUri, applicationType);
      assert(registered, `${redirectUri} must be registrable`);
      assert.equal(details.redirect_host, expected);
    });
  }

  await t.test('AC-06 redirect_host: userinfo is not part of the host (good.example@evil.example is evil.example)', async () => {
    const { registered, details } = await hostFor('https://good.example@evil.example/callback');
    // The provider may refuse such a redirect URI at registration; if it accepts it, the host shown is the real one.
    if (registered) assert.equal(details.redirect_host, 'evil.example');
  });
});
