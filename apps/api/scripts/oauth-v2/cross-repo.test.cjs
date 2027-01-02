const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { existsSync } = require('node:fs');
const { createServer, request: proxyRequest } = require('node:http');
const { once } = require('node:events');
const { resolve } = require('node:path');
const { spawn } = require('node:child_process');
const { NestFactory } = require('@nestjs/core');
const { ValidationPipe } = require('@nestjs/common');
const { startProviderFixture } = require('./provider-fixture.cjs');
const { ids: fixtureIds, pool } = require('./fixtures.cjs');
// Domain tools require UUID team IDs; authorization directory IDs remain opaque.
const ids = { ...fixtureIds,
  teamA1: '22920000-0000-4000-8000-000000000001',
  teamA2: '22920000-0000-4000-8000-000000000002',
  teamB1: '22920000-0000-4000-8000-000000000003',
};

/*
 * Cross-repository ownership is intentionally narrow here. This runner proves
 * the compiled API/provider and real processes of the built MCP server
 * (apps/mcp) agree on their wire contracts. provider.test.cjs remains the
 * authoritative proof for code and refresh races, replay, commit failure/lost response, and the exact
 * 90-day clock boundary; duplicating those state-machine tests here would add
 * a second OAuth engine fixture rather than useful coverage.
 * revoke.test.cjs owns UI/RFC 7009 convergence and ownership pagination.
 * The MCP focused validator/transport suites own malformed JWT, JWKS cache,
 * unknown-kid/fetch-down and malformed protocol framing edges. This file uses
 * only tokens issued by the native provider for successful HTTP paths.
 *
 * Required inputs are the builds of apps/api and apps/mcp of this repository and
 * a prepared/seeded disposable database with identical DATABASE_URL and
 * OAUTH_DATABASE_URL values. Missing inputs fail; there is no CI skip,
 * in-memory positive path or credential fallback.
 *
 * This automated runner does not claim browser/social/MFA coverage, any of the
 * Claude Code/Codex/OpenCode/Pi harness rows, or a real one-hour wait. Those
 * W6 observations require the named binaries, native credential stores and an
 * authorized human. It does prove a still-signed access token is rejected when
 * its PostgreSQL grant expires, across the API/MCP process boundary.
 */

const FRONTEND_ORIGIN = 'http://127.0.0.1:3000';
const CALLBACK_URL = 'http://127.0.0.1:39991/callback';
const PROTOCOL_VERSION = '2025-06-18';
const OPENING = { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'oauth-cross-repo-test', version: '1' } };
const GRANT_REFUSED = 'The MCP grant is invalid or no longer active.';
const MCP_APP = resolve(__dirname, '../../../mcp');
const MCP_ENTRY = resolve(MCP_APP, 'dist/main.js');
const OTHER_MEMBER_ID = 'oauth-test-cross-repo-other-member';
const TEST_PERMISSION_GROUPS = [
  ['oauth-test-cross-repo-group-a', ids.tenantA, `${ids.tenantA}-member`],
  ['oauth-test-cross-repo-group-b', ids.tenantB, `${ids.tenantB}-member`, OTHER_MEMBER_ID],
];
const FOREIGN_PROJECT_ID = '22920000-0000-4000-8000-000000000098';
const FOREIGN_PROJECT_NAME = 'oauth-cross-repo-foreign-project';
const WRITE_CANARY_TITLE = 'oauth-cross-repo-write-must-not-retry';

function jwtClaims(token) {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
}
const PROCESS_REGISTRY = new WeakMap();

function fingerprint(value) {
  return value ? createHash('sha256').update(value).digest('hex').slice(0, 16) : null;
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

/** A web access token minted by the fixture's compiled JwtService (real API token claims). */
function webToken(fixture, userId = ids.user) {
  return fixture.webTokens.access(userId);
}

async function registerClient(fixture, name) {
  const response = await fixture.register({ client_name: name });
  assert.equal(response.status, 201, `DCR failed with HTTP ${response.status}`);
  return response.json();
}

async function authorizeGrant(fixture, clientId, tenantId, resource, bearer) {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(16).toString('hex');
  const parameters = new URLSearchParams({
    client_id: clientId,
    redirect_uri: CALLBACK_URL,
    response_type: 'code',
    scope: 'mcp:tools offline_access',
    resource,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state,
  });
  const cookies = new Map();
  const started = await fetch(`${fixture.issuer}/authorize?${parameters}`, { redirect: 'manual' });
  assert.equal(started.status, 303, `authorize failed with HTTP ${started.status}`);
  rememberCookies(started, cookies);
  const interactionUrl = new URL(started.headers.get('location'), fixture.issuer).href;

  const details = await fetch(`${interactionUrl}/details`, {
    headers: {
      Authorization: `Bearer ${bearer}`,
      Cookie: cookieHeader(cookies),
      Origin: FRONTEND_ORIGIN,
    },
  });
  assert.equal(details.status, 200, `interaction details failed with HTTP ${details.status}`);
  const view = await details.json();
  const decision = await fetch(`${interactionUrl}/decision`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      Cookie: cookieHeader(cookies),
      Origin: FRONTEND_ORIGIN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      decision: 'approve',
      tenant_id: tenantId,
      csrf_token: view.csrf_token,
    }),
  });
  assert.equal(decision.status, 200, `interaction decision failed with HTTP ${decision.status}`);

  let url = (await decision.json()).redirect_uri;
  let code;
  for (let redirects = 0; redirects < 8; redirects += 1) {
    const response = await fetch(url, {
      redirect: 'manual',
      headers: { Cookie: cookieHeader(cookies) },
    });
    rememberCookies(response, cookies);
    assert([302, 303].includes(response.status), `authorization resume failed with HTTP ${response.status}`);
    url = new URL(response.headers.get('location'), fixture.issuer).href;
    if (url.startsWith(CALLBACK_URL)) {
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
    redirect_uri: CALLBACK_URL,
    code,
    code_verifier: verifier,
    resource,
  });
  assert.equal(tokenResponse.status, 200, `code exchange failed with HTTP ${tokenResponse.status}`);
  const tokens = await tokenResponse.json();
  assert.equal(typeof tokens.access_token, 'string');
  assert.equal(typeof tokens.refresh_token, 'string');
  assert(tokens.refresh_token.length > 0);
  return { ...tokens, grantId: jwtClaims(tokens.access_token).grant_id };
}

