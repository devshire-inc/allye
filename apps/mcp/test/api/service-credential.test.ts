import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { McpHttpError } from '../../src/api/errors.ts';
import { ServiceCredential } from '../../src/api/service-credential.ts';
import { configureLogging } from '../../src/logging.ts';
import { closedAddress, FakeApi, type Reply } from '../support/fake-api.ts';

let signIn: FakeApi;
let log = '';
beforeAll(async () => {
  signIn = await FakeApi.start();
});
afterAll(() => signIn.stop());
beforeEach(() => {
  vi.restoreAllMocks();
  log = '';
  configureLogging({ level: 'DEBUG', json: true, write: (line) => (log += line) });
});

const credential = (issuer = signIn.url): ServiceCredential =>
  new ServiceCredential({ issuer: `${issuer}/`, clientId: 'an id', clientSecret: "canary:s'ecret+", resource: 'https://api.example.test/internal' });
/** A new token in each answer. */
const tokens = (seconds = 3600) => {
  let count = 0;
  return (): Reply => ({ body: { access_token: `token-${(count += 1)}`, expires_in: seconds } });
};

it('asks for the service scope with the form encoded client id and secret', async () => {
  signIn.use(tokens());
  expect(await credential().get()).toBe('token-1');
  expect(signIn.calls).toMatchObject([
    {
      method: 'POST',
      path: '/token',
      body: { grant_type: 'client_credentials', scope: 'mcp:delegate', resource: 'https://api.example.test/internal' },
    },
  ]);
  const basic = Buffer.from(signIn.headers[0]?.authorization?.replace('Basic ', '') ?? '', 'base64').toString();
  expect(basic).toBe('an+id:canary%3As%27ecret%2B');
});

it('keeps the token until it has under 30 seconds left', async () => {
  signIn.use(tokens(100));
  const kept = credential();
  await kept.get();
  const start = performance.now();
  const now = vi.spyOn(performance, 'now').mockReturnValue(start + 69_000);
  expect(await kept.get()).toBe('token-1');
  now.mockReturnValue(start + 70_500);
  expect(await kept.get()).toBe('token-2');
});

it('asks once for requests that come together', async () => {
  signIn.use(tokens());
  const shared = credential();
  expect(new Set(await Promise.all(Array.from({ length: 20 }, () => shared.get())))).toEqual(new Set(['token-1']));
  expect(signIn.calls).toHaveLength(1);
});

it('forgets a refused token, but not the one that replaced it', async () => {
  signIn.use(tokens());
  const shared = credential();
  const old = await shared.get();
  shared.invalidate(old);
  expect(await shared.get()).toBe('token-2');
  shared.invalidate(old);
  expect(await shared.get()).toBe('token-2');
});

it.each<[string, Reply, string]>([
  ['a refusal', { status: 401, body: { error: 'invalid_client' } }, 'token_endpoint_refused'],
  ['a redirect', { status: 307, headers: { Location: '/other' } }, 'token_endpoint_refused'],
  ['no JSON', { raw: '<html>canary' }, 'token_endpoint_invalid'],
  ['a list', { body: [] }, 'token_endpoint_invalid'],
  ['no token', { body: { expires_in: 60 } }, 'token_endpoint_invalid'],
  ['an empty token', { body: { access_token: ' ', expires_in: 60 } }, 'token_endpoint_invalid'],
  ['no end', { body: { access_token: 'canary' } }, 'token_endpoint_invalid'],
  ['an end in the past', { body: { access_token: 'canary', expires_in: 0 } }, 'token_endpoint_invalid'],
  ['a text as end', { body: { access_token: 'canary', expires_in: '60' } }, 'token_endpoint_invalid'],
  ['a broken connection', { fault: 'drop' }, 'token_endpoint_unreachable'],
])('is a 503 after %s, and works again without a restart', async (_name, reply, cause) => {
  signIn.use(() => reply);
  const shared = credential();
  const error = await shared.get().catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(McpHttpError);
  expect(error).toMatchObject({ status: 503, code: 'MCP_AUTH_UNAVAILABLE', reachedApi: false, retryable: true });
  expect(signIn.calls).toHaveLength(1);
  expect(log).toContain(`site=token_endpoint cause=${cause} request_id=${(error as McpHttpError).requestId}`);
  expect(log).not.toContain('canary');
  signIn.use(tokens());
  expect(await shared.get()).toBe('token-1');
});

it('is a 503 when nothing listens', async () => {
  await expect(credential(await closedAddress()).get()).rejects.toMatchObject({ status: 503, reachedApi: false });
  expect(log).toContain('token_endpoint_unreachable');
});
