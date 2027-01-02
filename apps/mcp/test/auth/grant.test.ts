import { afterAll, beforeAll, expect, it } from 'vitest';
import { ServiceCredential } from '../../src/api/service-credential.ts';
import { confirmGrant } from '../../src/auth/grant.ts';
import type { Claims } from '../../src/auth/verifier.ts';
import { configureLogging } from '../../src/logging.ts';
import { unavailableCounts } from '../../src/observability.ts';
import { FakeApi, type Reply } from '../support/fake-api.ts';
import { RESOURCE } from '../support/settings.ts';

const claims: Claims = {
  userId: 'user-1',
  tenantId: 'tenant-1',
  clientId: 'client-1',
  grantId: 'grant-1',
  resource: RESOURCE,
  scopes: ['mcp:tools', 'of-the-token'],
  expiresAt: 0,
};
const GRANT = {
  grant_id: 'grant-1',
  user_id: 'user-1',
  tenant_id: 'tenant-1',
  client_id: 'client-1',
  resource: RESOURCE,
  scopes: ['of-the-grant', 'mcp:tools'],
  expires_at: '2099-01-01T00:00:00.000Z',
};

let api: FakeApi;
beforeAll(async () => {
  configureLogging({ level: 'CRITICAL', json: false });
  api = await FakeApi.start();
});
afterAll(() => api.stop());

const confirm = (reply: Reply) => {
  api.use(({ path }) => (path === '/token' ? { body: { access_token: 'a', expires_in: 3600 } } : reply));
  const credential = new ServiceCredential({ issuer: api.url, clientId: 'a', clientSecret: 'b', resource: 'https://api.example.test' });
  return confirmGrant({ apiUrl: api.url, timeoutMs: 5000, credential }, claims);
};

// The contract file has a case for each field of a grant. Here is what it does not show.
it('gives only the scopes that both the token and the grant have', async () => {
  expect(await confirm({ body: { data: GRANT } })).toEqual(['mcp:tools']);
  expect(api.calls.at(-1)).toMatchObject({
    method: 'POST',
    path: '/api/internal/mcp/grants/check',
    body: { grant_id: 'grant-1', resource: RESOURCE },
    team: null,
  });
  expect(api.headers.at(-1)).toMatchObject({ authorization: 'Bearer a', 'x-allye-grant-id': 'grant-1' });
});

it('records an answer that is not a grant', async () => {
  const count = (): number => unavailableCounts().get('transport_grant grant_response_invalid') ?? 0;
  const before = count();
  await expect(confirm({ body: { data: { ...GRANT, scopes: 'mcp:tools' } } })).rejects.toMatchObject({ status: 503 });
  expect(count()).toBe(before + 1);
});

it('reads the time zone of the end', async () => {
  const at = (milliseconds: number): string => new Date(Date.now() + milliseconds + 7_200_000).toISOString().replace('Z', '+02:00');
  await expect(confirm({ body: { data: { ...GRANT, expires_at: at(60_000) } } })).resolves.toEqual(['mcp:tools']);
  await expect(confirm({ body: { data: { ...GRANT, expires_at: at(-60_000) } } })).rejects.toMatchObject({ status: 401 });
});

it('counts one failure once, and says that nothing was saved', async () => {
  const total = (): number => [...unavailableCounts().values()].reduce((sum, count) => sum + count, 0);
  const before = total();
  await expect(confirm({ status: 500, body: {} })).rejects.toMatchObject({
    status: 503,
    code: 'MCP_AUTH_UNAVAILABLE',
    message: 'The Allye API is unavailable. The request was not processed (nothing was saved); it is safe to retry.',
    requestId: expect.stringMatching(/^mcp-request-/),
  });
  expect(total()).toBe(before + 1);
});
