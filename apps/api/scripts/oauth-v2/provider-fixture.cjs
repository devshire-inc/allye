const assert = require('node:assert/strict');
const { createServer, request: proxyRequest } = require('node:http');
const { generateKeyPairSync, randomBytes, createHash } = require('node:crypto');
const { once } = require('node:events');
const { ConfigService } = require('@nestjs/config');
const express = require('express');
const { pool, seed, ids, testDatabaseUrl } = require('./fixtures.cjs');

async function startProviderFixture(t, options = {}) {
  const { OAuthProviderService } = require('../../dist/modules/oauth/oauth-provider.service.js');
  const { OAuthSigningKeysService } = require('../../dist/modules/oauth/oauth-signing-keys.service.js');
  const { OAuthTransactionService } = require('../../dist/modules/oauth/infrastructure/oauth-transaction.service.js');
  const { OAuthGrantRepository } = require('../../dist/modules/oauth/infrastructure/oauth-grant.repository.js');
  const { mountDcrLimits, parseDcrLimits } = require('../../dist/modules/oauth/oauth-dcr-limits.middleware.js');
  const { EncryptionService } = require('../../dist/common/security/encryption.service.js');
  const { CorrelationMiddleware } = require('../../dist/common/logging/correlation.middleware.js');
  const logs = [];
  t.mock.method(console, 'log', (...args) => { logs.push(JSON.stringify(args)); });
  const database = pool();
  let readFactors = async () => ({ factors: [] });
  const originalEnv = { ...process.env };
  const replicas = [];
  const dcrLimiters = [];
  let router;
  let dropNextTokenResponse = false;
  t.after(async () => {
    if (router) { router.closeAllConnections(); router.close(); await once(router, 'close'); }
    for (const replica of replicas) await replica.close();
    try {
      await database.query('DELETE FROM oauth_provider_artifacts');
      await database.query('DELETE FROM oauth_grants');
      await database.query(`DELETE FROM audit_logs WHERE entity='oauth_grant'`);
    } finally {
      await database.end();
      for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
      Object.assign(process.env, originalEnv);
    }
  });
  await database.query('DELETE FROM oauth_provider_artifacts');
  await database.query('DELETE FROM oauth_grants');
  await database.query(`DELETE FROM audit_logs WHERE entity='oauth_grant'`);
  await seed(database);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...privateKey.export({ format: 'jwk' }), kid: 'oauth-test-key', use: 'sig', alg: 'RS256' };
  const issuer = 'http://127.0.0.1:3001/oauth/v2';
  const resource = 'http://127.0.0.1:35891/mcp';
  const otherResource = 'http://127.0.0.1:35892/mcp';
  // Throwaway ES256 API token key and kid (ALY-192 D-08), generated per fixture and never a real key:
  // the compiled API started by these tests reads them from process.env, restored in t.after.
  // JwtService.onModuleInit also requires an execution issuer, so the fixture sets a throwaway one.
  const apiJwt = {
    API_JWT_PRIVATE_KEY: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    API_JWT_KID: 'oauth-test-api-jwt-kid',
  };
  Object.assign(process.env, apiJwt, { NODE_ENV: 'test', SKILL_DISTRIBUTION_EXECUTION_ISSUER: 'oauth-test-execution-issuer', OAUTH_ISSUER_URL: issuer, OAUTH_MCP_RESOURCES: JSON.stringify([resource, otherResource]), OAUTH_INTERNAL_RESOURCE: 'http://127.0.0.1:3001/internal/mcp', OAUTH_MCP_CLIENT_ID: 'allye-mcp-internal', OAUTH_MCP_CLIENT_SECRET: randomBytes(32).toString('hex'), OAUTH_JWKS: JSON.stringify({ keys: [jwk] }), OAUTH_COOKIE_KEYS: JSON.stringify([randomBytes(32).toString('hex')]), ENCRYPTION_KEY: randomBytes(32).toString('hex'), FRONTEND_URL: 'http://127.0.0.1:3000' });
  if (options.frontendOrigin) process.env.FRONTEND_URL = options.frontendOrigin;
  // One compiled JwtService mints the test web tokens and verifies them in every consent replica, so
  // the tests carry the real API token claims and key (ALY-192 D-07, D-08). It reads the key lazily
  // (no onModuleInit here). options.webSecret, still passed by some callers, is no longer used.
  const { JwtService } = require('../../dist/access/jwt/jwt.service.js');
  const webJwt = new JwtService(new ConfigService(apiJwt));
  const webTokens = {
    access: (userId, { mfaVerifiedAt, email = `${userId}@example.invalid`, name = `OAuth owner ${userId}` } = {}) =>
      webJwt.sign({ sub: userId, email, name, ...(mfaVerifiedAt ? { mfaVerifiedAt } : {}) }),
    refresh: (userId, tenantId) => webJwt.signRefreshToken({ userId, tenantId }),
  };

  async function createReplica(port) {
    const tx = new OAuthTransactionService(new ConfigService({ OAUTH_DATABASE_URL: testDatabaseUrl() }));
    const grants = new OAuthGrantRepository(tx);
    const encryption = new EncryptionService(new ConfigService({ ENCRYPTION_KEY: process.env.ENCRYPTION_KEY }));
    encryption.onModuleInit();
    const keys = new OAuthSigningKeysService();
    const service = new OAuthProviderService(tx, grants, encryption, keys);
    const provider = await service.getProvider();
    const app = express();
    app.use(new CorrelationMiddleware().use);
    if (options.interactions) {
      const { IdentityForConsentService } = require('../../dist/modules/oauth/identity-for-consent.service.js');
      const { OAuthInteractionsService } = require('../../dist/modules/oauth/oauth-interactions.service.js');
      const identity = new IdentityForConsentService(webJwt, tx);
      new OAuthInteractionsService(service, identity, grants, tx, keys, { listMfaFactors: userId => readFactors(userId) }).mount(app);
    } else {
    // Fixture identity is confined to this test composition root, never production.
    app.get('/oauth/v2/interactions/:uid', async (req, res) => {
      try {
        const redirect = await tx.run(async () => {
          const details = await provider.interactionDetails(req, res);
          const clientId = details.params.client_id;
          const target = details.params.resource;
          const grant = new provider.Grant({ accountId: ids.user, clientId });
          grant.addResourceScope(target, 'mcp:tools');
          const scopes = String(details.params.scope || '').split(' ').filter(scope => ['openid', 'offline_access'].includes(scope)).join(' ');
          if (scopes) grant.addOIDCScope(scopes);
          const grantId = await grant.save(7776000);
          const stored = await provider.Grant.find(grantId);
          assert(stored);
          await grants.create({ id: grantId, userId: ids.user, tenantId: ids.tenantA, clientId, resource: target, scopes: ['mcp:tools'], createdAt: new Date(stored.iat * 1000), expiresAt: new Date(stored.exp * 1000), revokedAt: null, revokedBy: null, revokeReason: null });
          return provider.interactionResult(req, res, { login: { accountId: ids.user, ts: Math.floor(Date.now() / 1000), remember: false }, consent: { grantId } }, { mergeWithLastSubmission: false });
        });
        res.redirect(303, redirect);
      } catch { res.status(503).json({ error: 'fixture_interaction_failure' }); }
    });
    }
    // The real wiring (ALY-98 D-04): the same factory main.ts uses, mounted ahead of the provider.
    dcrLimiters.push(mountDcrLimits(app, { limits: options.dcrLimits ?? parseDcrLimits(process.env), isProduction: false, trustProxyHops: 0 }));
    await service.mount(app);
    const server = app.listen(port, '127.0.0.1');
    await once(server, 'listening');
    return { port: server.address().port, provider, service, keys, grants, tx, close: async () => { server.closeAllConnections(); server.close(); await once(server, 'close'); await tx.onModuleDestroy(); } };
  }
  for (let i = 0; i < 2; i++) replicas.push(await createReplica(0));
  let nextReplica = 0;
  router = createServer((req, res) => {
    const upstream = proxyRequest({ hostname: '127.0.0.1', port: replicas[nextReplica++ % 2].port, path: req.url, method: req.method, headers: req.headers }, response => {
      if (dropNextTokenResponse && req.url === '/oauth/v2/token' && response.statusCode === 200) {
        dropNextTokenResponse = false;
        response.resume();
        response.on('end', () => res.destroy());
        return;
      }
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(503); res.end(); });
    req.pipe(upstream);
  });
  router.listen(3001, '127.0.0.1');
  await once(router, 'listening');

  async function authorize(clientId, target = resource, scope = 'mcp:tools') {
    const cookies = new Map();
    const verifier = randomBytes(32).toString('base64url');
    const parameters = new URLSearchParams({ client_id: clientId, redirect_uri: 'http://127.0.0.1:39991/callback', response_type: 'code', scope, resource: target, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', prompt: 'consent', state: randomBytes(16).toString('hex') });
    let url = `${issuer}/authorize?${parameters}`;
    for (let redirects = 0; redirects < 8; redirects++) {
      const response = await fetch(url, { redirect: 'manual', headers: { Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join('; ') } });
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(';', 1)[0];
        const index = pair.indexOf('=');
        cookies.set(pair.slice(0, index), pair.slice(index + 1));
      }
      assert([302, 303].includes(response.status), `authorization HTTP ${response.status}`);
      url = new URL(response.headers.get('location'), issuer).href;
      if (url.startsWith('http://127.0.0.1:39991/callback')) {
        const callback = new URL(url);
        assert.equal(callback.searchParams.get('error'), null);
        assert.equal(callback.searchParams.get('state'), parameters.get('state'));
        return { code: callback.searchParams.get('code'), verifier };
      }
    }
    throw new Error('Authorization redirect loop');
  }
  async function register(metadata = {}) {
    return fetch(`${issuer}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:39991/callback'], client_name: 'OAuth test harness', ...metadata }) });
  }
  async function token(parameters, headers) { return fetch(`${issuer}/token`, { method: 'POST', body: new URLSearchParams(parameters), headers }); }
  async function connect(clientId, target = resource, scope = 'mcp:tools') {
    const code = await authorize(clientId, target, scope);
    const response = await token({ grant_type: 'authorization_code', client_id: clientId, redirect_uri: 'http://127.0.0.1:39991/callback', code: code.code, code_verifier: code.verifier, resource: target });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  return { issuer, resource, otherResource, database, replicas,
    // Forget every registration counter on every replica (call between cases that depend on the limit).
    resetDcrLimits() { for (const limiter of dcrLimiters) limiter.reset(); }, authorize, register, token, connect, logs, webTokens,
    // The person's second factors as the sign-in provider answers them; nobody has one by default.
    readFactorsWith(read) { readFactors = read; },
    loseNextTokenResponse() { dropNextTokenResponse = true; },
    get grants() { return replicas[0].grants; },
    async restart() { for (let i = 0; i < replicas.length; i++) { const port = replicas[i].port; await replicas[i].close(); replicas[i] = await createReplica(port); } },
  };
}
module.exports = { startProviderFixture };