async function installCrossRepoPermissions(database) {
  // A default team of an earlier run would hide a default team that leaks between organizations.
  await database.query('DELETE FROM user_tenant_settings WHERE user_id=ANY($1::text[])', [[ids.user, ids.otherUser]]);
  await database.query('DELETE FROM team_members WHERE user_id=$1 AND team_id=ANY($2::text[])', [ids.user, [fixtureIds.teamA1, fixtureIds.teamA2, fixtureIds.teamB1]]);
  for (const [id, tenantId, name, prefix] of [
    [ids.teamA1, ids.tenantA, 'Cross OAuth Team A1', 'XOA1'],
    [ids.teamA2, ids.tenantA, 'Cross OAuth Team A2', 'XOA2'],
    [ids.teamB1, ids.tenantB, 'Cross OAuth Team B1', 'XOB1'],
  ]) {
    await database.query('INSERT INTO teams(id,tenant_id,name,prefix) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO NOTHING', [id, tenantId, name, prefix]);
    await database.query('INSERT INTO team_members(id,user_id,team_id) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING', [`${id}-member`, ids.user, id]);
  }
  await database.query(
    "INSERT INTO tenant_users(id,tenant_id,user_id,email,name) VALUES($1,$2,$3,'oauth-test-2@example.invalid','OAuth Test Two') ON CONFLICT(id) DO NOTHING",
    [OTHER_MEMBER_ID, ids.tenantB, ids.otherUser],
  );
  await database.query('INSERT INTO team_members(id,user_id,team_id) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING', [`${OTHER_MEMBER_ID}-team`, ids.otherUser, ids.teamB1]);
  for (const [groupId, tenantId, ...tenantUserIds] of TEST_PERMISSION_GROUPS) {
    await database.query('DELETE FROM tenant_user_access_groups WHERE group_id=$1', [groupId]);
    await database.query('DELETE FROM access_group_permissions WHERE group_id=$1', [groupId]);
    await database.query('DELETE FROM access_groups WHERE id=$1', [groupId]);
    await database.query(
      'INSERT INTO access_groups(id,tenant_id,name) VALUES($1,$2,$3)',
      [groupId, tenantId, `Cross-repo ${tenantId}`],
    );
    await database.query(
      "INSERT INTO access_group_permissions(id,group_id,module,action) VALUES($1,$2,'projects','select'),($3,$2,'projects','insert')",
      [`${groupId}-select`, groupId, `${groupId}-insert`],
    );
    for (const tenantUserId of tenantUserIds) {
      await database.query(
        'INSERT INTO tenant_user_access_groups(id,user_id,group_id) VALUES($1,$2,$3)',
        [`${groupId}-${tenantUserId}`, tenantUserId, groupId],
      );
    }
  }
}

async function removeCrossRepoRows(database) {
  await database.query('DELETE FROM projects WHERE name=ANY($1::text[])', [[WRITE_CANARY_TITLE, FOREIGN_PROJECT_NAME]]);
  await database.query("DELETE FROM auth_pats WHERE name='OAuth cross-repo STDIO fixture'");
  for (const [groupId] of TEST_PERMISSION_GROUPS) {
    await database.query('DELETE FROM tenant_user_access_groups WHERE group_id=$1', [groupId]);
    await database.query('DELETE FROM access_group_permissions WHERE group_id=$1', [groupId]);
    await database.query('DELETE FROM access_groups WHERE id=$1', [groupId]);
  }
  await database.query('DELETE FROM user_tenant_settings WHERE user_id=ANY($1::text[])', [[ids.user, ids.otherUser]]);
  await database.query('DELETE FROM tenant_users WHERE id=$1', [OTHER_MEMBER_ID]);
  await database.query('DELETE FROM team_members WHERE team_id=ANY($1::text[])', [[ids.teamA1, ids.teamA2, ids.teamB1]]);
  await database.query('DELETE FROM teams WHERE id=ANY($1::text[])', [[ids.teamA1, ids.teamA2, ids.teamB1]]);
  for (const teamId of [fixtureIds.teamA1, fixtureIds.teamA2, fixtureIds.teamB1]) {
    await database.query('INSERT INTO team_members(id,user_id,team_id) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING', [`${teamId}-member`, ids.user, teamId]);
  }
}

