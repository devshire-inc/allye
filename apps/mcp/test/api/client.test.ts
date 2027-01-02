import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AllyeApi, ROUTES } from '../../src/api/client.ts';
import { AllyeApiError, explainPlanLimit, McpHttpError } from '../../src/api/errors.ts';
import { ServiceCredential } from '../../src/api/service-credential.ts';
import { configureLogging } from '../../src/logging.ts';
import { unavailableCounts } from '../../src/observability.ts';
import { closedAddress, FakeApi, type Reply } from '../support/fake-api.ts';

let api: FakeApi;
let log = '';
beforeAll(async () => {
  api = await FakeApi.start();
});
afterAll(() => api.stop());
beforeEach(() => {
  log = '';
  configureLogging({ level: 'DEBUG', json: true, write: (line) => (log += line) });
});

/** The API answers with `replies`, one after the other. Each service credential is a new one. */
function client(replies: Reply[], options: { url?: string; timeoutMs?: number; grantId?: string } = {}): AllyeApi {
  let tokens = 0;
  api.use(({ path }) =>
    path === '/token' ? { body: { access_token: `service-${(tokens += 1)}`, expires_in: 3600 } } : (replies.shift() ?? { body: { data: {} } }),
  );
  const credential = new ServiceCredential({ issuer: api.url, clientId: 'a', clientSecret: 'b', resource: 'https://api.example.test' });
  const connection = { apiUrl: options.url ?? api.url, timeoutMs: options.timeoutMs ?? 5000, credential };
  return new AllyeApi(connection, { kind: 'grant', grantId: options.grantId ?? 'grant-1', resource: 'https://mcp.example.test/mcp', userId: 'user-1' });
}
const apiCalls = () => api.calls.filter(({ path }) => path !== '/token');
const refusal = (status: number, code: string, more: object = {}): Reply => ({
  status,
  body: { error: { statusCode: status, message: { code, message: 'Said by the API.', ...more } } },
});
const failureOf = (work: Promise<unknown>) => work.then(() => undefined, (error: unknown) => error);

describe('the routes', () => {
  it('are all open to MCP, apart from the health and the grant check', () => {
    const list = JSON.parse(
      readFileSync(new URL('../fixtures/mcp-delegation-routes.json', import.meta.url), 'utf8'),
    ) as { routes: string[] };
    const withoutNames = (route: string): string => route.replace(/:\w+/g, ':');
    const open = new Set(list.routes.map(withoutNames));
    expect(ROUTES.filter((route) => !open.has(withoutNames(route)))).toEqual(['GET /health', 'POST /api/internal/mcp/grants/check']);
  });

  it('escape each reference, so that it stays one part of the path', async () => {
    await client([]).call('PATCH /api/projects/:project/apps/:app', { path: { project: "A'(!)*", app: 'a b/../c?d#e' }, body: {} });
    expect(apiCalls()[0]?.path).toBe('/api/projects/A%27%28%21%29%2A/apps/a%20b%2F..%2Fc%3Fd%23e');
  });

  it.each(['..', '.', ''])('refuse the reference "%s", which would change the route', async (checklistItem) => {
    const call = client([]).call('DELETE /api/todo-items/:item/checklist/:checklistItem', { path: { item: 'a', checklistItem } });
    await expect(call).rejects.toThrow('not a valid reference');
    expect(api.calls).toEqual([]);
  });

  it('send the query, the body and the team', async () => {
    const query = { q: 'a b&c', deep: false, limit: 0, path: ['One', 'Two'], none: undefined, empty: null };
    const allye = client([]);
    await allye.call('GET /api/memories', { query, team: 'team-1' });
    await allye.call('POST /api/memories/save', { body: { title: null } });
    const sent = [['q', 'a b&c'], ['deep', 'false'], ['limit', '0'], ['path', 'One'], ['path', 'Two']];
    expect(apiCalls()).toEqual([
      { method: 'GET', path: '/api/memories', query: sent, body: null, team: 'team-1' },
      { method: 'POST', path: '/api/memories/save', query: [], body: { title: null }, team: null },
    ]);
  });
});

