const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { NestFactory } = require('@nestjs/core');
const { ValidationPipe } = require('@nestjs/common');
const { startProviderFixture } = require('./provider-fixture.cjs');
const { ids } = require('./fixtures.cjs');

const webSecret = 'oauth-test-web-identity-secret';
const frontendOrigin = 'http://127.0.0.1:3000';
const callbackUrl = 'http://127.0.0.1:39991/callback';

function jwtClaims(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}

/** A web access token minted by the fixture's compiled JwtService (real API token claims). */
function webToken(fixture, userId = ids.user) {
  return fixture.webTokens.access(userId);
}

function rememberCookies(response, cookies) {
  for (const cookie of response.headers.getSetCookie()) {
    const pair = cookie.split(';', 1)[0];
    const separator = pair.indexOf('=');
    cookies.set(pair.slice(0, separator), pair.slice(separator + 1));
  }
}

function cookieHeader(cookies) {
  return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
}

async function authorizeGrant(fixture, clientId, tenantId, resource, bearer) {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(16).toString('hex');
  const parameters = new URLSearchParams({
    client_id: clientId,
    redirect_uri: callbackUrl,
    response_type: 'code',
    scope: 'mcp:tools',
    resource,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state,
  });
  const cookies = new Map();
  const started = await fetch(`${fixture.issuer}/authorize?${parameters}`, { redirect: 'manual' });
  assert.equal(started.status, 303, await started.clone().text());
  rememberCookies(started, cookies);
  const interactionUrl = new URL(started.headers.get('location'), fixture.issuer).href;

  const details = await fetch(`${interactionUrl}/details`, {
    headers: {
      Authorization: `Bearer ${bearer}`,
      Cookie: cookieHeader(cookies),
      Origin: frontendOrigin,
    },
  });
  assert.equal(details.status, 200, await details.clone().text());
  const view = await details.json();
  const decision = await fetch(`${interactionUrl}/decision`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      Cookie: cookieHeader(cookies),
      Origin: frontendOrigin,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      decision: 'approve',
      tenant_id: tenantId,
      csrf_token: view.csrf_token,
    }),
  });
  assert.equal(decision.status, 200, await decision.clone().text());
  let url = (await decision.json()).redirect_uri;
  let code;
  for (let redirects = 0; redirects < 8; redirects += 1) {
    const response = await fetch(url, {
      redirect: 'manual',
      headers: { Cookie: cookieHeader(cookies) },
    });
    rememberCookies(response, cookies);
    assert([302, 303].includes(response.status), `authorization resume HTTP ${response.status}: ${await response.clone().text()}`);
    url = new URL(response.headers.get('location'), fixture.issuer).href;
    if (url.startsWith(callbackUrl)) {
      const callback = new URL(url);
      assert.equal(callback.searchParams.get('error'), null);
      assert.equal(callback.searchParams.get('state'), state);
      code = callback.searchParams.get('code');
      break;
    }
  }
  assert(code, 'authorization code was not returned');
  const tokenResponse = await fixture.token({
    grant_type: 'authorization_code',
    client_id: clientId,
    redirect_uri: callbackUrl,
    code,
    code_verifier: verifier,
    resource,
  });
  assert.equal(tokenResponse.status, 200, await tokenResponse.clone().text());
  const tokens = await tokenResponse.json();
  assert.equal(typeof tokens.refresh_token, 'string');
  return { ...tokens, grantId: jwtClaims(tokens.access_token).grant_id };
}

async function register(fixture, name) {
  const response = await fixture.register({ client_name: name });
  assert.equal(response.status, 201, await response.clone().text());
  return response.json();
}

async function issueServiceToken(fixture) {
  const config = fixture.replicas[0].keys.config;
  const response = await fixture.token(
    {
      grant_type: 'client_credentials',
      scope: 'mcp:delegate',
      resource: config.internalResource,
    },
    {
      Authorization: `Basic ${Buffer.from(`${config.serviceClientId}:${config.serviceClientSecret}`).toString('base64')}`,
    },
  );
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).access_token;
}

