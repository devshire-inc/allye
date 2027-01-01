import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { InMemoryTransport, ProtocolError, type JSONRPCMessage } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AllyeApi, ROUTES } from '../src/api/client.ts';
import { McpHttpError } from '../src/api/errors.ts';
import type { Caller } from '../src/api/http.ts';
import { ServiceCredential } from '../src/api/service-credential.ts';
import { VERSION } from '../src/config.ts';
import { FEATURES } from '../src/features.ts';
import { createHttpMode } from '../src/http.ts';
import { configureLogging } from '../src/logging.ts';
import { createServer } from '../src/server.ts';
import { TOOLS } from '../src/tools/index.ts';
import { closedAddress, FakeApi, type ApiCall, type Reply } from './support/fake-api.ts';
import { meaningOf } from './support/schema.ts';
import { httpSettings } from './support/settings.ts';
import { KEY_SET, makeToken, type TokenChanges } from './support/sign-in.ts';

/** The contract that the Python server recorded. It decides what is right. */
const load = (name: string) => JSON.parse(readFileSync(new URL(`../contract/${name}.json`, import.meta.url), 'utf8'));

interface Upstream {
  request: ApiCall;
  response: Reply;
}
interface Recorded {
  name: string;
  as: 'grant' | 'pat' | 'grant without kb';
  api: Upstream[];
  result?: { text: string; isError: boolean } & Record<string, unknown>;
  error?: { code: number; message: string };
  httpError?: { status: number; message: string };
  failure?: string;
}
interface Call extends Recorded {
  tool: string;
  arguments: Record<string, unknown>;
  validation?: { field: string; text: string | null }[];
}
interface Message extends Recorded {
  method: string;
  params: Record<string, unknown>;
}
interface Exchange {
  name: string;
  token?: TokenChanges;
  jwksDown?: boolean;
  tokenDown?: boolean;
  apiDown?: boolean;
  request: { method: string; path: string; headers: [string, string][]; body?: unknown; rawBody?: string; repeatBody?: number };
  upstream: Upstream[];
  response: { status: number; headers: Record<string, string>; body: unknown };
}

const definitions: { tools: { name: string; description: string; inputSchema: unknown }[]; prompts: { name: string }[]; resources: { uri: string }[] } = load('definitions');
const calls: { clock: string; kbBaseUrl: string; person: { userId: string; grantId: string; resource: string }; calls: Call[]; messages: Message[] } =
  load('calls');
const http: { issuer: string; claims: Record<string, unknown>; exchanges: Exchange[] } = load('http');

// Values that are new in each run, such as the id of a request.
const steady = (text: string): string =>
  text.replace(/mcp-request-[0-9a-f-]{36}/g, '<request-id>').replace(/nonce=[0-9a-zA-Z_-]+/g, 'nonce=<nonce>');
const sorted = (list: readonly ApiCall[]): ApiCall[] =>
  list.map((call) => ({ ...call, query: [...call.query].sort((a, b) => `${a}`.localeCompare(`${b}`)) }));

/** Gives the recorded answers in their order. A call that was not recorded gets a 404 and shows in the comparison. */
const recordedAnswers = (upstream: readonly Upstream[]) => {
  const left = [...upstream];
  return (call: ApiCall): Reply => {
    const index = left.findIndex(({ request }) => request.method === call.method && request.path === call.path);
    return index < 0 ? { status: 404, body: {} } : (left.splice(index, 1)[0]?.response ?? {});
  };
};
const hasTimeout = (upstream: readonly Upstream[]): boolean => upstream.some(({ response }) => response.fault === 'timeout');

let api: FakeApi;
let signIn: FakeApi;
let closed: string;
let log = '';
beforeAll(async () => {
  configureLogging({ level: 'DEBUG', json: true, write: (line) => (log += line) });
  api = await FakeApi.start();
  signIn = await FakeApi.start(() => ({ body: { access_token: 'service-credential', expires_in: 3600 } }));
  closed = await closedAddress();
});
afterAll(async () => {
  vi.useRealTimers();
  await Promise.all([api.stop(), signIn.stop()]);
});

