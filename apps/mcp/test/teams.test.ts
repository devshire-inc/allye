import { InMemoryTransport, ProtocolError } from '@modelcontextprotocol/server';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { AllyeApi } from '../src/api/client.ts';
import { configureLogging } from '../src/logging.ts';
import { createServer, type RequestContext } from '../src/server.ts';
import { resolveTeam } from '../src/teams.ts';
import { FakeApi, type Reply } from './support/fake-api.ts';

let api: FakeApi;
beforeAll(async () => {
  configureLogging({ level: 'CRITICAL', json: false });
  api = await FakeApi.start();
});
afterAll(() => api.stop());

const DEV = { id: 'AAAA', name: 'Development', prefix: 'DEV' };
const MKT = { id: 'BBBB', name: 'Marketing' };
let context: RequestContext;
beforeEach(() => {
  const caller = { kind: 'token', token: 'a' } as const;
  context = { api: new AllyeApi({ apiUrl: api.url, timeoutMs: 5000, credential: undefined }, caller), caller, kbBaseUrl: '' };
});
const answer = (teams: object[] | Reply, defaultTeam: object | null = null): void =>
  api.use(({ path }) =>
    path === '/api/auth/profile' ? (Array.isArray(teams) ? { body: { data: { teams } } } : teams) : { body: { data: { team: defaultTeam } } },
  );
const paths = () => api.calls.map(({ path }) => path);

// The calls of the team tool show the default team, the only team and no team at all.
it('takes the team that the call names, without a look at the default team, and reads the teams once', async () => {
  answer([DEV, MKT], MKT);
  expect(await resolveTeam(context, 'aaaa')).toEqual(DEV);
  expect(await resolveTeam(context, 'BBBB')).toEqual(MKT);
  expect(paths()).toEqual(['/api/auth/profile']);
});

it('reads the teams again when the known ones do not have it', async () => {
  answer([DEV, MKT]);
  context.teams = [DEV];
  expect(await resolveTeam(context, 'BBBB')).toEqual(MKT);
});

it('explains a team that is not one of the person', async () => {
  answer([DEV, MKT]);
  await expect(resolveTeam(context, 'CCCC')).rejects.toThrow(
    'team_id CCCC is not one of your teams.\nYour teams:\n  - Development [DEV] (AAAA)\n  - Marketing (BBBB)\n\nNext: set a default team with',
  );
  answer([]);
  await expect(resolveTeam(context, 'CCCC')).rejects.toThrow('no teams were found for this user. Next: call `initialize`, then retry');
  answer({ status: 404, body: { code: 'NOT_FOUND', message: 'Gone.' } });
  await expect(resolveTeam(context, 'CCCC')).rejects.toThrow('Could not load your teams to check team_id CCCC: HTTP 404 calling /api/auth/profile: Gone..');
});

it('does not hide a failure of the sign-in', async () => {
  answer({ status: 401, body: { code: 'MCP_GRANT_INVALID' } });
  await expect(resolveTeam(context, 'AAAA')).rejects.toMatchObject({ status: 401 });
  await expect(resolveTeam(context)).rejects.toMatchObject({ status: 401 });
});

it('a stdio session reads the teams again for each request', async () => {
  answer([DEV]);
  const read = {
    name: 'read',
    description: '',
    inputSchema: { type: 'object' as const },
    run: async (_args: unknown, request: RequestContext) => ({ text: (await resolveTeam(request, 'AAAA')).id }),
  };
  const onFailure = () => new ProtocolError(-32_603, 'Internal error');
  const server = createServer({ features: { tools: [read], prompts: [], resources: [] }, context, era: 'legacy', onFailure });
  const [client, transport] = InMemoryTransport.createLinkedPair();
  await server.connect(transport);
  await client.start();
  for (const id of [1, 2]) {
    const answered = new Promise((resolve) => (client.onmessage = resolve));
    await client.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'read' } });
    expect(await answered).toMatchObject({ result: { content: [{ text: 'AAAA' }] } });
  }
  expect(paths()).toEqual(['/api/auth/profile', '/api/auth/profile']);
  await server.close();
});
