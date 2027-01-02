import { afterAll, beforeAll, expect, it } from 'vitest';
import { AllyeApi } from '../../src/api/client.ts';
import type { RequestContext } from '../../src/server.ts';
import { team } from '../../src/tools/team.ts';
import { FakeApi } from '../support/fake-api.ts';
import { explained, readOnlyReply } from '../support/read-only.ts';

const TEAM = { id: '11111111-1111-1111-1111-111111111111', name: 'Development', prefix: 'DEV' };

let api: FakeApi;
beforeAll(async () => {
  api = await FakeApi.start();
});
afterAll(() => api.stop());

const context = (): RequestContext => {
  const caller = { kind: 'token', token: 'invented-token' } as const;
  return { api: new AllyeApi({ apiUrl: api.url, timeoutMs: 5000, credential: undefined }, caller), caller, kbBaseUrl: '' };
};

it('explains a read-only organization for a change of the default team', async () => {
  api.use(({ method }) => (method === 'GET' ? { body: { data: { teams: [TEAM] } } } : readOnlyReply()));

  expect(await team.run({ action: 'team_set_default', team_query: 'DEV' }, context())).toEqual(explained());
});
