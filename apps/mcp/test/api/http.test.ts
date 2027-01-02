import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { send, type ApiRequest, type Caller } from '../../src/api/http.ts';
import { ServiceCredential } from '../../src/api/service-credential.ts';
import { configureLogging } from '../../src/logging.ts';
import { FakeApi } from '../support/fake-api.ts';

let api: FakeApi;
let log = '';
beforeAll(async () => {
  api = await FakeApi.start();
});
afterAll(() => api.stop());
beforeEach(() => {
  log = '';
  configureLogging({ level: 'DEBUG', json: true, write: (line) => (log += line) });
  api.use(({ path }) => ({ body: path === '/token' ? { access_token: 'service-canary', expires_in: 3600 } : {} }));
});

const grant: Caller = { kind: 'grant', grantId: 'grant-1', resource: 'https://mcp.example.test/mcp', userId: 'user-1' };
const request: ApiRequest = { method: 'GET', route: '/api/specs/:spec', target: '/api/specs/ALY-1?q=canary', signedIn: true, requestId: 'mcp-request-1' };
const connection = () => ({
  apiUrl: api.url,
  timeoutMs: 5000,
  credential: new ServiceCredential({ issuer: api.url, clientId: 'a', clientSecret: 'b', resource: 'https://api.example.test' }),
});
const lastHeaders = () => api.headers.at(-1) ?? {};

describe('a request to the API', () => {
  it('carries our own credential and the grant', async () => {
    await send(connection(), grant, { ...request, team: 'team-1' });
    expect(lastHeaders()).toMatchObject({
      authorization: 'Bearer service-canary',
      'x-allye-grant-id': 'grant-1',
      'x-allye-mcp-resource': 'https://mcp.example.test/mcp',
      'x-team-id': 'team-1',
      'x-allye-channel': 'mcp',
      'x-request-id': 'mcp-request-1',
      'x-correlation-id': expect.stringMatching(/^mcp-correlation-[0-9a-f-]{36}$/),
      'user-agent': expect.stringMatching(/^allye-mcp\/\d/),
      accept: 'application/json',
    });
    expect(lastHeaders()).not.toHaveProperty('x-user-id');
    expect(lastHeaders()).not.toHaveProperty('x-tenant-id');
  });

  it('carries the personal access token in the stdio mode, and no grant', async () => {
    await send(connection(), { kind: 'token', token: 'pat-canary' }, request);
    expect(lastHeaders().authorization).toBe('Bearer pat-canary');
    expect(lastHeaders()).not.toHaveProperty('x-allye-grant-id');
    expect(lastHeaders()).not.toHaveProperty('x-team-id');
  });

  it.each<[string, Caller]>([
    ['grant', grant],
    ['token', { kind: 'token', token: 'pat-canary' }],
  ])('carries nothing of a %s when it needs no sign-in', async (_name, caller) => {
    await send(connection(), caller, { ...request, signedIn: false });
    expect(api.calls.map(({ path }) => path)).toEqual(['/api/specs/ALY-1']);
    expect(lastHeaders()).not.toHaveProperty('authorization');
    expect(lastHeaders()).not.toHaveProperty('x-allye-grant-id');
  });

  it('is not sent without a service credential', async () => {
    const sending = send({ ...connection(), credential: undefined }, grant, request);
    await expect(sending).rejects.toMatchObject({ status: 503, code: 'MCP_AUTH_UNAVAILABLE', reachedApi: false });
    expect(api.calls).toEqual([]);
  });

  it('follows no redirect', async () => {
    api.use(({ path }) =>
      path === '/token' ? { body: { access_token: 'a', expires_in: 60 } } : { status: 302, headers: { Location: `${api.url}/elsewhere` } },
    );
    expect(await send(connection(), grant, request)).toMatchObject({ status: 302 });
    expect(api.calls.map(({ path }) => path)).not.toContain('/elsewhere');
  });

  it('logs the route and no address, credential or text', async () => {
    api.use(({ path }) => (path === '/token' ? { body: { access_token: 'service-canary', expires_in: 60 } } : { body: { data: 'canary' } }));
    await send(connection(), grant, { ...request, method: 'POST', body: { text: 'canary' } });
    expect(log).toContain('endpoint=/api/specs/:spec status=200');
    expect(log).not.toMatch(/canary|ALY-1|grant-1/);
  });
});
