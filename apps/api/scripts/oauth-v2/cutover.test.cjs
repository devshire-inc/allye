const { test } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { NestFactory } = require('@nestjs/core');
const { ValidationPipe } = require('@nestjs/common');
const { startProviderFixture } = require('./provider-fixture.cjs');

// An HS256 secret like the old shared Supabase secret: the API no longer accepts tokens signed with it (ALY-192 D-08).
const legacyWebSecret = 'oauth-test-web-jwt-secret-at-least-32-bytes';


async function startCompiledApi(t) {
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
  return `http://127.0.0.1:${address.port}`;
}


test('compiled OAuth cutover rejects legacy authorization endpoints and credentials', async t => {
  const provider = await startProviderFixture(t);

  await t.test('only normative OAuth v2 discovery remains mounted', async () => {
    const discovery = await fetch(`${provider.issuer}/.well-known/openid-configuration`);
    assert.equal(discovery.status, 200, await discovery.clone().text());
    const metadata = await discovery.json();
    assert.equal(metadata.issuer, provider.issuer);

    const legacyRequests = [
      ['GET', `${provider.issuer.replace('/oauth/v2', '')}/.well-known/oauth-authorization-server`],
      ['GET', `${provider.issuer.replace('/oauth/v2', '')}/oauth/authorize`],
      ['POST', `${provider.issuer.replace('/oauth/v2', '')}/oauth/token`],
      ['POST', `${provider.issuer.replace('/oauth/v2', '')}/oauth/register`],
      ['POST', `${provider.issuer.replace('/oauth/v2', '')}/oauth/revoke`],
      ['POST', `${provider.issuer.replace('/oauth/v2', '')}/oauth/authorize/callback`],
      ['POST', `${provider.issuer}/authorize/callback`],
      ['POST', `${provider.issuer.replace('/oauth/v2', '')}/oauth/refresh`],
      ['POST', `${provider.issuer.replace('/oauth/v2', '')}/oauth/logout`],
    ];
    for (const [method, url] of legacyRequests) {
      const response = await fetch(url, { method, redirect: 'manual' });
      assert([404, 405].includes(response.status), `${method} ${url} returned ${response.status}`);
      assert.equal(response.headers.get('location'), null, `${method} ${url} redirected`);
    }
  });

  const apiBaseUrl = await startCompiledApi(t);
  await t.test('compiled AppModule exposes no handcrafted OAuth controller routes', async () => {
    for (const path of [
      '/api/oauth/authorize',
      '/api/oauth/token',
      '/api/oauth/register',
      '/api/oauth/authorize/callback',
      '/api/oauth/jwks',
      '/api/oauth/refresh',
      '/api/oauth/logout',
    ]) {
      const response = await fetch(`${apiBaseUrl}${path}`, { method: 'POST', redirect: 'manual' });
      assert([404, 405].includes(response.status), `${path} returned ${response.status}`);
      assert.equal(response.headers.get('location'), null, `${path} redirected`);
    }
  });

  await t.test('compiled AppModule exposes no in-platform chat routes', async () => {
    for (const [method, path] of [
      ['POST', '/api/chat'],
      ['GET', '/api/conversations'],
    ]) {
      const response = await fetch(`${apiBaseUrl}${path}`, { method });
      assert([404, 405].includes(response.status), `${method} ${path} returned ${response.status}`);
    }
  });

  await t.test('web, legacy web, PAT and dynamic-client artifacts cannot enter the internal MCP boundary', async () => {
    // A current web access token (ES256, API key from the fixture) and a pre-ALY-192 HS256 one.
    const webBearer = await provider.webTokens.access('legacy-web-user', { email: 'legacy@example.invalid', name: 'Legacy user' });
    const legacyWebBearer = jwt.sign(
      { sub: 'legacy-web-user', email: 'legacy@example.invalid', name: 'Legacy user' },
      legacyWebSecret,
      { algorithm: 'HS256', expiresIn: '5m' },
    );
    for (const credential of [webBearer, legacyWebBearer, 'pat_legacy-cutover-canary', 'dyn_legacy-client-code']) {
      const response = await fetch(`${apiBaseUrl}/api/internal/mcp/grants/check`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ grant_id: 'legacy-grant', resource: provider.resource }),
      });
      assert.equal(response.status, 401, `${credential.slice(0, 8)} unexpectedly entered internal MCP`);
    }
  });

});