async function startApi(t) {
  process.env.SUPABASE_URL ||= 'http://127.0.0.1:39998';
  process.env.SUPABASE_ANON_KEY ||= 'oauth-test-anon-key';
  process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'oauth-test-service-role-key';
  process.env.ENABLE_SWAGGER = 'false';
  const { AppModule } = require('../../dist/app.module.js');
  const { ResponseEnvelopeInterceptor } = require('../../dist/common/http/response.interceptor.js');
  const { GlobalExceptionsFilter } = require('../../dist/common/http/exceptions.filter.js');
  const { PrismaExceptionFilter } = require('../../dist/common/http/prisma-exception.filter.js');
  const app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
  app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
  app.useGlobalFilters(new GlobalExceptionsFilter(), new PrismaExceptionFilter());
  app.setGlobalPrefix('api', { exclude: ['/health', '/docs'] });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  assert(address && typeof address !== 'string');
  t.after(() => app.close());
  return { app, baseUrl: `http://127.0.0.1:${address.port}` };
}

function ownerHeaders(token, origin = frontendOrigin) {
  return { Authorization: `Bearer ${token}`, Origin: origin };
}

async function inventory(baseUrl, token, query = '', origin = frontendOrigin) {
  return fetch(`${baseUrl}/api/oauth/grants${query}`, {
    headers: ownerHeaders(token, origin),
  });
}

async function revokeUi(baseUrl, token, grantId, origin = frontendOrigin) {
  return fetch(`${baseUrl}/api/oauth/grants/${encodeURIComponent(grantId)}`, {
    method: 'DELETE',
    headers: ownerHeaders(token, origin),
  });
}

