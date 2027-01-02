import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AllyeApi } from '../../src/api/client.ts';
import type { RequestContext } from '../../src/server.ts';
import { skills } from '../../src/tools/skills.ts';
import { FakeApi } from '../support/fake-api.ts';
import { explained, readOnlyReply } from '../support/read-only.ts';

const SKILL = 'dddddddd-0000-4000-8000-000000000001';

let api: FakeApi;
beforeAll(async () => {
  api = await FakeApi.start();
});
afterAll(() => api.stop());

const context = (): RequestContext => {
  const caller = { kind: 'token', token: 'invented-token' } as const;
  return { api: new AllyeApi({ apiUrl: api.url, timeoutMs: 5000, credential: undefined }, caller), caller, kbBaseUrl: '' };
};
const run = async (args: Record<string, unknown>) => skills.run(args, context());

describe('the skills tool', () => {
  it('names the actions, and not the word that was sent', async () => {
    await expect(run({ action: 'SECRET' })).rejects.toThrow(/^Unsupported Skills action\. Use one of: skill_list, skill_get, /);
    await expect(run({})).rejects.toThrow(/^Unsupported Skills action\./);
  });

  it('refuses a revision id that leaves its path', async () => {
    api.use(() => ({ status: 500 }));

    await expect(run({ action: 'skill_restore_revision', skill_id: SKILL, revision_id: 'a/../../b' })).rejects.toThrow('revision_id');
    expect(api.calls).toEqual([]);
  });

  it('reads a list that the API sends without a total', async () => {
    api.use(() => ({ body: { data: [{ name: 'One' }, 'not a skill'] } }));

    const { text } = await run({ action: 'skill_list' });

    expect(text).toBe('Skills (1 of 1)\n\n**One**\nID: N/A\nScope: unknown');
  });
});

it('explains a read-only organization for a write of a skill', async () => {
  api.use(({ method }) => (method === 'GET' ? { body: { data: { teams: [{ id: SKILL }] } } } : readOnlyReply()));

  expect(await run({ action: 'skill_delete', skill_id: SKILL, team_id: SKILL })).toEqual(explained());
});
