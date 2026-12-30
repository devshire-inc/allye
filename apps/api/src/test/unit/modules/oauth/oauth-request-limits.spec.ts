import express from 'express';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AUTHORIZE_MAX_PER_MINUTE_PER_IP, TOKEN_MAX_PER_MINUTE_PER_IP, createDcrLimitsMiddleware, mountAuthorizeTokenLimits } from '../../../../modules/oauth/oauth-dcr-limits.middleware.js';

describe('a limit per address on the start of an AI tools sign-in and on the token route', () => {
  let port: number;
  let close: () => void;
  const now = { value: 1_000_000 };

  beforeAll(async () => {
    const app = express();
    mountAuthorizeTokenLimits(app, () => now.value);
    app.use(createDcrLimitsMiddleware({ maxPerHourPerIp: 2, maxBodyBytes: 1_000 }, () => now.value));
    // as in main.ts: the router must see the provider's route in every spelling the limiter counts
    app.use('/oauth/v2', (_req, res) => res.status(200).end('provider'));
    app.use((_req, res) => res.status(200).end('provider'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    port = (server.address() as AddressInfo).port;
    close = () => server.close();
  });
  afterAll(() => close());
  beforeEach(() => (now.value += 3_600_000));

  const call = (method: string, path: string) =>
    new Promise<{ status: number; retryAfter?: string }>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, method, path }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode!, retryAfter: res.headers['retry-after'] }));
      });
      req.on('error', reject);
      req.end();
    });
  const times = async (count: number, method: string, path: string) => {
    for (let i = 0; i < count; i += 1) expect((await call(method, path)).status).toBe(200);
  };

  it.each<[string, string, string, number]>([
    ['authorize', 'GET', '/oauth/v2/authorize?client_id=x', AUTHORIZE_MAX_PER_MINUTE_PER_IP],
    ['token', 'POST', '/oauth/v2/token', TOKEN_MAX_PER_MINUTE_PER_IP],
  ])('%s: the request over the limit of a minute answers 429, and the next minute is open again', async (_name, method, path, limit) => {
    await times(limit, method, path);

    expect(await call(method, path)).toEqual({ status: 429, retryAfter: '60' });
    expect((await call(method, path.toUpperCase().replace('/OAUTH', '//oauth'))).status).toBe(429);
    now.value += 60_000;
    expect((await call(method, path)).status).toBe(200);
  }, 30_000);

  it.each<[string, string, string, number]>([
    ['authorize', 'GET', '/oauth/v2/authorize', AUTHORIZE_MAX_PER_MINUTE_PER_IP],
    ['token', 'POST', '/oauth/v2/token', TOKEN_MAX_PER_MINUTE_PER_IP],
    ['register', 'POST', '/oauth/v2/register', 2],
  ])('%s cannot be written in a way that skips the limit', async (_name, method, path, limit) => {
    await times(limit, method, path);

    const spellings = [`http://host${path}`, `http://host${path}?a=b`, `${path}\\#x`, `${path.replace('/v2', '\\v2')}#x`, `/${path}/`, `${path}#x`];
    for (const spelling of spellings) expect([spelling, (await call(method, spelling)).status]).toEqual([spelling, 429]);
  }, 30_000);

  it('each route counts alone, and other routes and preflights are not counted', async () => {
    await times(AUTHORIZE_MAX_PER_MINUTE_PER_IP, 'GET', '/oauth/v2/authorize/uid-1');

    expect((await call('GET', '/oauth/v2/authorize')).status).toBe(429);
    expect((await call('OPTIONS', '/oauth/v2/authorize')).status).toBe(200);
    expect((await call('POST', '/oauth/v2/token')).status).toBe(200);
    expect((await call('GET', '/oauth/v2/jwks')).status).toBe(200);
  });
});