async function internalCheck(baseUrl, serviceToken, grantId, resource) {
  return fetch(`${baseUrl}/api/internal/mcp/grants/check`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${serviceToken}`,
      'Content-Type': 'application/json',
      'X-Allye-Grant-Id': grantId,
      'X-Allye-Mcp-Resource': resource,
    },
    body: JSON.stringify({ grant_id: grantId, resource }),
  });
}

async function revokeRfc(fixture, clientId, token) {
  return fetch(`${fixture.issuer}/revoke`, {
    method: 'POST',
    body: new URLSearchParams({ client_id: clientId, token, token_type_hint: 'refresh_token' }),
  });
}

test('compiled Nest inventory and provider revocation preserve independent OAuth grants', async (t) => {
  const fixture = await startProviderFixture(t, { interactions: true, webSecret });
  const clientOne = await register(fixture, 'First MCP application');
  const clientTwo = await register(fixture, 'Second <MCP> application');
  const missingClient = await register(fixture, 'Removed client label');
  const ownerAccess = await webToken(fixture);
  const otherAccess = await webToken(fixture, ids.otherUser);

  await fixture.database.query(
    `INSERT INTO tenant_users(id,tenant_id,user_id,email,name,status)
     VALUES($1,$2,$3,$4,$5,'active') ON CONFLICT(id) DO UPDATE SET status='active'`,
    ['oauth-test-other-user-membership', ids.tenantB, ids.otherUser, 'oauth-test-2@example.invalid', 'OAuth Test Two'],
  );

  const sameTupleOne = await authorizeGrant(fixture, clientOne.client_id, ids.tenantA, fixture.resource, ownerAccess);
  const sameTupleTwo = await authorizeGrant(fixture, clientOne.client_id, ids.tenantA, fixture.resource, ownerAccess);
  const secondTenant = await authorizeGrant(fixture, clientTwo.client_id, ids.tenantB, fixture.otherResource, ownerAccess);
  const foreign = await authorizeGrant(fixture, clientOne.client_id, ids.tenantB, fixture.resource, otherAccess);
  const missingLabel = await authorizeGrant(fixture, missingClient.client_id, ids.tenantA, fixture.resource, ownerAccess);
  await fixture.database.query(
    `DELETE FROM oauth_provider_artifacts WHERE model='Client' AND id_hash=$1`,
    [createHash('sha256').update(missingClient.client_id).digest('hex')],
  );
  await fixture.database.query('DELETE FROM tenant_users WHERE id=$1', ['oauth-test-other-user-membership']);

  const serviceToken = await issueServiceToken(fixture);
  const { app, baseUrl } = await startApi(t);
  const { SupabaseService } = require('../../dist/access/supabase/supabase.service.js');
  const supabase = app.get(SupabaseService);
  let supabaseCalls = 0;
  const originalListMfaFactors = supabase.listMfaFactors;
  supabase.listMfaFactors = async () => {
    supabaseCalls += 1;
    throw new Error('OAuth grant management must not call Supabase');
  };

  try {
    await t.test('inventory is owner-scoped, labeled, filtered and cursor-paginated', async () => {
      const first = await inventory(baseUrl, ownerAccess, '?limit=2');
      assert.equal(first.status, 200, await first.clone().text());
      const firstPage = (await first.json()).data;
      assert.equal(firstPage.items.length, 2);
      assert.equal(typeof firstPage.nextCursor, 'string');
      const second = await inventory(baseUrl, ownerAccess, `?limit=2&cursor=${encodeURIComponent(firstPage.nextCursor)}`);
      assert.equal(second.status, 200, await second.clone().text());
      const secondPage = (await second.json()).data;
      assert(secondPage.items.length > 0);
      assert.equal(
        firstPage.items.some((item) => secondPage.items.some((other) => other.id === item.id)),
        false,
      );

      const all = await inventory(baseUrl, ownerAccess, '?limit=100');
      assert.equal(all.status, 200, await all.clone().text());
      const page = (await all.json()).data;
      assert.equal(page.items.some((item) => item.id === foreign.grantId), false);
      assert.equal(page.items.filter((item) => item.id === sameTupleOne.grantId || item.id === sameTupleTwo.grantId).length, 2);
      assert.equal(page.items.find((item) => item.id === sameTupleOne.grantId).clientName, 'First MCP application');
      assert.equal(page.items.find((item) => item.id === secondTenant.grantId).clientName, 'Second <MCP> application');
      assert.equal(page.items.find((item) => item.id === secondTenant.grantId).tenantName, 'OAuth Tenant B');
      assert.equal(page.items.find((item) => item.id === missingLabel.grantId).clientName, missingClient.client_id);
      for (const item of page.items) {
        assert.equal(new Date(item.createdAt).toISOString(), item.createdAt);
        assert.equal(new Date(item.expiresAt).toISOString(), item.expiresAt);
        assert(item.revokedAt === null || new Date(item.revokedAt).toISOString() === item.revokedAt);
        assert(Array.isArray(item.scopes));
        assert.equal('logo' in item, false);
      }

      const tenantOnly = await inventory(baseUrl, ownerAccess, `?tenantId=${ids.tenantB}&limit=100`);
      assert.equal(tenantOnly.status, 200, await tenantOnly.clone().text());
      const tenantPage = (await tenantOnly.json()).data;
      assert(tenantPage.items.length > 0);
      assert(tenantPage.items.every((item) => item.tenantId === ids.tenantB));
      assert.equal(tenantPage.items.some((item) => item.id === foreign.grantId), false);

      for (const query of ['?limit=0', '?limit=101', '?limit=1.5', '?cursor=not-json', '?tenantId=']) {
        const invalid = await inventory(baseUrl, ownerAccess, query);
        assert.equal(invalid.status, 400, `${query}: ${await invalid.clone().text()}`);
      }
    });

    await t.test('unreadable client metadata is unavailable rather than a missing client fallback', async () => {
      const registered = await (await fixture.register({ client_name: 'Corrupt metadata probe' })).json();
      await authorizeGrant(fixture, registered.client_id, ids.tenantA, fixture.resource, ownerAccess);
      const idHash = createHash('sha256').update(registered.client_id).digest('hex');
      const original = (await fixture.database.query("SELECT payload_ciphertext FROM oauth_provider_artifacts WHERE model='Client' AND id_hash=$1", [idHash])).rows[0].payload_ciphertext;
      await fixture.database.query("UPDATE oauth_provider_artifacts SET payload_ciphertext='corrupt-test-payload' WHERE model='Client' AND id_hash=$1", [idHash]);
      try {
        const unavailable = await inventory(baseUrl, ownerAccess);
        assert.equal(unavailable.status, 503);
      } finally {
        await fixture.database.query("UPDATE oauth_provider_artifacts SET payload_ciphertext=$2 WHERE model='Client' AND id_hash=$1", [idHash, original]);
      }
      assert.equal((await inventory(baseUrl, ownerAccess)).status, 200);
    });

    await t.test('only the configured web origin and verified web bearer can manage grants', async () => {
      assert.equal((await inventory(baseUrl, ownerAccess, '', 'https://evil.example.invalid')).status, 403);
      const noOrigin = await fetch(`${baseUrl}/api/oauth/grants`, {
        headers: { Authorization: `Bearer ${ownerAccess}` },
      });
      assert.equal(noOrigin.status, 200);
      assert.equal((await fetch(`${baseUrl}/api/oauth/grants`)).status, 401);
      assert.equal((await inventory(baseUrl, 'pat_not-a-web-identity')).status, 401);
      assert.equal((await inventory(baseUrl, serviceToken)).status, 403);
      assert.equal((await inventory(baseUrl, sameTupleOne.access_token)).status, 401);
    });

    await t.test('inventory and owner revoke do not require a live tenant or team selection', async () => {
      const noTeamGrant = await authorizeGrant(fixture, clientTwo.client_id, ids.tenantA, fixture.otherResource, ownerAccess);
      await fixture.database.query('DELETE FROM team_members WHERE user_id=$1', [ids.user]);
      await fixture.database.query("UPDATE tenant_users SET status='inactive' WHERE user_id=$1", [ids.user]);
      try {
        const listed = await inventory(baseUrl, ownerAccess, '?limit=100');
        assert.equal(listed.status, 200, await listed.clone().text());
        assert((await listed.json()).data.items.some((item) => item.id === noTeamGrant.grantId));
        assert.equal((await revokeUi(baseUrl, ownerAccess, noTeamGrant.grantId)).status, 204);
      } finally {
        await fixture.database.query("UPDATE tenant_users SET status='active' WHERE user_id=$1", [ids.user]);
        for (const teamId of [ids.teamA1, ids.teamA2, ids.teamB1]) {
          await fixture.database.query(
            'INSERT INTO team_members(id,user_id,team_id) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING',
            [`${teamId}-member`, ids.user, teamId],
          );
        }
      }
    });

    await t.test('UI revoke is atomic, idempotent and isolated by owner and grant', async () => {
      const first = await revokeUi(baseUrl, ownerAccess, sameTupleOne.grantId);
      assert.equal(first.status, 204, await first.clone().text());
      assert.equal((await revokeUi(baseUrl, ownerAccess, sameTupleOne.grantId)).status, 204);
      assert.equal((await revokeUi(baseUrl, ownerAccess, foreign.grantId)).status, 404);
      assert.equal((await revokeUi(baseUrl, ownerAccess, 'absent-oauth-grant')).status, 404);
      assert.equal((await revokeUi(baseUrl, ownerAccess, sameTupleTwo.grantId, 'https://evil.example.invalid')).status, 403);

      const audit = await fixture.database.query(
        `SELECT user_id,metadata FROM audit_logs
         WHERE entity='oauth_grant' AND entity_id=$1 AND action='OAUTH_GRANT_REVOKED'`,
        [sameTupleOne.grantId],
      );
      assert.equal(audit.rows.length, 1);
      assert.equal(audit.rows[0].user_id, ids.user);
      const auditMetadata = JSON.parse(audit.rows[0].metadata);
      assert.equal(auditMetadata.reason, 'user_request');
      assert.equal(
        JSON.stringify(audit.rows[0]).includes(sameTupleOne.access_token) ||
          JSON.stringify(audit.rows[0]).includes(sameTupleOne.refresh_token),
        false,
      );
      assert.equal((await internalCheck(baseUrl, serviceToken, sameTupleOne.grantId, fixture.resource)).status, 401);
      assert.equal((await internalCheck(baseUrl, serviceToken, sameTupleTwo.grantId, fixture.resource)).status, 200);
      assert.equal((await fixture.grants.find(foreign.grantId)).revokedAt, null);
    });

    await t.test('an audit SQL failure returns 503 and rolls back revocation and artifact deletion', async () => {
      const rollbackTarget = await authorizeGrant(fixture, clientOne.client_id, ids.tenantA, fixture.resource, ownerAccess);
      await fixture.database.query('DROP TRIGGER IF EXISTS oauth_revoke_failure ON audit_logs');
      await fixture.database.query(`CREATE OR REPLACE FUNCTION oauth_revoke_failure() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.action='OAUTH_GRANT_REVOKED' THEN RAISE EXCEPTION 'controlled revoke failure'; END IF; RETURN NEW; END $$`);
      await fixture.database.query(`CREATE TRIGGER oauth_revoke_failure BEFORE INSERT ON audit_logs
        FOR EACH ROW EXECUTE FUNCTION oauth_revoke_failure()`);
      try {
        const response = await revokeUi(baseUrl, ownerAccess, rollbackTarget.grantId);
        assert.equal(response.status, 503, await response.clone().text());
      } finally {
        await fixture.database.query('DROP TRIGGER IF EXISTS oauth_revoke_failure ON audit_logs');
        await fixture.database.query('DROP FUNCTION IF EXISTS oauth_revoke_failure()');
      }
      const stored = await fixture.grants.find(rollbackTarget.grantId);
      assert(stored);
      assert.equal(stored.revokedAt, null);
      assert.equal((await internalCheck(baseUrl, serviceToken, rollbackTarget.grantId, fixture.resource)).status, 200);
      const refresh = await fixture.token({
        grant_type: 'refresh_token',
        client_id: clientOne.client_id,
        refresh_token: rollbackTarget.refresh_token,
        resource: fixture.resource,
      });
      assert.equal(refresh.status, 200, await refresh.clone().text());
    });

    await t.test('native RFC7009 ownership and token-type behavior converge on the same ledger', async () => {
      const wrongClientTarget = await authorizeGrant(fixture, clientOne.client_id, ids.tenantA, fixture.resource, ownerAccess);
      assert.equal((await revokeRfc(fixture, clientTwo.client_id, wrongClientTarget.refresh_token)).status, 200);
      const stillUsable = await fixture.token({
        grant_type: 'refresh_token',
        client_id: clientOne.client_id,
        refresh_token: wrongClientTarget.refresh_token,
        resource: fixture.resource,
      });
      assert.equal(stillUsable.status, 200, await stillUsable.clone().text());

      assert.equal((await revokeRfc(fixture, clientOne.client_id, 'unknown-refresh-token')).status, 200);
      const structured = await revokeRfc(fixture, clientOne.client_id, wrongClientTarget.access_token);
      assert.equal(structured.status, 400, await structured.clone().text());
      assert.equal((await structured.json()).error, 'unsupported_token_type');

      const rfcTarget = await authorizeGrant(fixture, clientOne.client_id, ids.tenantA, fixture.resource, ownerAccess);
      const unaffected = await authorizeGrant(fixture, clientTwo.client_id, ids.tenantB, fixture.otherResource, ownerAccess);
      const revoked = await revokeRfc(fixture, clientOne.client_id, rfcTarget.refresh_token);
      assert.equal(revoked.status, 200, await revoked.clone().text());
      assert((await fixture.grants.find(rfcTarget.grantId)).revokedAt instanceof Date);
      assert.equal((await internalCheck(baseUrl, serviceToken, rfcTarget.grantId, fixture.resource)).status, 401);
      assert.equal((await internalCheck(baseUrl, serviceToken, unaffected.grantId, fixture.otherResource)).status, 200);
      const rejectedRefresh = await fixture.token({
        grant_type: 'refresh_token',
        client_id: clientOne.client_id,
        refresh_token: rfcTarget.refresh_token,
        resource: fixture.resource,
      });
      assert.equal(rejectedRefresh.status, 400);
      assert.equal((await rejectedRefresh.json()).error, 'invalid_grant');

      const webSessionStillWorks = await inventory(baseUrl, ownerAccess, '?limit=100');
      assert.equal(webSessionStillWorks.status, 200, await webSessionStillWorks.clone().text());
      assert((await webSessionStillWorks.json()).data.items.some((item) => item.id === rfcTarget.grantId && item.revokedAt !== null));
    });

    assert.equal(supabaseCalls, 0);
  } finally {
    supabase.listMfaFactors = originalListMfaFactors;
  }
});