describe('an answer', () => {
  it.each<[string, Reply, unknown]>([
    ['its data', { body: { data: [1] } }, [1]],
    ['data that is null', { body: { data: null } }, null],
    ['the body without data', { body: { status: 'ok' } }, { status: 'ok' }],
    ['nothing after a 204', { status: 204 }, null],
  ])('gives %s', async (_name, reply, expected) => {
    expect(await client([reply]).call('GET /api/projects')).toEqual(expected);
  });

  it('that explains an error becomes an error for the tool', async () => {
    const reply = refusal(422, 'TEAM_REQUIRED', { details: { field: 'team' }, teams: [{ id: 'team-1' }] });
    const error = await failureOf(client([reply]).call('GET /api/specs/:spec', { path: { spec: 'ALY-1' }, query: { q: 'x' } }));
    expect(error).toBeInstanceOf(AllyeApiError);
    expect(error).toMatchObject({
      message: 'HTTP 422 calling /api/specs/ALY-1: Said by the API.',
      status: 422,
      code: 'TEAM_REQUIRED',
      apiMessage: 'Said by the API.',
      details: { field: 'team', teams: [{ id: 'team-1' }] },
    });
  });

  it.each(['MISSING_PERMISSION', 'FORBIDDEN_TEAM', 'COMMENT_NOT_AUTHOR', 'TEAM_NOT_MEMBER', 'KB_FORBIDDEN', 'HOOK_PAIRING_MCP_ONLY', 'PLAN_LIMIT_REACHED', 'ORGANIZATION_READ_ONLY'])(
    'with the 403 %s is an error for the tool',
    async (code) => {
      expect(await failureOf(client([refusal(403, code)]).call('GET /api/projects'))).toMatchObject({ name: 'AllyeApiError', code });
    },
  );

  it.each<[string, Reply, object]>([
    ['an unknown 403', refusal(403, 'OTHER'), { status: 403, code: 'MCP_FORBIDDEN', apiCode: 'OTHER' }],
    ['a 403 without JSON', { status: 403, raw: 'canary' }, { status: 403, code: 'MCP_FORBIDDEN' }],
    ['an inactive grant', refusal(401, 'MCP_GRANT_INVALID'), { status: 401, code: 'MCP_GRANT_INVALID' }],
    ['a missing scope', refusal(403, 'MCP_INSUFFICIENT_SCOPE'), { status: 403, requiredScope: 'mcp:tools' }],
    ['a grant code with another status', refusal(500, 'MCP_GRANT_INVALID'), { status: 503, code: 'MCP_AUTH_UNAVAILABLE' }],
    ['an unavailable sign-in', refusal(503, 'MCP_AUTH_UNAVAILABLE'), { status: 503, code: 'MCP_AUTH_UNAVAILABLE' }],
    ['a 401 without a code', { status: 401, body: {} }, { status: 503, code: 'MCP_AUTH_UNAVAILABLE' }],
    ['a 500', { status: 500, body: { message: 'canary' } }, { status: 503, code: 'ALLYE_API_UNAVAILABLE' }],
    ['a redirect', { status: 302, headers: { Location: '/canary' } }, { status: 503, code: 'ALLYE_API_UNAVAILABLE' }],
    ['a page in place of JSON', { raw: '<html>canary' }, { status: 503, code: 'ALLYE_API_UNAVAILABLE' }],
    ['a list', { body: ['canary'] }, { status: 503, code: 'ALLYE_API_UNAVAILABLE' }],
    ['a broken connection', { fault: 'drop' }, { status: 503, code: 'ALLYE_API_UNAVAILABLE' }],
  ])('that is %s leaves the tool as an HTTP error, and the outcome stays unknown', async (_name, reply, expected) => {
    const error = await failureOf(client([reply]).call('PATCH /api/specs/:spec', { path: { spec: 'canary' }, body: { title: 'canary' } }));
    expect(error).toBeInstanceOf(McpHttpError);
    expect(error).toMatchObject({ ...expected, reachedApi: undefined, requestId: expect.stringMatching(/^mcp-request-/) });
    // A write is not repeated.
    expect(apiCalls()).toHaveLength(1);
    expect(log).not.toContain('canary');
  });

  it('that does not come in time has an unknown outcome', async () => {
    const error = await failureOf(client([{ fault: 'timeout' }], { timeoutMs: 50 }).call('POST /api/specs', { body: {} }));
    expect(error).toMatchObject({ status: 503, code: 'ALLYE_API_TIMEOUT', reachedApi: undefined });
    expect(apiCalls()).toHaveLength(1);
  });

  it('cannot exist when nothing listens: nothing was saved', async () => {
    const error = await failureOf(client([], { url: await closedAddress() }).call('POST /api/specs', { body: {} }));
    expect(error).toMatchObject({ status: 503, code: 'ALLYE_API_UNAVAILABLE', reachedApi: false });
  });
});