async function startApiReplica() {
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
  return { app, port: address.port };
}

function apiError(status, code, message) {
  return JSON.stringify({ error: { statusCode: status, message: { code, message } } });
}

async function startApiCluster(t) {
  const replicas = [await startApiReplica(), await startApiReplica()];
  const requests = [];
  const controls = {
    rejectNextServiceCheck: false,
    afterNextCheck: null,
    failNextWrite: false,
  };
  let nextReplica = 0;

  const server = createServer((req, res) => {
    const handle = async () => {
      const target = new URL(req.url, 'http://127.0.0.1');
      const authorization = req.headers.authorization || '';
      const entry = {
        method: req.method,
        path: target.pathname,
        authorization: fingerprint(authorization),
        grantId: req.headers['x-allye-grant-id'],
        status: null,
      };
      requests.push(entry);
      const isCheck = req.method === 'POST' && target.pathname === '/api/internal/mcp/grants/check';

      if (isCheck && controls.rejectNextServiceCheck) {
        controls.rejectNextServiceCheck = false;
        entry.status = 401;
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(apiError(401, 'MCP_SERVICE_UNAUTHORIZED', 'The internal service credential was refused.'));
        return;
      }
      if (req.method === 'POST' && target.pathname === '/api/projects' && controls.failNextWrite) {
        controls.failNextWrite = false;
        entry.status = 503;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(apiError(503, 'MCP_AUTH_UNAVAILABLE', 'The dependency is unavailable before execution.'));
        return;
      }

      const replica = replicas[nextReplica++ % replicas.length];
      const upstream = proxyRequest({
        hostname: '127.0.0.1',
        port: replica.port,
        path: req.url,
        method: req.method,
        headers: req.headers,
      });
      upstream.on('response', response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', async () => {
          entry.status = response.statusCode;
          try {
            if (isCheck && response.statusCode === 200 && controls.afterNextCheck) {
              const hook = controls.afterNextCheck;
              controls.afterNextCheck = null;
              await hook();
            }
            res.writeHead(response.statusCode, response.headers);
            res.end(Buffer.concat(chunks));
          } catch {
            if (!res.headersSent) res.writeHead(503);
            res.end();
          }
        });
      });
      upstream.on('error', () => {
        entry.status = 503;
        if (!res.headersSent) res.writeHead(503);
        res.end();
      });
      req.pipe(upstream);
    };
    handle().catch(() => {
      if (!res.headersSent) res.writeHead(503);
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');

  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await once(server, 'close');
    await Promise.all(replicas.map(replica => replica.app.close()));
  });
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests, controls, replicas };
}

class TestProcess {
  constructor(child, secretValues = []) {
    this.child = child;
    this.secretValues = secretValues.filter(Boolean);
    this.stdout = '';
    this.stderr = '';
    this.stdoutLines = [];
    this.stdoutWaiters = [];
    this.partialLine = '';
    this.spawnError = null;
    child.on('error', error => {
      this.spawnError = error;
      this.stderr += `\nprocess spawn failed: ${error.message}`;
    });
    child.stdout.on('data', chunk => {
      const text = chunk.toString('utf8');
      this.stdout += text;
      this.partialLine += text;
      const lines = this.partialLine.split('\n');
      this.partialLine = lines.pop();
      for (const line of lines) this._pushLine(line);
    });
    child.stderr.on('data', chunk => {
      this.stderr += chunk.toString('utf8');
    });
  }

  _pushLine(line) {
    const waiter = this.stdoutWaiters.shift();
    if (waiter) waiter.resolve(line);
    else this.stdoutLines.push(line);
  }

  rawOutput() {
    return `${this.stdout}\n${this.stderr}`;
  }

  safeOutput() {
    let output = this.rawOutput();
    for (const secret of this.secretValues) output = output.split(secret).join('[REDACTED]');
    return output;
  }

  async nextJson(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      let line;
      if (this.stdoutLines.length) {
        line = this.stdoutLines.shift();
      } else {
        line = await new Promise((resolveLine, rejectLine) => {
          const waiter = { resolve: resolveLine };
          this.stdoutWaiters.push(waiter);
          const timer = setTimeout(() => {
            const index = this.stdoutWaiters.indexOf(waiter);
            if (index >= 0) this.stdoutWaiters.splice(index, 1);
            rejectLine(new Error('Timed out waiting for STDIO JSON'));
          }, Math.max(1, deadline - Date.now()));
          waiter.resolve = value => {
            clearTimeout(timer);
            resolveLine(value);
          };
        });
      }
      try {
        return JSON.parse(line);
      } catch {
        // Non-protocol stdout is ignored but retained for diagnostics.
      }
    }
    throw new Error('Timed out waiting for STDIO JSON');
  }

  async stop() {
    if (this.spawnError || this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = once(this.child, 'exit');
    this.child.kill('SIGTERM');
    const graceful = await Promise.race([
      exited.then(() => true),
      new Promise(resolveTimeout => setTimeout(() => resolveTimeout(false), 3000)),
    ]);
    if (!graceful && this.child.exitCode === null) {
      this.child.kill('SIGKILL');
      await exited;
    }
  }
}

