const { test } = require('node:test');
const assert = require('node:assert/strict');
const { request } = require('node:http');
const { generateKeyPairSync } = require('node:crypto');
const { sign } = require('jsonwebtoken');
const { NestFactory } = require('@nestjs/core');
const { ValidationPipe } = require('@nestjs/common');
const { startProviderFixture } = require('./provider-fixture.cjs');
const { ids } = require('./fixtures.cjs');

function jwtClaims(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}

function errorCode(payload) {
  return payload?.error?.message?.code;
}

async function responseJson(response) {
  const text = await response.text();
  return text ? JSON.parse(text) : undefined;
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

function delegatedHeaders(serviceToken, grantId, resource, teamId) {
  return {
    Authorization: `Bearer ${serviceToken}`,
    'Content-Type': 'application/json',
    'X-Allye-Grant-Id': grantId,
    'X-Allye-Mcp-Resource': resource,
    ...(teamId ? { 'X-Team-Id': teamId } : {}),
  };
}

async function issueServiceToken(fixture) {
  const config = fixture.replicas[0].keys.config;
  const response = await fixture.token(
    { grant_type: 'client_credentials', scope: 'mcp:delegate', resource: config.internalResource },
    { Authorization: `Basic ${Buffer.from(`${config.serviceClientId}:${config.serviceClientSecret}`).toString('base64')}` },
  );
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()).access_token;
}

