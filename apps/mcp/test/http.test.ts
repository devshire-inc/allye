import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { request as httpRequest, type Server } from 'node:http';
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY, Server as McpServer } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHttpMode } from '../src/http.ts';
import { configureLogging } from '../src/logging.ts';
import type { Features } from '../src/server.ts';
import { FakeApi, type Responder } from './support/fake-api.ts';
import { httpSettings, RESOURCE } from './support/settings.ts';
import { KEY_SET, makeToken } from './support/sign-in.ts';

/** One tool that reads and one that writes, in place of the real ones. */
const features: Features = {
  tools: [
    {
      name: 'project',
      description: 'Reads a project.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      run: async ({ id }, { api }) => ({ text: JSON.stringify(await api.call('GET /api/projects/:project', { path: { project: String(id) } })) }),
    },
    {
      name: 'save',
      description: 'Saves a memory.',
      inputSchema: { type: 'object' },
      run: async (body, { api }) => ({ text: JSON.stringify(await api.call('POST /api/memories/save', { body })) }),
    },
  ],
  prompts: [],
  resources: [
    {
      uri: 'allye://my-teams',
      name: 'My Teams',
      mimeType: 'application/json',
      read: async ({ api }) => JSON.stringify(await api.call('GET /api/auth/profile')),
    },
  ],
};

interface Person {
  user: string;
  tenant: string;
  grant: string;
}
const ana: Person = { user: 'user-ana', tenant: 'tenant-one', grant: 'grant-ana' };
const rui: Person = { user: 'user-rui', tenant: 'tenant-two', grant: 'grant-rui' };
const people = [ana, rui];

/** The API knows a person only by the grant in the header, as the real one. */
const respond: Responder = ({ path, body }, { headers }) => {
  if (path === '/oauth/v2/jwks') return { body: KEY_SET };
  if (path === '/oauth/v2/token') return { body: { access_token: 'service-canary', expires_in: 3600 } };
  const person = people.find(({ grant }) => grant === headers['x-allye-grant-id']);
  if (!person || headers.authorization !== 'Bearer service-canary') return { status: 401, body: {} };
  if (path === '/api/internal/mcp/grants/check') {
    const { grant_id, resource } = body as { grant_id: string; resource: string };
    return {
      body: {
        data: { grant_id, resource, user_id: person.user, tenant_id: person.tenant, client_id: 'client-1', scopes: ['mcp:tools'], expires_at: '2099-01-01T00:00:00Z' },
      },
    };
  }
  if (path === '/api/auth/profile') {
    const team = { id: `team-of-${person.user}`, name: person.user };
    return { body: { data: { user: { id: person.user, name: person.user }, tenant: { id: person.tenant }, teams: [team] } } };
  }
  return { body: { data: { owner: person.user } } };
};

let api: FakeApi;
let server: Server;
let log = '';
beforeAll(async () => {
  api = await FakeApi.start();
  server = createHttpMode(httpSettings(api.url), features).listen(0, '127.0.0.1');
  await once(server, 'listening');
});
afterAll(async () => {
  server.close();
  await api.stop();
});
beforeEach(() => {
  api.use(respond);
  log = '';
  configureLogging({ level: 'DEBUG', json: true, write: (line) => (log += line) });
});

const address = (of: Server = server): string => `http://127.0.0.1:${(of.address() as AddressInfo).port}/mcp`;
const tokenOf = ({ user, tenant, grant }: Person): string =>
  makeToken({
    iss: `${api.url}/oauth/v2`, sub: user, aud: RESOURCE, client_id: 'client-1', tenant_id: tenant, grant_id: grant, scope: 'mcp:tools', jti: 'j', iat: -10, exp: 600,
  });