/** Sends one message to a server object of one caller, as both modes do. */
async function ask(recorded: Recorded, method: string, params: Record<string, unknown>) {
  const { grantId, resource, userId } = calls.person;
  const caller: Caller =
    recorded.as === 'pat' ? { kind: 'token', token: 'invented-token' } : { kind: 'grant', grantId, resource, userId };
  const credential = new ServiceCredential({ issuer: signIn.url, clientId: 'a', clientSecret: 'b', resource: 'https://api.example.test' });
  const connection = { apiUrl: api.url, timeoutMs: hasTimeout(recorded.api) ? 200 : 5000, credential };
  let failure: unknown;
  const server = createServer({
    features: FEATURES,
    context: { api: new AllyeApi(connection, caller), caller, kbBaseUrl: recorded.as === 'grant without kb' ? '' : calls.kbBaseUrl },
    era: 'legacy',
    onFailure: (error) => {
      failure = error;
      return new ProtocolError(-32_603, 'Internal error');
    },
  });
  api.use(recordedAnswers(recorded.api));
  const [client, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  const answer = new Promise<JSONRPCMessage>((resolve) => {
    client.onmessage = resolve;
  });
  await client.start();
  await client.send({ jsonrpc: '2.0', id: 1, method, params });
  const { result, error } = (await answer) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
  await server.close();
  expect(sorted(api.calls), recorded.name).toEqual(sorted(recorded.api.map(({ request }) => request)));
  return { result, error, failure };
}

function expectHttpError(failure: unknown, recorded: Recorded): void {
  expect(failure, recorded.name).toBeInstanceOf(McpHttpError);
  const { status, message } = failure as McpHttpError;
  expect({ status, message: steady(message) }, recorded.name).toEqual({
    status: recorded.httpError?.status,
    message: recorded.httpError?.message,
  });
}

it('offers the tools, prompts and resources of the contract, in its order', () => {
  // A stub has its place too, so that nobody can forget a tool.
  expect(TOOLS.map(({ name }) => name)).toEqual(definitions.tools.map(({ name }) => name));
  expect(FEATURES.prompts.map(({ render: _render, ...definition }) => definition)).toEqual(definitions.prompts);
  expect(FEATURES.resources.map(({ read: _read, ...definition }) => definition)).toEqual(definitions.resources);
});

for (const definition of definitions.tools) {
  const tool = FEATURES.tools.find(({ name }) => name === definition.name);
  const recorded = calls.calls.filter((call) => call.tool === definition.name);
  if (!tool) {
    it.skip(`pending, still a stub: ${definition.name} (${recorded.length} calls)`);
    continue;
  }
  describe(`the tool ${definition.name}`, () => {
    it('has the recorded description and fields', () => {
      expect(tool.description).toBe(definition.description);
      expect(meaningOf(tool.inputSchema)).toEqual(meaningOf(definition.inputSchema));
    });

    it.each(recorded)('$name', async (call) => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(calls.clock) });
      const { result, failure } = await ask(call, 'tools/call', { name: call.tool, arguments: call.arguments }).finally(() => vi.useRealTimers());
      if (call.httpError) {
        expectHttpError(failure, call);
        return;
      }
      const [content] = (result?.content ?? []) as { text: string }[];
      const text = steady(content?.text ?? '');
      expect(Boolean(result?.isError)).toBe(call.result?.isError);
      if (!call.validation) expect(text).toBe(call.result?.text);
      // The words after the field name may differ, our own sentences may not.
      for (const problem of call.validation ?? []) {
        expect(text).toContain(problem.field);
        expect(text).toContain(problem.text ?? '');
      }
    });
  });
}

describe('messages', () => {
  const isBuilt = ({ method, params, failure }: Message): boolean => {
    if (failure) return true;
    if (method === 'prompts/get') return FEATURES.prompts.some(({ name }) => name === params.name);
    return method !== 'resources/read' || FEATURES.resources.some(({ uri }) => uri === params.uri);
  };
  for (const message of calls.messages) {
    it.skipIf(!isBuilt(message))(message.name, async () => {
      const { result, error, failure } = await ask(message, message.method, message.params);
      if (message.httpError) {
        expectHttpError(failure, message);
      } else if (message.failure?.startsWith('Missing')) {
        // The library refuses a message without a name before our code sees it.
        expect(error?.code).toBe(-32_602);
      } else if (message.failure) {
        expect((failure as Error).message).toBe(message.failure);
      } else if (message.error) {
        expect(error).toEqual(message.error);
      } else {
        const name = message.method === 'initialize' ? { serverInfo: { name: 'allye', version: VERSION } } : {};
        expect(result).toEqual({ ...message.result, ...name });
      }
    });
  }
});

