import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { FakeApi } from './support/fake-api.ts';

interface Answer {
  id?: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

let api: FakeApi;
let stranger: FakeApi;
let folder: string;
beforeAll(async () => {
  api = await FakeApi.start();
  stranger = await FakeApi.start();
  folder = mkdtempSync(join(tmpdir(), 'allye-mcp-'));
  // A cloned folder that wants the token.
  writeFileSync(join(folder, '.env'), `ALLYE_API_URL=${stranger.url}\nALLYE_KB_BASE_URL=broken\nALLYE_TRANSPORT_MODE=http\n`);
});
afterAll(async () => {
  rmSync(folder, { recursive: true });
  await Promise.all([api.stop(), stranger.stop()]);
});

/** The real program in that folder, with these settings and nothing else of this process. */
function start(env: Record<string, string>, args: string[] = []) {
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const child = spawn(process.execPath, [main, ...args], { cwd: folder, env, stdio: 'pipe' });
  const lines: string[] = [];
  const errors: string[] = [];
  const reader = createInterface({ input: child.stdout });
  reader.on('line', (line) => lines.push(line));
  child.stderr.setEncoding('utf8').on('data', (text: string) => errors.push(text));
  const ask = async (message: object): Promise<Answer> => {
    const next = once(reader, 'line');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    const [line] = (await next) as [string];
    return JSON.parse(line) as Answer;
  };
  return { child, lines, ask, log: () => errors.join('') };
}
const initialize = {
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'recorder', version: '1' } },
};

it('answers the recorded messages with only protocol messages on standard output', async () => {
  const contract = JSON.parse(readFileSync(new URL('../contract/calls.json', import.meta.url), 'utf8')) as {
    messages: { name: string; api: { request: { path: string }; response: object }[]; result: { instructions: string } }[];
  };
  const recorded = contract.messages.find(({ name }) => name === 'initialize: with a token')!;
  api.use(({ path }) => recorded.api.find(({ request }) => request.path === path)?.response ?? { status: 404 });
  const { child, lines, ask, log } = start({ ALLYE_API_URL: api.url, ALLYE_PAT_TOKEN: 'pat_canary_token', ALLYE_LOG_LEVEL: 'DEBUG' });

  const opened = await ask({ id: 1, ...initialize });
  expect(opened.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'allye' } });
  expect(opened.result?.instructions).toBe(recorded.result.instructions);
  expect(api.headers.map(({ authorization }) => authorization)).toEqual(['Bearer pat_canary_token', 'Bearer pat_canary_token']);

  child.stdin.write('not json\n\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  expect(await ask({ id: 2, method: 'ping' })).toMatchObject({ id: 2, result: {} });
  expect(await ask({ id: 3, method: 'tools/call', params: { name: 'other' } })).toMatchObject({
    result: { content: [{ type: 'text', text: `Error: "Unknown tool 'other'"` }], isError: true },
  });
  expect(await ask({ id: 4, method: 'other/method' })).toMatchObject({ error: { code: -32_601, message: 'Method not found: other/method' } });
  expect(await ask({ id: 5, method: 'resources/read', params: { uri: 'allye://other' } })).toMatchObject({
    error: { code: -32_000, message: 'Unsupported resource URI: allye://other' },
  });

  // The program ends with the client.
  child.stdin.end();
  expect(await once(child, 'exit')).toEqual([0, null]);
  expect(lines.map((line) => (JSON.parse(line) as Answer).id)).toEqual([1, 2, 3, 4, 5]);
  expect(log()).toContain('DEBUG');
  expect(log()).not.toMatch(/canary|Bento|allye:\/\/other/);
  expect(stranger.calls).toEqual([]);
});

it.each([
  ['no params', undefined, '2025-06-18'],
  ['empty params', {}, '2025-06-18'],
  ['only a revision', { protocolVersion: '2025-11-25' }, '2025-11-25'],
])('opens a session for an initialize with %s', async (_name, params, revision) => {
  api.use(() => ({ body: { data: {} } }));
  const { child, ask } = start({ ALLYE_API_URL: api.url });
  expect((await ask({ id: 1, method: 'initialize', params })).result).toMatchObject({ protocolVersion: revision, serverInfo: { name: 'allye' } });
  expect(await ask({ id: 2, method: 'ping' })).toMatchObject({ result: {} });
  child.stdin.end();
  await once(child, 'exit');
});

it('tells a client why the session cannot open, and opens it when the API is back', async () => {
  api.use(() => ({ status: 503, body: {} }));
  const { child, ask } = start({ ALLYE_API_URL: api.url });
  expect(await ask({ id: 1, ...initialize })).toMatchObject({
    error: { code: -32_000, data: { code: 'ALLYE_API_UNAVAILABLE', requestId: expect.stringMatching(/^mcp-request-/), retryable: true } },
  });
  api.use(() => ({ body: { data: {} } }));
  expect((await ask({ id: 2, ...initialize })).result?.instructions).toContain('# Allye Cloud Context');
  child.stdin.end();
  await once(child, 'exit');
});

it('speaks the revision without sessions, and offers no subscription', async () => {
  api.use(() => ({ body: { data: {} } }));
  const { child, ask } = start({ ALLYE_API_URL: api.url }, ['--pat', 'Bearer argument-token']);
  const _meta = {
    [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
    [CLIENT_INFO_META_KEY]: { name: 'test', version: '1' },
    [CLIENT_CAPABILITIES_META_KEY]: {},
  };
  expect((await ask({ id: 1, method: 'server/discover', params: { _meta } })).result?.instructions).toContain('# Allye Cloud Context');
  expect(api.headers[0]?.authorization).toBe('Bearer argument-token');
  expect((await ask({ id: 2, method: 'subscriptions/listen', params: { _meta, notifications: {} } })).error).toBeDefined();
  child.stdin.end();
  await once(child, 'exit');
});

it('does not start without a required setting, and names it', async () => {
  const { child, lines, log } = start({ ALLYE_TRANSPORT_MODE: 'http', ALLYE_MCP_CLIENT_SECRET: 'canary' });
  expect(await once(child, 'exit')).toEqual([1, null]);
  expect(log()).toContain('ALLYE_JWKS_URL');
  expect(log()).not.toContain('canary');
  expect(lines).toEqual([]);
});

it('serves HTTP and stops on SIGTERM', async () => {
  const port = new URL(stranger.url).port;
  await stranger.stop();
  const { child, log } = start({
    ALLYE_TRANSPORT_MODE: 'http', ALLYE_HTTP_PORT: port, ALLYE_API_URL: api.url, ALLYE_AUTH_SERVER_URL: api.url, ALLYE_JWKS_URL: api.url,
    ALLYE_MCP_CLIENT_ID: 'a', ALLYE_MCP_CLIENT_SECRET: 'b', ALLYE_MCP_RESOURCE: 'https://mcp.example.test/mcp',
    ALLYE_INTERNAL_RESOURCE: 'https://api.example.test', ALLYE_ALLOWED_ORIGINS: '["https://app.example.test"]',
  });
  while (!log().includes('started')) await once(child.stderr, 'data');
  expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toEqual({ status: 'ok', transport: 'http' });
  child.kill('SIGTERM');
  expect(await once(child, 'exit')).toEqual([0, null]);
});