function spawnMcp(t, env, secrets = []) {
  const child = spawn(process.execPath, [MCP_ENTRY], {
    cwd: MCP_APP,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const processCapture = new TestProcess(child, secrets);
  const tracked = PROCESS_REGISTRY.get(t) || [];
  tracked.push(processCapture);
  PROCESS_REGISTRY.set(t, tracked);
  t.after(() => processCapture.stop());
  return processCapture;
}

async function waitForHealth(processCapture, baseUrl) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (processCapture.spawnError || processCapture.child.exitCode !== null) {
      throw new Error(`MCP process exited during startup:\n${processCapture.safeOutput()}`);
    }
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.status === 200) return;
    } catch {
      // Child has not bound the port yet.
    }
    await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
  }
  throw new Error(`MCP process did not become healthy:\n${processCapture.safeOutput()}`);
}

async function startHttpMcp(t, fixture, apiBaseUrl, resource, accessTokens = []) {
  const port = Number(new URL(resource).port);
  const config = fixture.replicas[0].keys.config;
  const processCapture = spawnMcp(t, {
    ALLYE_TRANSPORT_MODE: 'http',
    ALLYE_HTTP_HOST: '127.0.0.1',
    ALLYE_HTTP_PORT: String(port),
    ALLYE_API_URL: apiBaseUrl,
    ALLYE_HTTP_TIMEOUT: '5',
    ALLYE_AUTH_SERVER_URL: fixture.issuer,
    ALLYE_JWKS_URL: `${fixture.issuer}/jwks`,
    ALLYE_MCP_RESOURCE: resource,
    ALLYE_INTERNAL_RESOURCE: config.internalResource,
    ALLYE_ALLOWED_ORIGINS: JSON.stringify([FRONTEND_ORIGIN]),
    ALLYE_MCP_CLIENT_ID: config.serviceClientId,
    ALLYE_MCP_CLIENT_SECRET: config.serviceClientSecret,
    ALLYE_LOG_LEVEL: 'INFO',
    ALLYE_PAT_TOKEN: '',
  }, [config.serviceClientSecret, ...accessTokens]);
  const baseUrl = new URL(resource).origin;
  await waitForHealth(processCapture, baseUrl);
  return { process: processCapture, baseUrl };
}

