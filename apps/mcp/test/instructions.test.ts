import { afterAll, beforeAll, expect, it } from 'vitest';
import { AllyeApi } from '../src/api/client.ts';
import { loadInstructions, profileTeams } from '../src/instructions.ts';
import { configureLogging } from '../src/logging.ts';
import { FakeApi, type Reply } from './support/fake-api.ts';

let api: FakeApi;
beforeAll(async () => {
  configureLogging({ level: 'CRITICAL', json: false });
  api = await FakeApi.start();
});
afterAll(() => api.stop());

const load = (profile: Reply, defaultTeam: Reply = { body: { data: { team: null } } }) => {
  api.use(({ path }) => (path === '/api/auth/profile' ? profile : defaultTeam));
  return loadInstructions(new AllyeApi({ apiUrl: api.url, timeoutMs: 5000, credential: undefined }, { kind: 'token', token: 'a' }));
};
const teams = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `team-${index}`, name: `Team ${index}`, prefix: `T${index}` }));

// The contract file holds the whole text for nine people. These are the limits around it.
it('stay within 1,800 characters for any number of teams and any name', async () => {
  for (const count of [0, 1, 5, 20, 300]) {
    const text = await load({ body: { data: { user: { id: 'u', name: '🙂'.repeat(50) }, teams: teams(count) } } });
    expect([...text].length).toBeLessThanOrEqual(1800);
    expect(text).toMatch(/For your preferences call `memory_preferences`\.$/);
  }
  const long = await load({ body: { data: { user: { id: 'u', name: 'x'.repeat(5000) } } } });
  expect(long.length).toBeLessThanOrEqual(1800);
});

it('do without a part that the API explains it cannot give, and fail with the sign-in', async () => {
  const text = await load({ body: { data: { teams: teams(1) } } }, { status: 404, body: { code: 'NOT_FOUND' } });
  expect(text).toContain('- **Default team**: none\n- **Teams** (1):\n  - Team 0 [T0] (`team-0`)');
  await expect(load({ status: 401, body: { code: 'MCP_GRANT_INVALID' } })).rejects.toMatchObject({ status: 401 });
});

it('read an old profile with one team', () => {
  expect(profileTeams({ team: { id: 'a' } })).toEqual([{ id: 'a' }]);
  expect(profileTeams({ team: { id: 'a' }, teams: [{ id: 'b' }, { name: 'no id' }, null] })).toEqual([{ id: 'b' }]);
  expect(profileTeams('text')).toEqual([]);
});