function rawGet(url, headers) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers,
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('compiled Nest delegation boundary uses service credentials and authoritative PostgreSQL grants', async t => {
  const fixture = await startProviderFixture(t);
  const registration = await fixture.register();
  assert.equal(registration.status, 201);
  const client = await registration.json();
  const tokens = await fixture.connect(client.client_id);
  const claims = jwtClaims(tokens.access_token);
  const serviceToken = await issueServiceToken(fixture);
  const { app, baseUrl } = await startApi(t);
  const headers = delegatedHeaders(serviceToken, claims.grant_id, fixture.resource, ids.teamA1);

  await t.test('internal check returns the server-side tuple in the normal API envelope', async () => {
    const response = await fetch(`${baseUrl}/api/internal/mcp/grants/check`, {
      method: 'POST',
      headers: delegatedHeaders(serviceToken, claims.grant_id, fixture.resource),
      body: JSON.stringify({ grant_id: claims.grant_id, resource: fixture.resource }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const payload = await response.json();
    assert.deepEqual(payload.data, {
      grant_id: claims.grant_id,
      user_id: ids.user,
      tenant_id: ids.tenantA,
      client_id: client.client_id,
      resource: fixture.resource,
      scopes: ['mcp:tools'],
      expires_at: (await fixture.grants.find(claims.grant_id)).expiresAt.toISOString(),
    });
  });

  await t.test('profile uses the grant tenant and does not consult Supabase MFA', async () => {
    const { SupabaseService } = require('../../dist/access/supabase/supabase.service.js');
    const supabase = app.get(SupabaseService);
    let calls = 0;
    const original = supabase.listMfaFactors;
    supabase.listMfaFactors = async () => {
      calls += 1;
      throw new Error('Supabase must not be used by delegated profile');
    };
    try {
      const response = await fetch(`${baseUrl}/api/auth/profile`, { headers });
      assert.equal(response.status, 200, await response.clone().text());
      const profile = (await response.json()).data;
      assert.equal(profile.user.id, ids.user);
      assert.equal(profile.tenant.id, ids.tenantA);
      assert.equal(profile.mfaEnrolled, undefined);
      assert.equal(calls, 0);
    } finally {
      supabase.listMfaFactors = original;
    }
  });

  await t.test('tuple, forged identity, malformed and duplicate reference inputs fail closed', async () => {
    const cases = [
      [`${baseUrl}/api/auth/profile`, delegatedHeaders(serviceToken, claims.grant_id, fixture.otherResource), 401, 'MCP_GRANT_INVALID'],
      [`${baseUrl}/api/auth/profile`, { ...headers, 'X-User-Id': ids.otherUser }, 403, 'MCP_FORBIDDEN'],
      [`${baseUrl}/api/auth/profile`, { ...headers, 'X-Tenant-Id': ids.tenantB }, 403, 'MCP_FORBIDDEN'],
      [`${baseUrl}/api/auth/profile?tenantId=${ids.tenantB}`, headers, 403, 'MCP_FORBIDDEN'],
      [`${baseUrl}/api/auth/profile?token=forged`, headers, 403, 'MCP_FORBIDDEN'],
      [`${baseUrl}/api/auth/profile`, delegatedHeaders(serviceToken, 'x'.repeat(257), fixture.resource), 401, 'MCP_GRANT_INVALID'],
    ];
    for (const [url, requestHeaders, status, code] of cases) {
      const response = await fetch(url, { headers: requestHeaders });
      assert.equal(response.status, status, `${url}: ${await response.clone().text()}`);
      assert.equal(errorCode(await responseJson(response)), code);
    }

    const mismatchedCheck = await fetch(`${baseUrl}/api/internal/mcp/grants/check`, {
      method: 'POST',
      headers: delegatedHeaders(serviceToken, `${claims.grant_id}-tampered`, fixture.resource),
      body: JSON.stringify({ grant_id: claims.grant_id, resource: fixture.resource }),
    });
    assert.equal(mismatchedCheck.status, 401);
    assert.equal(errorCode(await responseJson(mismatchedCheck)), 'MCP_GRANT_INVALID');

    const duplicate = await rawGet(`${baseUrl}/api/auth/profile`, {
      Authorization: `Bearer ${serviceToken}`,
      'X-Allye-Grant-Id': [claims.grant_id, claims.grant_id],
      'X-Allye-Mcp-Resource': fixture.resource,
    });
    assert.equal(duplicate.status, 401);
    assert.equal(errorCode(duplicate.body), 'MCP_GRANT_INVALID');
    const hiddenServiceBearer = await rawGet(`${baseUrl}/api/auth/profile`, {
      Authorization: ['Bearer not-an-oauth-token', `Bearer ${serviceToken}`],
    });
    assert.equal(hiddenServiceBearer.status, 401);
    assert.equal(errorCode(hiddenServiceBearer.body), 'MCP_SERVICE_UNAUTHORIZED');
  });

  await t.test('resource scope is a ceiling and never substitutes for RBAC', async () => {
    await fixture.database.query('UPDATE oauth_grants SET scopes=$2 WHERE id=$1', [claims.grant_id, []]);
    try {
      const response = await fetch(`${baseUrl}/api/auth/profile`, { headers });
      assert.equal(response.status, 403);
      assert.equal(errorCode(await responseJson(response)), 'MCP_INSUFFICIENT_SCOPE');
    } finally {
      await fixture.database.query('UPDATE oauth_grants SET scopes=$2 WHERE id=$1', [claims.grant_id, ['mcp:tools']]);
    }
  });

  await t.test('public OAuth access and PAT bearers never authenticate the private boundary', async () => {
    for (const authorization of [`Bearer ${tokens.access_token}`, 'Bearer pat_not-a-real-service-token']) {
      const response = await fetch(`${baseUrl}/api/internal/mcp/grants/check`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_id: claims.grant_id, resource: fixture.resource }),
      });
      assert.equal(response.status, 401);
      assert.equal(errorCode(await responseJson(response)), 'MCP_SERVICE_UNAUTHORIZED');
    }
  });

  await t.test('AC-04 forged service bearers never authenticate the internal delegation route', async () => {
    const [encodedHeader, encodedClaims] = serviceToken.split('.');
    const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'));
    const serviceClaims = jwtClaims(serviceToken);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const forge = (kid, overrides = {}) => sign({ ...serviceClaims, ...overrides }, privateKey, { algorithm: 'RS256', header: { alg: 'RS256', typ: 'at+jwt', kid } });
    const unsigned = Buffer.from(JSON.stringify({ alg: 'none', typ: 'at+jwt', kid: header.kid })).toString('base64url');
    const tokensByCase = {
      'unknown kid': forge('oauth-test-unknown-kid'),
      'other key under the published kid': forge(header.kid),
      'other issuer signed by another key': forge(header.kid, { iss: 'http://127.0.0.1:39997/oauth/v2' }),
      'other audience signed by another key': forge(header.kid, { aud: fixture.resource }),
      'alg none': `${unsigned}.${encodedClaims}.`,
      'alg none with a dummy signature': `${unsigned}.${encodedClaims}.${Buffer.from('x').toString('base64url')}`,
    };
    for (const [label, forged] of Object.entries(tokensByCase)) {
      const response = await fetch(`${baseUrl}/api/internal/mcp/grants/check`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${forged}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_id: claims.grant_id, resource: fixture.resource }),
      });
      assert.equal(response.status, 401, label);
      assert.equal(errorCode(await responseJson(response)), 'MCP_SERVICE_UNAUTHORIZED', label);
    }
  });

  await t.test('AC-04 a valid service token is not a delegation for a route outside the allowlist', async () => {
    const response = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: delegatedHeaders(serviceToken, claims.grant_id, fixture.resource),
      body: '{}',
    });
    assert.equal(response.status, 403, await response.clone().text());
    assert.equal(errorCode(await responseJson(response)), 'MCP_FORBIDDEN');
  });

  await t.test('AC-05 duplicated delegation headers are rejected with pinned status and code', async () => {
    const cases = [
      ['X-Allye-Grant-Id', { 'X-Allye-Grant-Id': [claims.grant_id, claims.grant_id] }, 401, 'MCP_GRANT_INVALID'],
      ['X-Allye-Mcp-Resource', { 'X-Allye-Mcp-Resource': [fixture.resource, fixture.resource] }, 401, 'MCP_GRANT_INVALID'],
      ['X-Team-Id', { 'X-Team-Id': [ids.teamA1, ids.teamA1] }, 403, 'MCP_FORBIDDEN'],
      ['Authorization', { Authorization: [`Bearer ${serviceToken}`, `Bearer ${serviceToken}`] }, 401, 'MCP_SERVICE_UNAUTHORIZED'],
    ];
    for (const [label, duplicated, status, code] of cases) {
      const result = await rawGet(`${baseUrl}/api/auth/profile`, {
        Authorization: `Bearer ${serviceToken}`,
        'X-Allye-Grant-Id': claims.grant_id,
        'X-Allye-Mcp-Resource': fixture.resource,
        ...duplicated,
      });
      assert.equal(result.status, status, label);
      assert.equal(errorCode(result.body), code, label);
    }
  });

  await t.test('AC-05 a missing service token and a missing grant or resource header are 401 with MCP_* codes', async () => {
    const noService = await rawGet(`${baseUrl}/api/auth/profile`, { 'X-Allye-Grant-Id': claims.grant_id, 'X-Allye-Mcp-Resource': fixture.resource });
    assert.equal(noService.status, 401);
    assert.equal(errorCode(noService.body), 'MCP_SERVICE_UNAUTHORIZED');
    for (const missing of ['X-Allye-Grant-Id', 'X-Allye-Mcp-Resource']) {
      const requestHeaders = { Authorization: `Bearer ${serviceToken}`, 'X-Allye-Grant-Id': claims.grant_id, 'X-Allye-Mcp-Resource': fixture.resource };
      delete requestHeaders[missing];
      const result = await rawGet(`${baseUrl}/api/auth/profile`, requestHeaders);
      assert.equal(result.status, 401, missing);
      assert.equal(errorCode(result.body), 'MCP_GRANT_INVALID', missing);
    }
  });

  await t.test('AC-05 the delegation route refuses a grant, resource or team the user does not hold', async () => {
    const cases = [
      ['unknown grant', delegatedHeaders(serviceToken, `${claims.grant_id}-unknown`, fixture.resource), 401, 'MCP_GRANT_INVALID'],
      ['resource not registered', delegatedHeaders(serviceToken, claims.grant_id, 'http://127.0.0.1:39996/mcp'), 401, 'MCP_GRANT_INVALID'],
      ['grant bound to another registered resource', delegatedHeaders(serviceToken, claims.grant_id, fixture.otherResource), 401, 'MCP_GRANT_INVALID'],
      ['team of another tenant', delegatedHeaders(serviceToken, claims.grant_id, fixture.resource, ids.teamB1), 403, 'MCP_FORBIDDEN'],
      ['team that does not exist', delegatedHeaders(serviceToken, claims.grant_id, fixture.resource, 'oauth-test-no-such-team'), 403, 'MCP_FORBIDDEN'],
    ];
    for (const [label, requestHeaders, status, code] of cases) {
      const response = await fetch(`${baseUrl}/api/auth/profile`, { headers: requestHeaders });
      assert.equal(response.status, status, label);
      assert.equal(errorCode(await responseJson(response)), code, label);
    }
  });

  await t.test('partial OAuth signals cannot fall through to public login handlers', async () => {
    const parts = serviceToken.split('.');
    const malformedJson = Buffer.from('not-json').toString('base64url');
    const candidates = [
      `bearer ${serviceToken}`,
      `Bearer ${parts[0]}.${malformedJson}.${parts[2]}`,
      `Bearer ${malformedJson}.${parts[1]}.${parts[2]}`,
      `Bearer ${parts[0]}.${parts[1]}.`,
    ];
    for (const authorization of candidates) {
      const response = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(response.status, 401);
      assert.equal(errorCode(await responseJson(response)), 'MCP_SERVICE_UNAUTHORIZED');
    }
  });

  await t.test('registered literal handlers cannot collide with an allowed parameter route', async () => {
    const response = await fetch(`${baseUrl}/api/skills/marketplace/list`, { headers });
    assert.equal(response.status, 403, await response.clone().text());
    assert.equal(errorCode(await responseJson(response)), 'MCP_FORBIDDEN');
  });

  await t.test('team authority is refreshed from active same-tenant membership', async () => {
    const foreign = await fetch(`${baseUrl}/api/auth/profile`, {
      headers: delegatedHeaders(serviceToken, claims.grant_id, fixture.resource, ids.teamB1),
    });
    assert.equal(foreign.status, 403);
    assert.equal(errorCode(await responseJson(foreign)), 'MCP_FORBIDDEN');

    const membershipTokens = await fixture.connect(client.client_id);
    const membershipGrant = jwtClaims(membershipTokens.access_token).grant_id;
    await fixture.database.query('DELETE FROM team_members WHERE user_id=$1 AND team_id IN ($2,$3)', [ids.user, ids.teamA1, ids.teamA2]);
    try {
      const removed = await fetch(`${baseUrl}/api/auth/profile`, {
        headers: delegatedHeaders(serviceToken, membershipGrant, fixture.resource, ids.teamA1),
      });
      assert.equal(removed.status, 403);
      assert.equal(errorCode(await responseJson(removed)), 'MCP_FORBIDDEN');
      const userScoped = await fetch(`${baseUrl}/api/auth/profile`, {
        headers: delegatedHeaders(serviceToken, membershipGrant, fixture.resource),
      });
      assert.equal(userScoped.status, 200, await userScoped.clone().text());
      assert.deepEqual((await userScoped.json()).data.teams, []);
    } finally {
      for (const teamId of [ids.teamA1, ids.teamA2]) {
        await fixture.database.query('INSERT INTO team_members(id,user_id,team_id) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING', [`${teamId}-member`, ids.user, teamId]);
      }
    }
  });

  await t.test('membership loss is forbidden without invalidating the user grant', async () => {
    await fixture.database.query("UPDATE tenant_users SET status='inactive' WHERE user_id=$1 AND tenant_id=$2", [ids.user, ids.tenantA]);
    try {
      const response = await fetch(`${baseUrl}/api/internal/mcp/grants/check`, {
        method: 'POST',
        headers: delegatedHeaders(serviceToken, claims.grant_id, fixture.resource),
        body: JSON.stringify({ grant_id: claims.grant_id, resource: fixture.resource }),
      });
      assert.equal(response.status, 403);
      assert.equal(errorCode(await responseJson(response)), 'MCP_FORBIDDEN');
      assert.equal((await fixture.grants.find(claims.grant_id)).revokedAt, null);
    } finally {
      await fixture.database.query("UPDATE tenant_users SET status='active' WHERE user_id=$1 AND tenant_id=$2", [ids.user, ids.tenantA]);
    }
  });

  await t.test('RBAC denial and permission database failure are distinct and pre-execution', async () => {
    const title = 'oauth-delegation-preexecution-canary';
    const groupId = 'oauth-test-delegation-empty-group';
    const membershipId = 'oauth-test-delegation-group-member';
    const tenantUserId = `${ids.tenantA}-member`;
    const count = async () => Number((await fixture.database.query('SELECT COUNT(*) AS count FROM projects WHERE tenant_id=$1 AND name=$2', [ids.tenantA, title])).rows[0].count);
    await fixture.database.query('INSERT INTO access_groups(id,tenant_id,name) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING', [groupId, ids.tenantA, 'OAuth delegation empty group']);
    await fixture.database.query('INSERT INTO tenant_user_access_groups(id,user_id,group_id) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING', [membershipId, tenantUserId, groupId]);
    try {
      const before = await count();
      const denied = await fetch(`${baseUrl}/api/projects`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: title, key: 'ODCANARY', team_id: ids.teamA1 }),
      });
      assert.equal(denied.status, 403, await denied.clone().text());
      assert.equal(errorCode(await responseJson(denied)), 'MCP_FORBIDDEN');
      assert.equal(await count(), before);

      await fixture.database.query('ALTER TABLE access_group_permissions RENAME TO access_group_permissions_oauth_test_blocked');
      try {
        const unavailable = await fetch(`${baseUrl}/api/projects`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: title, key: 'ODCANARY', team_id: ids.teamA1 }),
        });
        assert.equal(unavailable.status, 503, await unavailable.clone().text());
        assert.equal(errorCode(await responseJson(unavailable)), 'MCP_AUTH_UNAVAILABLE');
        assert.equal(await count(), before);
      } finally {
        await fixture.database.query('ALTER TABLE access_group_permissions_oauth_test_blocked RENAME TO access_group_permissions');
      }
    } finally {
      await fixture.database.query('DELETE FROM tenant_user_access_groups WHERE id=$1', [membershipId]);
      await fixture.database.query('DELETE FROM access_groups WHERE id=$1', [groupId]);
    }
  });

  await t.test('revocation committed between operations is observed before the next controller', async () => {
    const revocable = await fixture.connect(client.client_id);
    const grantId = jwtClaims(revocable.access_token).grant_id;
    const revocableHeaders = delegatedHeaders(serviceToken, grantId, fixture.resource, ids.teamA1);
    const admitted = await fetch(`${baseUrl}/api/internal/mcp/grants/check`, {
      method: 'POST',
      headers: delegatedHeaders(serviceToken, grantId, fixture.resource),
      body: JSON.stringify({ grant_id: grantId, resource: fixture.resource }),
    });
    assert.equal(admitted.status, 200);
    await fixture.grants.revoke(grantId, {
      userId: ids.user,
      correlationId: 'oauth-delegation-test-revoke',
      reason: 'user_request',
    });
    const response = await fetch(`${baseUrl}/api/auth/profile`, { headers: revocableHeaders });
    assert.equal(response.status, 401);
    assert.equal(errorCode(await responseJson(response)), 'MCP_GRANT_INVALID');
  });
});
