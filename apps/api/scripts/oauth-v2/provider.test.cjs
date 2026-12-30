const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer, get } = require('node:http');
const { once } = require('node:events');
const { createHash, randomBytes } = require('node:crypto');
const { startProviderFixture } = require('./provider-fixture.cjs');
const { ids } = require('./fixtures.cjs');

function claims(token) { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url')); }

const CALLBACK = 'http://127.0.0.1:39991/callback';
const challengeOf = verifier => createHash('sha256').update(verifier).digest('base64url');

// Drives /authorize like a browser and stops at the first redirect that leaves the issuer (the client callback),
// or at the first non-redirect answer. Returns { response, callback } where callback is the URL redirected to, if any.
async function authorizeRaw(f, params) {
  const cookies = new Map();
  let url = `${f.issuer}/authorize?${new URLSearchParams(params)}`;
  for (let hops = 0; hops < 8; hops++) {
    const response = await fetch(url, { redirect: 'manual', headers: { Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; ') } });
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(';', 1)[0];
      const index = pair.indexOf('=');
      cookies.set(pair.slice(0, index), pair.slice(index + 1));
    }
    if (![302, 303].includes(response.status)) return { response, callback: null };
    const next = new URL(response.headers.get('location'), f.issuer);
    if (!next.href.startsWith(`${f.issuer}/`)) return { response, callback: next };
    url = next.href;
  }
  throw new Error('Authorization redirect loop');
}

function authorizeParams(f, clientId, overrides = {}) {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, params: { client_id: clientId, redirect_uri: CALLBACK, response_type: 'code', scope: 'mcp:tools', resource: f.resource, code_challenge: challengeOf(verifier), code_challenge_method: 'S256', prompt: 'consent', state: randomBytes(8).toString('hex'), ...overrides } };
}

async function authorizeCode(f, clientId, overrides) {
  const { verifier, params } = authorizeParams(f, clientId, overrides);
  const { callback } = await authorizeRaw(f, params);
  assert(callback, 'expected a redirect to the client callback');
  assert.equal(callback.searchParams.get('error'), null);
  return { code: callback.searchParams.get('code'), verifier };
}

test('compiled OAuth engine across two replicas and PostgreSQL', async t => {
  const f = await startProviderFixture(t);
  const registration = await f.register();
  assert.equal(registration.status, 201);
  const client = await registration.json();
  const refresh = token => f.token({ grant_type: 'refresh_token', client_id: client.client_id, resource: f.resource, refresh_token: token });

  await t.test('normative discoveries, public JWKS, Host isolation and only supported grants', async () => {
    for (const url of ['http://127.0.0.1:3001/.well-known/oauth-authorization-server/oauth/v2', `${f.issuer}/.well-known/openid-configuration`]) {
      const response = await fetch(url);
      assert.equal(response.status, 200);
      const metadata = await response.json();
      assert.equal(metadata.issuer, f.issuer);
      assert.equal(metadata.token_endpoint, `${f.issuer}/token`);
      assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
      assert.deepEqual(metadata.response_types_supported, ['code']);
      assert.deepEqual(new Set(metadata.grant_types_supported), new Set(['authorization_code', 'refresh_token', 'client_credentials']));
      assert.equal(metadata.authorization_response_iss_parameter_supported, true);
      assert.deepEqual(metadata.scopes_supported, ['openid', 'offline_access', 'mcp:tools']);
      assert.equal(metadata.data, undefined);
      const hostileStatus = await new Promise((resolve, reject) => {
        get(url, { headers: { Host: 'evil.example.invalid' } }, response => {
          response.resume();
          response.on('end', () => resolve(response.statusCode));
        }).on('error', reject);
      });
      assert.equal(hostileStatus, 400);
    }
    const jwks = await (await fetch(`${f.issuer}/jwks`)).json();
    assert(jwks.keys.every(key => key.kid && key.d === undefined && key.p === undefined));
  });

  await t.test('DCR strips the internal scope from Codex native client metadata', async () => {
    const response = await f.register({
      client_name: 'Codex',
      redirect_uris: ['http://127.0.0.1:40729/callback/random-path'],
      grant_types: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_method: 'none',
      response_types: ['code'],
      scope: 'openid offline_access mcp:tools mcp:delegate',
      application_type: 'native',
    });
    assert.equal(response.status, 201, await response.clone().text());
    const registered = await response.json();
    assert.deepEqual(registered.grant_types, ['authorization_code', 'refresh_token']);
    assert.equal(registered.token_endpoint_auth_method, 'none');
    assert.deepEqual(new Set(registered.scope.split(' ')), new Set(['openid', 'offline_access', 'mcp:tools']));
  });

  await t.test('DCR cannot acquire service capabilities or remote metadata fetches', async () => {
    assert.deepEqual(client.grant_types, ['authorization_code', 'refresh_token']);
    for (const metadata of [
      { grant_types: ['client_credentials'] },
      { scope: 'mcp:delegate' },
      { token_endpoint_auth_method: 'client_secret_basic' },
      { jwks_uri: 'http://127.0.0.1:39999/credentials' },
      { sector_identifier_uri: 'http://127.0.0.1:39999/credentials' },
    ]) {
      const response = await f.register(metadata);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, 'invalid_client_metadata');
    }
  });

  await t.test('PKCE S256 and one explicit resource are mandatory', async () => {
    for (const mutation of [params => {}, params => { params.set('code_challenge', 'a'.repeat(43)); params.set('code_challenge_method', 'plain'); }, params => { params.set('code_challenge', 'a'.repeat(43)); params.set('code_challenge_method', 'S256'); params.append('resource', f.otherResource); }]) {
      const params = new URLSearchParams({ client_id: client.client_id, response_type: 'code', redirect_uri: 'http://127.0.0.1:39991/callback', scope: 'mcp:tools', resource: f.resource });
      mutation(params);
      const response = await fetch(`${f.issuer}/authorize?${params}`, { redirect: 'manual' });
      const error = response.headers.has('location') ? new URL(response.headers.get('location')).searchParams.get('error') : (await response.json()).error;
      assert(['invalid_request', 'invalid_target'].includes(error));
    }
  });

  await t.test('AC-01 an unregistered or mismatched redirect_uri gets an error response and no code redirect', async () => {
    for (const redirectUri of ['http://127.0.0.1:39991/other', 'http://127.0.0.1:39991/callback/', 'https://evil.example.invalid/callback', 'http://evil.example.invalid:39991/callback', 'http://127.0.0.1:39991/callback?x=1']) {
      const { params } = authorizeParams(f, client.client_id, { redirect_uri: redirectUri });
      const { response, callback } = await authorizeRaw(f, params);
      assert.equal(callback, null, `${redirectUri} must not be redirected to`);
      assert.equal(response.headers.get('location'), null, `${redirectUri} must not redirect`);
      assert.equal(response.status, 400, redirectUri);
    }
  });

  await t.test('AC-01 only the port of a loopback http redirect may vary for a native client (RFC 8252)', async () => {
    const { callback } = await authorizeRaw(f, authorizeParams(f, client.client_id, { redirect_uri: 'http://127.0.0.1:40123/callback' }).params);
    assert(callback, 'a different loopback port must still reach the callback');
    assert.equal(callback.origin, 'http://127.0.0.1:40123');
    assert.equal(callback.pathname, '/callback');
    assert(callback.searchParams.get('code'));
  });

  await t.test('AC-01 a code exchanged with a redirect_uri other than the authorization one is invalid_grant', async () => {
    for (const redirectUri of ['http://127.0.0.1:39991/other', 'http://127.0.0.1:39991/callback/']) {
      const code = await authorizeCode(f, client.client_id);
      const response = await f.token({ grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: redirectUri, code: code.code, code_verifier: code.verifier, resource: f.resource });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, 'invalid_grant');
    }
  });

  await t.test('AC-02 a code exchanged without code_verifier or with a wrong one is invalid_grant', async () => {
    const exchange = (code, verifier) => f.token({ grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: CALLBACK, code: code.code, resource: f.resource, ...(verifier ? { code_verifier: verifier } : {}) });
    for (const verifier of [undefined, randomBytes(32).toString('base64url')]) {
      const code = await authorizeCode(f, client.client_id);
      const response = await exchange(code, verifier);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, 'invalid_grant');
    }
  });

  await t.test('AC-02 a code used a second time is invalid_grant and issues no second token', async () => {
    const code = await authorizeCode(f, client.client_id);
    const parameters = { grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: CALLBACK, code: code.code, code_verifier: code.verifier, resource: f.resource };
    const first = await f.token(parameters);
    assert.equal(first.status, 200);
    const second = await f.token(parameters);
    assert.equal(second.status, 400);
    assert.equal((await second.json()).error, 'invalid_grant');
  });

  await t.test('AC-02 an authorization request without code_challenge, or with plain, is rejected', async () => {
    const withoutChallenge = authorizeParams(f, client.client_id).params;
    delete withoutChallenge.code_challenge;
    delete withoutChallenge.code_challenge_method;
    const plain = authorizeParams(f, client.client_id, { code_challenge: 'a'.repeat(43), code_challenge_method: 'plain' }).params;
    for (const params of [withoutChallenge, plain]) {
      const { response, callback } = await authorizeRaw(f, params);
      const error = callback ? callback.searchParams.get('error') : (response.headers.get('content-type') || '').includes('json') ? (await response.json()).error : null;
      assert.equal(error, 'invalid_request');
      if (callback) assert.equal(callback.searchParams.get('code'), null);
    }
  });

  await t.test('AC-03 a replayed refresh token revokes the family: sibling refresh token and live grant check deny, the issued access token stays valid until exp', async () => {
    const tokens = await f.connect(client.client_id);
    const grantId = claims(tokens.access_token).grant_id;
    const rotated = await (await refresh(tokens.refresh_token)).json();
    const replay = await refresh(tokens.refresh_token);
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).error, 'invalid_grant');
    const sibling = await refresh(rotated.refresh_token);
    assert.equal(sibling.status, 400);
    assert.equal((await sibling.json()).error, 'invalid_grant');
    // requireActive is the check behind POST /api/internal/mcp/grants/check.
    await assert.rejects(f.grants.requireActive(grantId), { status: 401 });
    // Accepted residual window (spec AC-03): the stateless access token is not revoked before its exp.
    for (const token of [tokens.access_token, rotated.access_token]) {
      assert(claims(token).exp * 1000 > Date.now());
    }
  });

  await t.test('AC-02 concurrent code exchange has one winner and native replay revokes that family', async () => {
    const code = await f.authorize(client.client_id);
    const parameters = { grant_type: 'authorization_code', client_id: client.client_id, redirect_uri: 'http://127.0.0.1:39991/callback', code: code.code, code_verifier: code.verifier, resource: f.resource };
    const responses = await Promise.all([f.token(parameters), f.token(parameters)]);
    assert.equal(responses.filter(response => response.status === 200).length, 1);
    const tokens = await responses.find(response => response.status === 200).json();
    await assert.rejects(f.grants.requireActive(claims(tokens.access_token).grant_id), { status: 401 });
  });

  await t.test('resource mismatch rolls back rotation; refresh and replay stay installation scoped after restart', async () => {
    const a = await f.connect(client.client_id);
    const b = await f.connect(client.client_id);
    const aClaims = claims(a.access_token);
    assert.equal(aClaims.tenant_id, ids.tenantA);
    assert.equal(aClaims.aud, f.resource);
    assert.equal(a.expires_in, 3600);
    assert(a.refresh_token);
    const header = JSON.parse(Buffer.from(a.access_token.split('.')[0], 'base64url'));
    assert.equal(header.typ, 'at+jwt');
    assert.equal(header.alg, 'RS256');
    const original = await f.grants.find(aClaims.grant_id);
    assert.equal(original.expiresAt - original.createdAt, 7776000000);
    await f.restart();
    const mismatch = await f.token({ grant_type: 'refresh_token', refresh_token: a.refresh_token, client_id: client.client_id, resource: f.otherResource });
    assert.equal(mismatch.status, 400);
    const renewed = await refresh(a.refresh_token);
    assert.equal(renewed.status, 200);
    const rotated = await renewed.json();
    assert.notEqual(rotated.refresh_token, a.refresh_token);
    assert.deepEqual((await f.grants.find(aClaims.grant_id)).expiresAt, original.expiresAt);
    const replay = await refresh(a.refresh_token);
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).error, 'invalid_grant');
    await assert.rejects(f.grants.requireActive(aClaims.grant_id), { status: 401 });
    assert.equal((await refresh(rotated.refresh_token)).status, 400);
    assert.equal((await refresh(b.refresh_token)).status, 200);
  });

  await t.test('internal service credentials use Basic, form data, a private audience and local signature verification', async () => {
    const config = f.replicas[0].keys.config;
    const response = await f.token({ grant_type: 'client_credentials', scope: 'mcp:delegate', resource: config.internalResource }, { Authorization: `Basic ${Buffer.from(`${config.serviceClientId}:${config.serviceClientSecret}`).toString('base64')}` });
    assert.equal(response.status, 200);
    const tokens = await response.json();
    assert.equal(tokens.expires_in, 3600);
    assert.equal(tokens.refresh_token, undefined);
    assert.equal(f.replicas[1].keys.verifyServiceBearer(`Bearer ${tokens.access_token}`).clientId, config.serviceClientId);
    const publicToken = await f.connect(client.client_id);
    assert.throws(() => f.replicas[0].keys.verifyServiceBearer(`Bearer ${publicToken.access_token}`), { status: 401 });
  });

  await t.test('SQL and deferred COMMIT failures never return successful tokens or lose reusable refresh state', async () => {
    const tokens = await f.connect(client.client_id);
    await f.database.query(`CREATE FUNCTION oauth_test_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'controlled OAuth database failure'; END $$`);
    try {
      for (const trigger of [
        `CREATE TRIGGER oauth_test_failure BEFORE INSERT ON oauth_provider_artifacts FOR EACH ROW EXECUTE FUNCTION oauth_test_failure()`,
        `CREATE CONSTRAINT TRIGGER oauth_test_failure AFTER INSERT ON oauth_provider_artifacts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION oauth_test_failure()`,
      ]) {
        await f.database.query(trigger);
        try {
          const response = await refresh(tokens.refresh_token);
          assert.equal(response.status, 503);
          assert.deepEqual(await response.json(), { error: 'temporarily_unavailable' });
          assert.equal(response.headers.get('set-cookie'), null);
        } finally { await f.database.query('DROP TRIGGER oauth_test_failure ON oauth_provider_artifacts'); }
      }
      assert.equal((await refresh(tokens.refresh_token)).status, 200);
    } finally { await f.database.query('DROP FUNCTION oauth_test_failure()'); }
  });

  await t.test('lost successful refresh response follows native replay policy without hidden retries', async () => {
    const a = await f.connect(client.client_id);
    const b = await f.connect(client.client_id);
    f.loseNextTokenResponse();
    await assert.rejects(refresh(a.refresh_token));
    assert.equal((await refresh(a.refresh_token)).status, 400);
    await assert.rejects(f.grants.requireActive(claims(a.access_token).grant_id), { status: 401 });
    assert.equal((await refresh(b.refresh_token)).status, 200);
  });

  await t.test('AC-03 parallel refresh on separate replicas yields one rotation then revokes only the replayed family', async () => {
    const a = await f.connect(client.client_id);
    const responses = await Promise.all([refresh(a.refresh_token), refresh(a.refresh_token)]);
    assert.equal(responses.filter(response => response.status === 200).length, 1);
    const winner = await responses.find(response => response.status === 200).json();
    assert.equal((await refresh(winner.refresh_token)).status, 400);
    await assert.rejects(f.grants.requireActive(claims(a.access_token).grant_id), { status: 401 });
  });

  await t.test('OIDC scopes do not turn the MCP resource scope into identity consent', async () => {
    const tokens = await f.connect(client.client_id, f.resource, 'openid offline_access mcp:tools');
    assert(tokens.id_token);
    assert(tokens.refresh_token);
    assert.equal(claims(tokens.access_token).scope, 'mcp:tools');
  });

  await t.test('raw OAuth errors keep correlation and never emit secret canaries', async () => {
    const canary = 'oauth-secret-canary-no-logging';
    const response = await fetch(`${f.issuer}/token?token_hash=${canary}`, {
      method: 'POST', headers: { 'x-correlation-id': 'safe-oauth-correlation', Cookie: `session=${canary}` },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: canary }),
    });
    assert.equal(response.status, 400);
    assert(!f.logs.some(line => line.includes(canary)));
    assert(f.logs.some(line => line.includes('safe-oauth-correlation')));
  });

  await t.test('refresh keeps the original 90-day cap and activity rejects a still-signed token at that cap', async () => {
    const tokens = await f.connect(client.client_id);
    const grantId = claims(tokens.access_token).grant_id;
    const original = await f.grants.find(grantId);
    const now = Date.now;
    let token = tokens.refresh_token;
    try {
      for (const offset of [30 * 86400000, 89 * 86400000 + 86340000]) {
        Date.now = () => original.createdAt.getTime() + offset;
        const response = await refresh(token);
        assert.equal(response.status, 200);
        const renewed = await response.json();
        token = renewed.refresh_token;
        assert.equal(claims(renewed.access_token).exp - claims(renewed.access_token).iat, 3600);
        assert.deepEqual((await f.grants.find(grantId)).expiresAt, original.expiresAt);
      }
      Date.now = () => original.expiresAt.getTime();
      assert.equal((await refresh(token)).status, 400);
      await assert.rejects(f.grants.requireActive(grantId), { status: 401 });
    } finally { Date.now = now; }
  });
});