describe('the record of a failed call', () => {
  const recorded = (): object[] =>
    log.split('\n').filter((line) => line.includes('"MCP 503 ')).map((line) => JSON.parse(line) as object);
  const total = (): number => [...unavailableCounts().values()].reduce((sum, count) => sum + count, 0);

  it.each<[string, Reply, object]>([
    ['a 503 of the API', refusal(503, 'SOMETHING'), { cause: 'api_5xx', status: 503, api_code: 'SOMETHING' }],
    ['a refused service credential', refusal(403, 'MCP_SERVICE_UNAUTHORIZED'), { cause: 'service_credential_refused', status: 403 }],
    ['a page in place of JSON', { raw: '<html>' }, { cause: 'invalid_body', status: 200 }],
    ['a broken connection', { fault: 'drop' }, { cause: 'connection_dropped' }],
  ])('is one line and one count for %s', async (_name, reply, expected) => {
    const before = total();
    const error = (await failureOf(client([reply]).call('GET /api/projects'))) as McpHttpError;
    expect(total()).toBe(before + 1);
    expect(recorded()).toEqual([
      expect.objectContaining({ ...expected, site: 'api_client', request_id: error.requestId, endpoint: '/api/projects' }),
    ]);
  });

  it('is not made for a refusal of the API itself', async () => {
    const before = total();
    await failureOf(client([refusal(422, 'TEAM_REQUIRED')]).call('GET /api/projects'));
    expect(total()).toBe(before);
    expect(recorded()).toEqual([]);
  });

  it('a read without an answer in time is sent once', async () => {
    const call = client([{ fault: 'timeout' }], { timeoutMs: 50 }).call('GET /api/projects');
    expect(await failureOf(call)).toMatchObject({ code: 'ALLYE_API_TIMEOUT' });
    expect(apiCalls()).toHaveLength(1);
  });

  it('a change without an answer in time is sent once', async () => {
    const call = client([{ fault: 'timeout' }], { timeoutMs: 50 }).call('PATCH /api/specs/:spec', { path: { spec: 'ALY-1' }, body: {} });
    expect(await failureOf(call)).toMatchObject({ code: 'ALLYE_API_TIMEOUT' });
    expect(apiCalls()).toHaveLength(1);
  });
});

describe('a refused service credential', () => {
  const refused = refusal(401, 'MCP_SERVICE_UNAUTHORIZED');

  it('is renewed once, with a new request id', async () => {
    expect(await client([refused, { body: { data: 'ok' } }]).call('POST /api/specs', { body: {} })).toBe('ok');
    const sent = api.headers.filter((headers) => headers['x-allye-channel']);
    expect(sent.map(({ authorization }) => authorization)).toEqual(['Bearer service-1', 'Bearer service-2']);
    expect(sent[0]?.['x-request-id']).not.toBe(sent[1]?.['x-request-id']);
  });

  it('is not renewed twice', async () => {
    const error = await failureOf(client([refused, refused]).call('POST /api/specs', { body: {} }));
    expect(error).toMatchObject({ status: 503, code: 'MCP_SERVICE_UNAUTHORIZED' });
    expect(apiCalls()).toHaveLength(2);
  });
});

it('a failed grant check never has the name of the API', async () => {
  const check = (reply: Reply) => failureOf(client([reply], { timeoutMs: 50 }).checkGrant());
  for (const reply of [{ status: 500, body: {} }, { fault: 'timeout' as const }, { body: { data: 'text' } }]) {
    expect(await check(reply)).toMatchObject({ status: 503, code: 'MCP_AUTH_UNAVAILABLE' });
  }
});

it('requests of two people at the same time keep their own grant', async () => {
  const people = ['one', 'two'].map((grantId) => client([], { grantId }));
  api.use((call, request) =>
    call.path === '/token' ? { body: { access_token: 'a', expires_in: 60 } } : { body: { data: request.headers['x-allye-grant-id'] } },
  );
  const answers = await Promise.all(Array.from({ length: 50 }, (_, index) => people[index % 2]!.call('GET /api/projects')));
  expect(answers).toEqual(Array.from({ length: 50 }, (_, index) => (index % 2 ? 'two' : 'one')));
});

it('explains a plan limit with the sentence of the API and what to do', () => {
  expect(explainPlanLimit(' Ten projects at most. ')).toMatch(/^Error \(PLAN_LIMIT_REACHED\): Ten projects at most\. Nothing was saved\./);
  expect(explainPlanLimit(undefined)).toContain('A plan limit was reached. Nothing was saved.');
});