type Body = { result?: Record<string, unknown>; error?: { code?: number; message?: { code?: string; message?: string; retryable?: boolean } } };
async function post(person: Person, message: object, headers: Record<string, string> = {}, to = address()) {
  const response = await fetch(to, {
    method: 'POST',
    headers: { Authorization: `Bearer ${tokenOf(person)}`, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(message),
  });
  const text = await response.text();
  return { status: response.status, type: response.headers.get('content-type'), body: (text ? JSON.parse(text) : undefined) as Body };
}

/** One message as a client of `revision` sends it. */
function inRevision(revision: string, method: string, params: Record<string, unknown> = {}): [object, Record<string, string>] {
  const message = { jsonrpc: '2.0', id: 1, method };
  if (revision !== '2026-07-28') return [{ ...message, params }, method === 'initialize' ? {} : { 'MCP-Protocol-Version': revision }];
  const _meta = {
    [PROTOCOL_VERSION_META_KEY]: revision,
    [CLIENT_INFO_META_KEY]: { name: 'test', version: '1' },
    [CLIENT_CAPABILITIES_META_KEY]: {},
  };
  const name: Record<string, string> = typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {};
  return [{ ...message, params: { ...params, _meta } }, { 'MCP-Protocol-Version': revision, 'Mcp-Method': method, ...name }];
}
const openSession = (revision: string) =>
  revision === '2026-07-28'
    ? inRevision(revision, 'server/discover')
    : inRevision(revision, 'initialize', { protocolVersion: revision, capabilities: {}, clientInfo: { name: 'test', version: '1' } });

describe.each(['2025-06-18', '2025-11-25', '2026-07-28'])('a client of revision %s', (revision) => {
  it('gets the session instructions, lists the tools and calls one', async () => {
    const opened = await post(ana, ...openSession(revision));
    expect(opened).toMatchObject({ status: 200, type: 'application/json; charset=utf-8' });
    expect(opened.body.result?.instructions).toContain('- **User**: user-ana (`user-ana`)');
    if (revision !== '2026-07-28') expect(opened.body.result?.protocolVersion).toBe(revision);

    api.use(respond);
    const listed = await post(ana, ...inRevision(revision, 'tools/list'));
    expect((listed.body.result?.tools as { name: string }[]).map(({ name }) => name)).toEqual(['project', 'save']);
    const called = await post(ana, ...inRevision(revision, 'tools/call', { name: 'project', arguments: { id: 'ALY' } }));
    expect(called).toMatchObject({ status: 200, body: { result: { content: [{ type: 'text', text: '{"owner":"user-ana"}' }] } } });
    // Only the opening message reads the profile.
    expect(api.calls.map(({ path }) => path)).not.toContain('/api/auth/profile');
  });

  it('gets the HTTP status of a failure during a tool call, not a result', async () => {
    api.use((call, request) => (call.path === '/api/memories/save' ? { fault: 'drop' } : respond(call, request)));
    const { status, body } = await post(ana, ...inRevision(revision, 'tools/call', { name: 'save', arguments: {} }));
    expect(status).toBe(503);
    expect(body.error?.message).toMatchObject({ code: 'ALLYE_API_UNAVAILABLE', retryable: true });
    expect(body.error?.message?.message).not.toContain('saved');

    api.use((call, request) => (call.path.startsWith('/api/projects') ? { status: 401, body: { code: 'MCP_GRANT_INVALID' } } : respond(call, request)));
    expect(await post(ana, ...inRevision(revision, 'tools/call', { name: 'project', arguments: { id: 'ALY' } }))).toMatchObject({
      status: 401,
      body: { error: 'invalid_token' },
    });
  });

  it('has a token that no handler can read', async () => {
    const seen: Headers[] = [];
    const connect = McpServer.prototype.connect;
    const spy = vi.spyOn(McpServer.prototype, 'connect').mockImplementation(function (this: McpServer, transport) {
      this.use('tools/list', (request, ctx, next) => {
        if (ctx.http?.req) seen.push(ctx.http.req.headers);
        return next(request, ctx);
      });
      return connect.call(this, transport);
    });
    expect((await post(ana, ...inRevision(revision, 'tools/list'), address())).status).toBe(200);
    spy.mockRestore();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.get('content-type')).toBe('application/json');
    expect(seen[0]?.has('authorization')).toBe(false);
    expect(JSON.stringify([...(seen[0] ?? [])])).not.toContain('eyJ');
  });

  it('gets no subscription and no event stream', async () => {
    const { type, body } = await post(ana, ...inRevision(revision, 'subscriptions/listen', { notifications: { toolsListChanged: true } }));
    expect(type).toBe('application/json; charset=utf-8');
    expect(body.error?.code).toBe(-32_601);
  });
});

it('50 requests of two people at the same time never mix', async () => {
  const messages = [
    openSession('2025-06-18'),
    inRevision('2026-07-28', 'tools/call', { name: 'project', arguments: { id: 'ALY' } }),
    inRevision('2025-11-25', 'resources/read', { uri: 'allye://my-teams' }),
    openSession('2026-07-28'),
    inRevision('2025-06-18', 'tools/call', { name: 'save', arguments: {} }),
  ];
  const requests = Array.from({ length: 50 }, (_, index) => ({ person: people[index % 2]!, message: messages[index % messages.length]! }));
  const answers = await Promise.all(requests.map(({ person, message }) => post(person, ...message)));
  for (const [index, { status, body }] of answers.entries()) {
    const { person } = requests[index]!;
    const other = person === ana ? rui : ana;
    const text = JSON.stringify(body);
    expect(status).toBe(200);
    expect(text).toContain(person.user);
    for (const mark of [other.user, other.tenant, other.grant]) expect(text).not.toContain(mark);
  }
  // One grant check for each request, and one read of what the requests may share.
  const count = (path: string): number => api.calls.filter((call) => call.path === path).length;
  expect(count('/api/internal/mcp/grants/check')).toBe(50);
  expect(count('/oauth/v2/jwks') + count('/oauth/v2/token')).toBeLessThanOrEqual(2);
});