test('AC-06 dynamic client registration is limited by source and body size through the real wiring', async t => {
  const f = await startProviderFixture(t, { dcrLimits: { maxPerHourPerIp: 2, maxBodyBytes: 10240 } });

  await t.test('AC-06 a body over the cap is 413 with a JSON error, below the library cap of 57344 bytes', async () => {
    f.resetDcrLimits();
    const response = await f.register({ client_name: 'x'.repeat(11000) });
    assert.equal(response.status, 413);
    assert.match(response.headers.get('content-type'), /application\/json/);
    assert.equal((await response.json()).error, 'invalid_request');
  });

  await t.test('AC-06 a mixed-case or slashed register path cannot bypass the limits', async () => {
    f.resetDcrLimits();
    const body = JSON.stringify({ redirect_uris: ['http://127.0.0.1:39991/callback'], client_name: 'x'.repeat(11000) });
    for (const path of ['/oauth/v2/REGISTER', '/oauth/v2/Register', '/oauth/v2/register/']) {
      const response = await fetch(`http://127.0.0.1:3001${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      assert.equal(response.status, 413, path);
    }
  });

  await t.test('AC-06 a chunked body without Content-Length is counted on the stream', async () => {
    f.resetDcrLimits();
    const payload = JSON.stringify({ redirect_uris: ['http://127.0.0.1:39991/callback'], client_name: 'x'.repeat(11000) });
    const response = await fetch(`${f.issuer}/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, duplex: 'half',
      body: new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(payload)); controller.close(); } }),
    });
    assert.equal(response.status, 413);
  });

  await t.test('AC-06 beyond the per-source limit registration is 429 with Retry-After and a JSON error', async () => {
    f.resetDcrLimits();
    // Two replicas keep one counter each behind the round-robin router: limit 2 means at most 2 * 2 + 1 requests.
    let blocked;
    for (let attempt = 0; attempt < 5 && !blocked; attempt++) {
      const response = await f.register();
      if (response.status === 429) blocked = response; else assert.equal(response.status, 201);
    }
    assert(blocked, 'expected a 429 within 5 registrations');
    assert(Number(blocked.headers.get('retry-after')) >= 1);
    assert.match(blocked.headers.get('content-type'), /application\/json/);
    assert.equal((await blocked.json()).error, 'too_many_requests');
    f.resetDcrLimits();
    assert.equal((await f.register()).status, 201);
  });

  await t.test('AC-06 registered logo_uri, client_uri, policy_uri and tos_uri are never fetched', async () => {
    f.resetDcrLimits();
    const hits = [];
    const listener = createServer((req, res) => { hits.push(req.url); res.end(); });
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const base = `http://127.0.0.1:${listener.address().port}`;
    try {
      const response = await f.register({ logo_uri: `${base}/logo`, client_uri: `${base}/client`, policy_uri: `${base}/policy`, tos_uri: `${base}/tos` });
      assert.equal(response.status, 201, await response.clone().text());
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.deepEqual(hits, []);
    } finally { listener.closeAllConnections(); listener.close(); await once(listener, 'close'); }
  });
});