async function rpc(server, token, method, params, options = {}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...(method === 'initialize' ? {} : { 'MCP-Protocol-Version': PROTOCOL_VERSION }),
    ...(options.headers || {}),
  };
  const suffix = options.query ? `?${options.query}` : '';
  const response = await fetch(`${server.baseUrl}/mcp${suffix}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: options.id || randomBytes(4).toString('hex'), method, ...(params ? { params } : {}) }),
  });
  let payload;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }
  return { status: response.status, payload, headers: response.headers };
}

async function successfulRpc(server, token, method, params) {
  const result = await rpc(server, token, method, params);
  assert.equal(result.status, 200, `${method} returned HTTP ${result.status}`);
  assert.equal(result.payload?.error, undefined, `${method} returned a JSON-RPC error`);
  assert.notEqual(result.payload?.result?.isError, true, `${method} returned a tool error`);
  return result.payload;
}

function callTool(server, token, name, args) {
  return successfulRpc(server, token, 'tools/call', { name, arguments: args });
}

function resultText(payload) {
  return (payload?.result?.content || [])
    .filter(item => item && item.type === 'text')
    .map(item => item.text)
    .join('\n');
}

/** 401 and 403 carry the OAuth error body, never a result. */
function assertRefused(response, status, error, description) {
  assert.equal(response.status, status);
  assert.equal(response.payload?.error, error);
  if (description) assert.equal(response.payload.error_description, description);
  assert.equal(response.payload?.result, undefined);
  if (status === 401) {
    assert.match(response.headers.get('www-authenticate'), /^Bearer resource_metadata="[^"]+\/mcp", error="invalid_token"$/);
  }
}

function pathCount(cluster, method, path) {
  return cluster.requests.filter(entry => entry.method === method && entry.path === path).length;
}

async function startStdioPatMcp(t, apiBaseUrl, pat) {
  return spawnMcp(t, {
    ALLYE_TRANSPORT_MODE: 'stdio',
    ALLYE_API_URL: apiBaseUrl,
    ALLYE_PAT_TOKEN: pat,
    ALLYE_LOG_LEVEL: 'INFO',
  }, [pat]);
}

test('compiled OAuth v2, two Nest replicas and two real MCP resources interoperate', { timeout: 180000 }, async t => {
  assert(existsSync(MCP_ENTRY), 'apps/mcp is not built: run `bun run --cwd apps/mcp build`');
  const fixture = await startProviderFixture(t, {
    interactions: true,
    frontendOrigin: FRONTEND_ORIGIN,
  });
  const cleanupDatabase = pool();
  t.after(async () => {
    try {
      await removeCrossRepoRows(cleanupDatabase);
    } finally {
      await cleanupDatabase.end();
    }
  });
  await installCrossRepoPermissions(fixture.database);

  const clientOne = await registerClient(fixture, 'Cross-repo native client one');
  const clientTwo = await registerClient(fixture, 'Cross-repo native client two');
  const identity = await webToken(fixture);
  const installA1 = await authorizeGrant(fixture, clientOne.client_id, ids.tenantA, fixture.resource, identity);
  const installA2 = await authorizeGrant(fixture, clientOne.client_id, ids.tenantA, fixture.resource, identity);
  const installB = await authorizeGrant(fixture, clientOne.client_id, ids.tenantB, fixture.otherResource, identity);
  const otherClient = await authorizeGrant(fixture, clientTwo.client_id, ids.tenantA, fixture.resource, identity);
  const otherPerson = await authorizeGrant(fixture, clientTwo.client_id, ids.tenantB, fixture.resource, await webToken(fixture, ids.otherUser));

  assert.notEqual(installA1.grantId, installA2.grantId);
  assert.notEqual(installA1.grantId, installB.grantId);
  assert.notEqual(installA1.grantId, otherClient.grantId);

  const cluster = await startApiCluster(t);
  let mcpA = await startHttpMcp(t, fixture, cluster.baseUrl, fixture.resource, [
    installA1.access_token,
    installA2.access_token,
    otherClient.access_token,
    otherPerson.access_token,
  ]);
  const mcpB = await startHttpMcp(t, fixture, cluster.baseUrl, fixture.otherResource, [installB.access_token]);
  let stdioPat;

  await t.test('normative AS and both resource-server discoveries are raw and consistently bound', async () => {
    for (const url of [
      'http://127.0.0.1:3001/.well-known/oauth-authorization-server/oauth/v2',
      `${fixture.issuer}/.well-known/openid-configuration`,
    ]) {
      const response = await fetch(url);
      assert.equal(response.status, 200);
      const metadata = await response.json();
      assert.equal(metadata.issuer, fixture.issuer);
      assert.equal(metadata.token_endpoint, `${fixture.issuer}/token`);
      assert.equal(metadata.data, undefined);
    }
    const jwksResponse = await fetch(`${fixture.issuer}/jwks`);
    assert.equal(jwksResponse.status, 200);
    const jwks = await jwksResponse.json();
    assert(jwks.keys.length > 0);
    assert(jwks.keys.every(key => key.kid && key.kty === 'RSA' && key.d === undefined));

    for (const [server, resource] of [[mcpA, fixture.resource], [mcpB, fixture.otherResource]]) {
      const response = await fetch(`${server.baseUrl}/.well-known/oauth-protected-resource/mcp`);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        resource,
        authorization_servers: [fixture.issuer],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp:tools'],
      });
    }
  });

  await t.test('DCR, S256 consent, refresh and process restart preserve the original grant', async () => {
    const original = await fixture.grants.find(installA1.grantId);
    const refreshResponse = await fixture.token({
      grant_type: 'refresh_token',
      client_id: clientOne.client_id,
      refresh_token: installA1.refresh_token,
      resource: fixture.resource,
    });
    assert.equal(refreshResponse.status, 200, `refresh failed with HTTP ${refreshResponse.status}`);
    const rotated = await refreshResponse.json();
    assert.equal(typeof rotated.refresh_token, 'string');
    assert.notEqual(rotated.refresh_token, installA1.refresh_token);
    assert.equal(jwtClaims(rotated.access_token).grant_id, installA1.grantId);
    assert.deepEqual((await fixture.grants.find(installA1.grantId)).expiresAt, original.expiresAt);

    await mcpA.process.stop();
    mcpA = await startHttpMcp(t, fixture, cluster.baseUrl, fixture.resource, [rotated.access_token]);
    await successfulRpc(mcpA, rotated.access_token, 'ping');
  });

  await t.test('OAuth smoke runs with a native access token and canonical URL', async () => {
    const server = { baseUrl: new URL(fixture.resource).origin };
    for (const [method, params] of [
      ['initialize', OPENING],
      ['tools/list'],
      ['tools/call', { name: 'initialize', arguments: { action: 'init' } }],
    ]) {
      await successfulRpc(server, installA2.access_token, method, params);
    }
  });

  await t.test('every local, cached and downstream operation performs live activity', async () => {
    const requestsBefore = cluster.requests.length;
    const checksBefore = pathCount(cluster, 'POST', '/api/internal/mcp/grants/check');
    await successfulRpc(mcpA, installA2.access_token, 'initialize', OPENING);
    await successfulRpc(mcpA, installA2.access_token, 'tools/list');
    await successfulRpc(mcpA, installA2.access_token, 'ping');
    await callTool(mcpA, installA2.access_token, 'initialize', { action: 'init', include_user_docs: false });
    await callTool(mcpA, installA2.access_token, 'team', { action: 'team_list' });
    await callTool(mcpA, installA2.access_token, 'team', { action: 'team_switch', team_query: 'Cross OAuth Team A2' });
    const current = await callTool(mcpA, installA2.access_token, 'team', { action: 'team_current' });
    assert.match(resultText(current), /OAuth Team A2/);
    await callTool(mcpA, installA2.access_token, 'projects', { action: 'project_list', limit: 1 });
    assert.equal(pathCount(cluster, 'POST', '/api/internal/mcp/grants/check') - checksBefore, 8);
    const externalBearer = fingerprint(`Bearer ${installA2.access_token}`);
    assert(cluster.requests.slice(requestsBefore).every(entry => entry.authorization !== externalBearer));
  });

  await t.test('installations, clients, resources, tenants and team preference remain isolated', async () => {
    await successfulRpc(mcpB, installB.access_token, 'initialize', OPENING);
    await callTool(mcpB, installB.access_token, 'initialize', { action: 'init', include_user_docs: false });
    // The default team belongs to the person and the organization: the one just set in tenant A stays there.
    const beforeChoice = await callTool(mcpB, installB.access_token, 'team', { action: 'team_current' });
    assert.match(resultText(beforeChoice), /^Default team: none\./);
    await callTool(mcpB, installB.access_token, 'team', { action: 'team_switch', team_query: 'Cross OAuth Team B1' });
    const tenantBTeam = await callTool(mcpB, installB.access_token, 'team', { action: 'team_current' });
    assert.match(resultText(tenantBTeam), /OAuth Team B1/);
    await callTool(mcpB, installB.access_token, 'projects', { action: 'project_list', limit: 1 });

    await successfulRpc(mcpA, installA1.access_token, 'initialize', OPENING);
    await callTool(mcpA, installA1.access_token, 'team', { action: 'team_switch', team_query: 'Cross OAuth Team A1' });
    const a1Current = await callTool(mcpA, installA1.access_token, 'team', { action: 'team_current' });
    const a2Current = await callTool(mcpA, installA2.access_token, 'team', { action: 'team_current' });
    const bCurrent = await callTool(mcpB, installB.access_token, 'team', { action: 'team_current' });
    assert.match(resultText(a1Current), /OAuth Team A1/);
    assert.match(resultText(a2Current), /OAuth Team A1/);
    assert.match(resultText(bCurrent), /OAuth Team B1/);
    await successfulRpc(mcpA, otherClient.access_token, 'ping');

    const wrongResourceA = await rpc(mcpB, installA1.access_token, 'ping');
    const wrongResourceB = await rpc(mcpA, installB.access_token, 'ping');
    assertRefused(wrongResourceA, 401, 'invalid_token');
    assertRefused(wrongResourceB, 401, 'invalid_token');
  });

  await t.test('50 requests of two people of different organizations at the same time never mix', async () => {
    const people = [
      { ...installA2, own: [ids.user, ids.tenantA, ids.teamA1, ids.teamA2] },
      { ...otherPerson, own: [ids.otherUser, ids.tenantB, ids.teamB1] },
    ];
    // What each answer must show of its caller, by position in `own`.
    const messages = [
      ['initialize', OPENING, [0, 1, 2]],
      ['resources/read', { uri: 'allye://my-teams' }, [2]],
      ['tools/call', { name: 'initialize', arguments: { action: 'init' } }, [0, 1, 2]],
      ['tools/call', { name: 'team', arguments: { action: 'team_list' } }, [2]],
      ['tools/call', { name: 'projects', arguments: { action: 'project_list', limit: 1 } }, []],
    ];
    const requests = Array.from({ length: 50 }, (_, index) => ({ person: index % 2, message: messages[index % messages.length] }));
    const before = cluster.requests.length;
    const answers = await Promise.all(
      requests.map(({ person, message: [method, params] }) => successfulRpc(mcpA, people[person].access_token, method, params)),
    );
    for (const [index, payload] of answers.entries()) {
      const { person, message: [method, , shown] } = requests[index];
      const text = JSON.stringify(payload);
      for (const position of shown) assert(text.includes(people[person].own[position]), `${method} misses its caller`);
      for (const mark of people[1 - person].own) assert.equal(text.includes(mark), false, `${method} shows the other person`);
    }
    const sent = cluster.requests.slice(before);
    for (const { grantId } of people) {
      assert.equal(sent.filter(entry => entry.grantId === grantId && entry.path === '/api/internal/mcp/grants/check').length, 25);
    }
    assert(sent.every(entry => people.some(({ grantId }) => grantId === entry.grantId)));
  });

  await t.test('current team membership is authoritative and a foreign team is forbidden', async () => {
    // `skills` sends the team in the header that the API checks against the current membership.
    const listSkills = teamId => rpc(mcpA, installA2.access_token, 'tools/call', {
      name: 'skills',
      arguments: { action: 'skill_list', team_id: teamId, limit: 1 },
    });
    assertRefused(await listSkills(ids.teamB1), 403, 'access_denied', 'The MCP operation is not permitted.');
    const member = await listSkills(ids.teamA2);
    assert.equal(member.status, 200);
    assert.notEqual(member.payload?.result?.isError, true);

    // A project list only filters: a team of somebody else is an empty list, not a refusal.
    await fixture.database.query(
      "INSERT INTO projects(id,tenant_id,team_id,name,key,created_by,updated_at) VALUES($1,$2,$3,$4,'OXFOREIGN',$5,NOW())",
      [FOREIGN_PROJECT_ID, ids.tenantB, ids.teamB1, FOREIGN_PROJECT_NAME, ids.user],
    );
    const own = await callTool(mcpB, installB.access_token, 'projects', { action: 'project_list', team_id: ids.teamB1 });
    assert.match(resultText(own), new RegExp(FOREIGN_PROJECT_NAME));
    const foreign = await callTool(mcpA, installA2.access_token, 'projects', { action: 'project_list', team_id: ids.teamB1 });
    assert.doesNotMatch(resultText(foreign), new RegExp(FOREIGN_PROJECT_NAME));

    await fixture.database.query('DELETE FROM team_members WHERE user_id=$1 AND team_id=$2', [ids.user, ids.teamA2]);
    try {
      assertRefused(await listSkills(ids.teamA2), 403, 'access_denied', 'The MCP operation is not permitted.');
    } finally {
      await fixture.database.query(
        'INSERT INTO team_members(id,user_id,team_id) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING',
        [`${ids.teamA2}-member`, ids.user, ids.teamA2],
      );
    }
  });

  await t.test('ordinary domain errors remain JSON-RPC tool errors instead of auth statuses', async () => {
    const missing = await rpc(mcpA, installA2.access_token, 'tools/call', {
      name: 'projects',
      arguments: { action: 'project_get', project: '22920000-0000-4000-8000-000000000099', team_id: ids.teamA2 },
    });
    assert.equal(missing.status, 200);
    assert.equal(missing.payload?.error, undefined);
    assert.equal(missing.payload?.result?.isError, true);
  });

  await t.test('explicit service refusal reissues once; a failed write is never retried', async () => {
    const beforeChecks = cluster.requests.length;
    cluster.controls.rejectNextServiceCheck = true;
    await successfulRpc(mcpA, installA2.access_token, 'ping');
    const checkAttempts = cluster.requests
      .slice(beforeChecks)
      .filter(entry => entry.method === 'POST' && entry.path === '/api/internal/mcp/grants/check');
    assert.equal(checkAttempts.length, 2);
    assert.equal(checkAttempts[0].status, 401);
    assert.equal(checkAttempts[1].status, 200);
    assert.notEqual(checkAttempts[0].authorization, checkAttempts[1].authorization);

    const writesBefore = pathCount(cluster, 'POST', '/api/projects');
    cluster.controls.failNextWrite = true;
    const failedWrite = await rpc(mcpA, installA2.access_token, 'tools/call', {
      name: 'projects',
      arguments: {
        action: 'project_create',
        name: WRITE_CANARY_TITLE,
        key: 'OXCANARY',
        team_id: ids.teamA2,
      },
    });
    assert.equal(failedWrite.status, 503);
    assert.equal(failedWrite.payload?.error?.message?.code, 'MCP_AUTH_UNAVAILABLE');
    assert.equal(pathCount(cluster, 'POST', '/api/projects') - writesBefore, 1);
    const rows = await fixture.database.query('SELECT COUNT(*) AS count FROM projects WHERE name=$1', [WRITE_CANARY_TITLE]);
    assert.equal(Number(rows.rows[0].count), 0);
  });

  await t.test('revocation committed after activity check is caught by the downstream API', async () => {
    cluster.controls.afterNextCheck = () => fixture.grants.revoke(installA1.grantId, {
      userId: ids.user,
      correlationId: 'oauth-cross-repo-between-check-and-call',
      reason: 'user_request',
    });
    const response = await rpc(mcpA, installA1.access_token, 'tools/call', {
      name: 'projects',
      arguments: { action: 'project_list', team_id: ids.teamA1, limit: 1 },
    });
    assertRefused(response, 401, 'invalid_token', GRANT_REFUSED);
    await successfulRpc(mcpA, installA2.access_token, 'ping');
    await successfulRpc(mcpB, installB.access_token, 'ping');
    await successfulRpc(mcpA, otherClient.access_token, 'ping');
  });

  await t.test('an expired ledger grant rejects a still-signed JWT in another process', async () => {
    const expiring = await authorizeGrant(fixture, clientTwo.client_id, ids.tenantA, fixture.resource, identity);
    assert(jwtClaims(expiring.access_token).exp * 1000 > Date.now());
    await fixture.database.query(
      "UPDATE oauth_grants SET created_at=NOW()-INTERVAL '2 days',expires_at=NOW()-INTERVAL '1 day' WHERE id=$1",
      [expiring.grantId],
    );
    const response = await rpc(mcpA, expiring.access_token, 'ping');
    assertRefused(response, 401, 'invalid_token', GRANT_REFUSED);
  });

  await t.test('authorization dependency outage is HTTP 503 and never a tool result', async () => {
    await fixture.database.query('ALTER TABLE oauth_grants RENAME TO oauth_grants_cross_repo_blocked');
    try {
      const response = await rpc(mcpA, installA2.access_token, 'ping');
      assert.equal(response.status, 503);
      assert.equal(response.payload?.error?.message?.code, 'MCP_AUTH_UNAVAILABLE');
      assert.equal(response.payload?.result, undefined);
      assert.equal(response.headers.get('www-authenticate'), null);
    } finally {
      await fixture.database.query('ALTER TABLE oauth_grants_cross_repo_blocked RENAME TO oauth_grants');
    }
    await successfulRpc(mcpA, installA2.access_token, 'ping');
  });

  await t.test('legacy routes and non-OAuth HTTP credentials fail closed', async () => {
    const { PatService } = require('../../dist/access/pat/pat.service.js');
    const patService = cluster.replicas[0].app.get(PatService);
    await fixture.database.query("DELETE FROM auth_pats WHERE name='OAuth cross-repo STDIO fixture'");
    ({ token: stdioPat } = await patService.create(ids.user, ids.tenantA, {
      name: 'OAuth cross-repo STDIO fixture',
      scopes: ['read:projects'],
      source: 'oauth-cross-repo-test',
    }));
    for (const [url, method, expected] of [
      [`${mcpA.baseUrl}/jsonrpc`, 'POST', 404],
      [`${mcpA.baseUrl}/mcp/${ids.tenantA}`, 'POST', 404],
      [`${mcpA.baseUrl}/.well-known/oauth-protected-resource`, 'GET', 404],
      [`${mcpA.baseUrl}/mcp`, 'GET', 405],
      [`${cluster.baseUrl}/api/oauth/authorize/callback`, 'POST', 404],
    ]) {
      const response = await fetch(url, {
        method,
        headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(response.status, expected, `${method} ${new URL(url).pathname}`);
    }

    for (const bearer of [stdioPat, await webToken(fixture)]) {
      const response = await rpc(mcpA, bearer, 'ping');
      assertRefused(response, 401, 'invalid_token');
    }

    const privateBoundary = await fetch(`${cluster.baseUrl}/api/internal/mcp/grants/check`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${installA2.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_id: installA2.grantId, resource: fixture.resource }),
    });
    assert.equal(privateBoundary.status, 401);
  });

  await t.test('real PAT remains confined to an isolated STDIO process', async () => {
    assert.equal(typeof stdioPat, 'string');
    // With scopes enforced, the API refuses a scoped PAT the default team, which `initialize` reads: no session opens.
    // This step is about the token staying in its own process, so the API only logs scopes here.
    process.env.PAT_SCOPE_MODE = 'log';
    t.after(() => { delete process.env.PAT_SCOPE_MODE; });
    const stdio = await startStdioPatMcp(t, cluster.baseUrl, stdioPat);
    stdio.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'stdio-init', method: 'initialize', params: OPENING })}\n`);
    const response = await stdio.nextJson();
    assert.equal(response.id, 'stdio-init');
    assert.equal(response.error, undefined);
    assert.equal(response.result?.protocolVersion, PROTOCOL_VERSION);
    assert.match(response.result?.instructions || '', new RegExp(ids.user));
    await stdio.stop();
  });

  await t.test('provider, MCP and audit logs redact request canaries and credentials', async () => {
    const canary = 'oauth-cross-repo-secret-canary';
    const request = await rpc(mcpA, installA2.access_token, 'ping', undefined, {
      query: `code=${encodeURIComponent(canary)}&refresh_token=${encodeURIComponent(canary)}`,
      headers: { Cookie: `session=${canary}`, 'X-Correlation-Id': 'safe-cross-repo-correlation' },
    });
    assert.equal(request.status, 200);

    const invalidRefresh = await fetch(`${fixture.issuer}/token?token_hash=${encodeURIComponent(canary)}`, {
      method: 'POST',
      headers: { Cookie: `session=${canary}`, 'X-Correlation-Id': 'safe-cross-repo-provider-correlation' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientOne.client_id,
        refresh_token: canary,
      }),
    });
    assert.equal(invalidRefresh.status, 400);

    const childOutput = (PROCESS_REGISTRY.get(t) || []).map(processCapture => processCapture.rawOutput()).join('\n');
    const providerOutput = fixture.logs.join('\n');
    assert.equal(childOutput.includes(canary), false);
    assert.equal(providerOutput.includes(canary), false);
    const audit = await fixture.database.query("SELECT metadata::text AS metadata FROM audit_logs WHERE entity='oauth_grant'");
    const auditOutput = audit.rows.map(row => String(row.metadata)).join('\n');
    assert.equal(auditOutput.includes(canary), false);
    const jwtPattern = /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/;
    const patPattern = /\b(?:fnx|pat)_[A-Za-z0-9_.-]{16,}\b/;
    for (const output of [childOutput, providerOutput, auditOutput]) {
      assert.doesNotMatch(output, jwtPattern);
      assert.doesNotMatch(output, patPattern);
    }

    for (const secret of [
      installA1.access_token,
      installA1.refresh_token,
      stdioPat,
      installA2.access_token,
      installA2.refresh_token,
      installB.access_token,
      installB.refresh_token,
      otherClient.access_token,
      otherClient.refresh_token,
      otherPerson.access_token,
      otherPerson.refresh_token,
      fixture.replicas[0].keys.config.serviceClientSecret,
    ]) {
      assert.equal(childOutput.includes(secret), false);
      assert.equal(providerOutput.includes(secret), false);
      assert.equal(auditOutput.includes(secret), false);
    }
  });
});