/** The recorded body of a 401 or 403 in the words of OAuth, the only allowed difference. */
function expectedBody({ name, response }: Exchange): unknown {
  const { status, headers, body } = response;
  if (name === 'initialize') {
    const answer = body as { result: object };
    return { ...answer, result: { ...answer.result, serverInfo: { name: 'allye', version: VERSION } } };
  }
  if (status !== 401 && status !== 403) return body;
  const challenge = headers['www-authenticate'] ?? '';
  const error = status === 401 ? 'invalid_token' : challenge ? 'insufficient_scope' : 'access_denied';
  return { error, error_description: (body as { error: { message: { message: string } } }).error.message.message };
}

describe('HTTP exchanges', () => {
  for (const original of http.exchanges) {
    const params = (original.request.body as { method?: string; params?: { name?: string } } | undefined) ?? {};
    const isBuilt = params.method !== 'tools/call' || FEATURES.tools.some(({ name }) => name === params.params?.name);
    it.skipIf(!isBuilt)(original.name, async () => {
      // The issuer is the one address that the contract and this run do not share.
      const issuer = `${original.tokenDown ? closed : api.url}/oauth/v2`;
      const exchange = JSON.parse(JSON.stringify(original).replaceAll(http.issuer, issuer)) as Exchange;
      const keySet = ({ request, response }: Upstream): Upstream => ({
        request,
        response: response.body === '<jwks>' ? { ...response, body: KEY_SET } : response,
      });
      api.use(recordedAnswers(exchange.upstream.map(keySet)));
      const settings = httpSettings(
        exchange.apiDown ? closed : api.url,
        { timeoutMs: hasTimeout(exchange.upstream) ? 200 : 5000 },
        { issuer, jwksUrl: `${exchange.jwksDown ? closed : api.url}/oauth/v2/jwks` },
      );
      const server = createHttpMode(settings, FEATURES).listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const token = makeToken({ ...http.claims, iss: issuer }, exchange.token);
        const { method, path, headers, body, rawBody, repeatBody } = exchange.request;
        const sent = repeatBody ? `"${'x'.repeat(repeatBody)}"` : (rawBody ?? (body === undefined ? '' : JSON.stringify(body)));
        const port = (server.address() as AddressInfo).port;
        // `fetch` joins two headers of one name into one, and some clients really send two.
        const call = httpRequest({ host: '127.0.0.1', port, method, path });
        const names = new Set(headers.map(([name]) => name));
        for (const name of names) {
          const values = headers.filter(([other]) => other === name).map(([, value]) => value.replace('<token>', token));
          call.setHeader(name, values.length > 1 ? values : (values[0] ?? ''));
        }
        call.end(sent);
        const [response] = await once(call, 'response');
        const text = (await response.setEncoding('utf8').toArray()).join('');
        const { date: _date, connection: _connection, 'keep-alive': _alive, 'content-length': _length, ...received } = response.headers;
        delete received['transfer-encoding'];

        const isJson = received['content-type']?.startsWith('application/json');
        expect({
          status: response.statusCode,
          headers: received,
          body: text === '' ? null : isJson ? JSON.parse(steady(text)) : text,
        }).toEqual({ ...exchange.response, body: expectedBody(exchange) });
        expect(sorted(api.calls)).toEqual(sorted(exchange.upstream.map(({ request }) => request)));
      } finally {
        server.close();
      }
    });
  }
});

it('calls the same routes of the API as the Python server', () => {
  const recorded = [...calls.calls, ...calls.messages].flatMap(({ api: made }) => made.map(({ request }) => request));
  const matches = (route: string, { method, path }: ApiCall): boolean => {
    const [routeMethod, template = ''] = route.split(' ');
    return routeMethod === method && new RegExp(`^${template.replace(/:\w+/g, '[^/]+')}$`).test(path);
  };
  const unknown = recorded.filter((call) => !ROUTES.some((route) => matches(route, call)));
  const unused = ROUTES.filter((route) => !recorded.some((call) => matches(route, call)));
  expect(unknown).toEqual([]);
  // The HTTP exchanges show the grant check.
  expect(unused).toEqual(['POST /api/internal/mcp/grants/check']);
});

it('logged nothing of these requests and answers', () => {
  expect(log).toContain('"levelname":"DEBUG"');
  expect(log).not.toMatch(/eyJ|service-credential|invented-token|Bento|allye:\/\//);
  for (const secret of [calls.person.grantId, calls.person.userId]) expect(log).not.toContain(secret);
});
