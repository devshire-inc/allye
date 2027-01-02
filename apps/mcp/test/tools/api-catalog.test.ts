import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AllyeApi } from '../../src/api/client.ts';
import type { RequestContext } from '../../src/server.ts';
import { apiCatalog } from '../../src/tools/api-catalog.ts';
import { FakeApi } from '../support/fake-api.ts';

const ID = 'eeeeeeee-0000-4000-8000-000000000001';

let api: FakeApi;
beforeAll(async () => {
  api = await FakeApi.start();
});
afterAll(() => api.stop());

const context = (): RequestContext => {
  const caller = { kind: 'token', token: 'invented-token' } as const;
  return { api: new AllyeApi({ apiUrl: api.url, timeoutMs: 5000, credential: undefined }, caller), caller, kbBaseUrl: '' };
};
const run = async (args: Record<string, unknown>) => apiCatalog.run(args, context());

describe('the api_catalog tool', () => {
  it('lists ten endpoints and counts the others', async () => {
    const endpoints = Array.from({ length: 12 }, (_, index) => ({ method: 'post', path: `/p${index}` }));
    api.use(() => ({ body: { data: { title: 'Big', current_version: { endpoint_embeddings: endpoints }, permissions: { canEdit: false } } } }));

    const { text } = await run({ action: 'api_catalog_get', id: ID });

    expect(text).toContain('- Endpoints: 12\n\n**Endpoints:**\n- **POST** /p0\n');
    expect(text).toContain('- **POST** /p9\n  ... and 2 more endpoints');
    expect(text).not.toContain('/p10');
    expect(text.endsWith('**Your Permissions:**')).toBe(true);
  });

  it('prefers api_spec_id to id', async () => {
    api.use(() => ({ body: { data: {} } }));

    await run({ action: 'api_catalog_get', api_spec_id: ID, id: '11111111-1111-1111-1111-111111111111' });

    expect(api.calls.map(({ path }) => path)).toEqual([`/api/api-catalog/${ID}`]);
  });
});