// The server reads nothing of these params and opens the session.
it.each<[string, object | null | undefined, string]>([
  ['no params', undefined, '2025-06-18'],
  ['null params', null, '2025-06-18'],
  ['empty params', {}, '2025-06-18'],
  ['only a revision', { protocolVersion: '2025-11-25' }, '2025-11-25'],
  ['no revision', { capabilities: {}, clientInfo: { name: 'test', version: '1' } }, '2025-06-18'],
  ['a client without a version', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test' } }, '2025-11-25'],
])('opens a session for an initialize with %s', async (_name, params, revision) => {
  const { status, body } = await post(ana, { jsonrpc: '2.0', id: 1, method: 'initialize', params });
  expect(status).toBe(200);
  expect(body.result).toMatchObject({ protocolVersion: revision, serverInfo: { name: 'allye' } });
  expect(body.result?.instructions).toContain(ana.user);
});

it('works again without a restart after the sign-in service failed', async () => {
  const fresh = createHttpMode(httpSettings(api.url), features).listen(0, '127.0.0.1');
  await once(fresh, 'listening');
  const ping = () => post(ana, ...inRevision('2025-06-18', 'ping'), address(fresh));
  for (const broken of ['/oauth/v2/jwks', '/oauth/v2/token', '/api/internal/mcp/grants/check']) {
    api.use((call, request) => (call.path === broken ? { status: 500, body: {} } : respond(call, request)));
    const { status, body } = await ping();
    expect(status, broken).toBe(503);
    expect(body.error?.message).toMatchObject({ code: 'MCP_AUTH_UNAVAILABLE', retryable: true });
    expect(body.error?.message?.message).toContain('nothing was saved');
  }
  // Each failure is recorded with the place and the reason.
  for (const record of ['site=transport_auth cause=jwks_unavailable', 'site=token_endpoint cause=token_endpoint_refused', 'site=api_client cause=api_5xx']) {
    expect(log).toContain(record);
  }
  api.use(respond);
  expect((await ping()).status).toBe(200);
  fresh.close();
});

it('never uses a personal access token or the token of the client for the API', async () => {
  const both = createHttpMode(httpSettings(api.url, { stdio: { token: 'pat-canary' } }), features).listen(0, '127.0.0.1');
  await once(both, 'listening');
  const message = inRevision('2025-06-18', 'tools/call', { name: 'project', arguments: { id: 'ALY' } });
  expect((await post(ana, ...message, address(both))).status).toBe(200);
  both.close();
  const sent = JSON.stringify(api.headers);
  expect(sent).toContain('Bearer service-canary');
  expect(sent).not.toMatch(/pat-canary|eyJ/);
});

it('explains a plan limit as a tool error, and the session goes on', async () => {
  const full = { status: 403, body: { error: { message: { code: 'PLAN_LIMIT_REACHED', message: 'Ten projects at most.' } } } };
  api.use((call, request) => (call.path === '/api/memories/save' ? full : respond(call, request)));
  const { status, body } = await post(ana, ...inRevision('2025-06-18', 'tools/call', { name: 'save', arguments: {} }));
  expect(status).toBe(200);
  expect(body.result?.isError).toBe(true);
  expect(JSON.stringify(body.result)).toContain('Error (PLAN_LIMIT_REACHED): Ten projects at most. Nothing was saved.');
});

/** Sends the headers and a part of the body only. */
async function startBody(headers: Record<string, string>, part: string) {
  const request = httpRequest(address(), { method: 'POST', headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked', ...headers } });
  request.on('error', () => undefined);
  request.write(part);
  const [response] = await once(request, 'response');
  request.destroy();
  return response.statusCode as number;
}

it('answers before the body is there when the token is bad, and stops at 1 MiB', async () => {
  expect(await startBody({ Authorization: 'Bearer bad' }, '{"json')).toBe(401);
  expect(await startBody({ Authorization: `Bearer ${tokenOf(ana)}` }, 'x'.repeat(1024 * 1024 + 1))).toBe(413);
});

it('logs each request at DEBUG without a token, an address, an argument or a text', async () => {
  const canary = { title: 'argument-canary', text: 'text-canary' };
  api.use((call, request) => (call.path === '/api/memories/save' ? { body: { data: 'answer-canary' } } : respond(call, request)));
  await post(ana, ...inRevision('2025-06-18', 'tools/call', { name: 'save', arguments: canary }));
  await post(ana, ...inRevision('2026-07-28', 'tools/call', { name: 'name-canary', arguments: canary }));
  await post(ana, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 7, text: 'text-canary' } });
  api.use((call, request) => (call.path === '/api/memories/save' ? { status: 422, body: { message: 'answer-canary' } } : respond(call, request)));
  await post(ana, ...inRevision('2025-06-18', 'tools/call', { name: 'save', arguments: canary }));
  await fetch(`${address()}?token=address-canary`, { headers: { 'X-Correlation-Id': 'id canary' } });
  await fetch(address().replace('/mcp', '/path-canary'), { headers: { 'X-Correlation-Id': 'good-id' } });

  expect(log).toContain('"correlation_id":"good-id"');
  expect(log).toContain('"route":"/mcp"');
  expect(log).not.toMatch(/canary|eyJ|grant-ana|user-ana/);
});
