import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AllyeApi } from '../../src/api/client.ts';
import { McpHttpError } from '../../src/api/errors.ts';
import { configureLogging } from '../../src/logging.ts';
import type { RequestContext } from '../../src/server.ts';
import { hooks } from '../../src/tools/hooks.ts';
import { FakeApi } from '../support/fake-api.ts';
import { explained, readOnlyReply } from '../support/read-only.ts';

const CHALLENGE = 'ab'.repeat(32);
const PAIR = { action: 'hooks_pair_start', challenge: CHALLENGE, device_name: 'laptop' };

let api: FakeApi;
let log = '';
beforeAll(async () => {
  configureLogging({ level: 'DEBUG', json: true, write: (line) => (log += line) });
  api = await FakeApi.start();
});
afterAll(() => api.stop());

const context = (): RequestContext => {
  const caller = { kind: 'token', token: 'invented-token' } as const;
  return { api: new AllyeApi({ apiUrl: api.url, timeoutMs: 5000, credential: undefined }, caller), caller, kbBaseUrl: '' };
};
const pair = async (args: Record<string, unknown> = PAIR) => hooks.run(args, context());

describe('the hooks tool', () => {
  it('shows only the five fields of the answer, and logs none of them', async () => {
    const data = { pairingCode: 'CODE-1', expiresAt: 'later', email: 'a@x.test', tenantName: 'T', deviceName: 'laptop' };
    api.use(() => ({ body: { data: { ...data, verifier: 'SECRET-VERIFIER', token: 'SECRET-TOKEN' } } }));

    const { text } = await pair();

    expect(text).toContain('Pairing code: CODE-1 (not a credential)');
    expect(text).not.toContain('SECRET');
    expect(log).not.toMatch(/SECRET|CODE-1|a@x\.test|abababab|invented-token/);
  });

  it.each([
    ['challenge', { challenge: 'AB'.repeat(32) }],
    ['challenge', { challenge: `${CHALLENGE}\n` }],
    ['device_name', { device_name: 'a/b' }],
    ['device_name', { device_name: 'x'.repeat(65) }],
    ['client_kind', { client_kind: 'other' }],
  ])('refuses a wrong %s before any call, without repeating it', async (name, changes) => {
    api.use(() => ({ status: 500 }));

    const refused = pair({ ...PAIR, ...changes });

    await expect(refused).rejects.toThrow(`Invalid arguments for hooks: ${name}`);
    await expect(refused).rejects.not.toThrow(Object.values(changes)[0]);
    expect(api.calls).toEqual([]);
  });

  it('leaves a refusal of the grant to the server', async () => {
    api.use(() => ({ status: 401, body: { code: 'MCP_GRANT_INVALID' } }));

    await expect(pair()).rejects.toBeInstanceOf(McpHttpError);
  });

  it('does not explain a plan limit as one', async () => {
    api.use(() => ({ status: 403, body: { code: 'PLAN_LIMIT_REACHED', message: 'Too many devices.' } }));

    await expect(pair()).rejects.toThrow('Could not start the pairing: Too many devices.');
  });
});

it('explains a read-only organization for a pairing', async () => {
  api.use(() => readOnlyReply());

  expect(await pair()).toEqual(explained());
});
