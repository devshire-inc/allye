import { readFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import express, { type Express } from 'express';
import {
  createDcrLimitsMiddleware,
  DCR_MAX_TRACKED_SOURCES,
  dcrSourceKey,
  mountDcrLimits,
  parseDcrLimits,
  type DcrLimits,
} from '../../../../modules/oauth/oauth-dcr-limits.middleware.js';

const LIMITS: DcrLimits = { maxPerHourPerIp: 3, maxBodyBytes: 100 };
const HOUR = 3_600_000;

interface Harness {
  url: string;
  reached: Array<{ method: string; path: string; body: unknown }>;
  now: { value: number };
  limiter: ReturnType<typeof createDcrLimitsMiddleware>;
  close(): Promise<void>;
}

async function start(limits: DcrLimits = LIMITS, trustProxyHops?: number): Promise<Harness> {
  const app: Express = express();
  if (trustProxyHops !== undefined) app.set('trust proxy', trustProxyHops);
  const now = { value: 1_000_000 };
  const limiter = createDcrLimitsMiddleware(limits, () => now.value);
  app.use(limiter);
  const reached: Harness['reached'] = [];
  // Stand-in for the provider: it answers whatever gets through, like oidc-provider would.
  app.use((req, res) => {
    reached.push({ method: req.method, path: req.path, body: (req as unknown as { body?: unknown }).body });
    res.status(201).json({ ok: true });
  });
  const server: Server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, reached, now, limiter, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

function register(h: Harness, body = '{"redirect_uris":["http://127.0.0.1/cb"]}', headers: Record<string, string> = {}) {
  return fetch(`${h.url}/oauth/v2/register`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
}

describe('oauth-dcr-limits.middleware', () => {
  let h: Harness;
  afterEach(async () => { await h.close(); });

  describe('per-source limit', () => {
    beforeEach(async () => { h = await start(); });

    it('AC-06 answers 429 with Retry-After and a JSON body beyond the limit', async () => {
      for (let i = 0; i < 3; i++) expect((await register(h)).status).toBe(201);
      const blocked = await register(h);
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('content-type')).toContain('application/json');
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(Number(blocked.headers.get('retry-after'))).toBeLessThanOrEqual(3600);
      expect(await blocked.json()).toEqual({ error: 'too_many_requests', error_description: expect.any(String) });
      expect(h.reached).toHaveLength(3);
    });

    it('AC-06 Retry-After counts down to the end of the window', async () => {
      for (let i = 0; i < 3; i++) await register(h);
      h.now.value += 30 * 60 * 1000;
      const blocked = await register(h);
      expect(blocked.headers.get('retry-after')).toBe('1800');
    });

    it('AC-06 counts rejected registrations too (oversize bodies use up the budget)', async () => {
      const big = 'x'.repeat(101);
      for (let i = 0; i < 3; i++) expect((await register(h, big)).status).toBe(413);
      expect((await register(h)).status).toBe(429);
    });

    it('AC-06 starts a new window after one hour', async () => {
      for (let i = 0; i < 4; i++) await register(h);
      h.now.value += HOUR;
      expect((await register(h)).status).toBe(201);
    });

    it('AC-06 reset() forgets the counters', async () => {
      for (let i = 0; i < 4; i++) await register(h);
      h.limiter.reset();
      expect((await register(h)).status).toBe(201);
    });

    it('AC-06 does not count other methods or other paths', async () => {
      for (let i = 0; i < 10; i++) {
        await fetch(`${h.url}/oauth/v2/register/other`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
        await fetch(`${h.url}/oauth/v2/register`, { method: 'GET' });
        await fetch(`${h.url}/oauth/v2/token`, { method: 'POST', body: 'a=b', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      }
      expect(h.reached).toHaveLength(30);
      expect((await register(h)).status).toBe(201);
    });
  });

  it.each(['/oauth/v2/REGISTER', '/oauth/v2/Register', '/OAUTH/V2/register', '/oauth/v2/register/', '//oauth/v2//register', '/oauth/v2/register?x=1', '/oauth/v2/REGISTER/?x=1'])(
    'AC-06 %s is the same route for the limiter (the provider folds case and slashes) and cannot bypass it', async path => {
      h = await start();
      const post = () => fetch(`${h.url}${path}`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } });
      for (let i = 0; i < 3; i++) expect((await post()).status).toBe(201);
      expect((await post()).status).toBe(429);
      expect((await register(h)).status).toBe(429);
    });

  it('AC-06 evicts the oldest sources in one batch when the table is full (no O(n) work per request)', () => {
    const now = { value: 1_000_000 };
    const limiter = createDcrLimitsMiddleware({ maxPerHourPerIp: 1, maxBodyBytes: 10 }, () => now.value);
    const call = (ip: string): number => {
      let status = 0;
      const res = {
        setHeader: () => res,
        status: (code: number) => { status = code; return res; },
        json: () => res,
        once: () => res,
      };
      const req = { method: 'POST', path: '/oauth/v2/register', ip, headers: { 'content-length': '99' }, destroy: () => undefined };
      limiter(req as never, res as never, () => undefined);
      return status;
    };
    const ip = (n: number) => `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
    for (let n = 0; n < DCR_MAX_TRACKED_SOURCES; n++) expect(call(ip(n))).toBe(413);
    expect(call(ip(0))).toBe(429); // still tracked at exactly the cap
    expect(call(ip(DCR_MAX_TRACKED_SOURCES))).toBe(413); // a new source at the cap triggers one batch eviction
    expect(call(ip(0))).toBe(413); // the oldest was evicted (budget forgotten)
    expect(call(ip(DCR_MAX_TRACKED_SOURCES - 1))).toBe(429); // the newest survived
    // The next new sources do not evict again until the table is full once more.
    expect(call(ip(DCR_MAX_TRACKED_SOURCES + 1))).toBe(413);
    expect(call(ip(DCR_MAX_TRACKED_SOURCES - 2))).toBe(429);
  });

  it('AC-06 0 disables the per-source limit (the off-switch)', async () => {
    h = await start({ maxPerHourPerIp: 0, maxBodyBytes: 100 });
    for (let i = 0; i < 25; i++) expect((await register(h)).status).toBe(201);
  });

  it('AC-06 keys different sources apart through req.ip', async () => {
    h = await start(LIMITS, 1);
    for (let i = 0; i < 3; i++) await register(h, undefined, { 'X-Forwarded-For': '203.0.113.7' });
    expect((await register(h, undefined, { 'X-Forwarded-For': '203.0.113.7' })).status).toBe(429);
    expect((await register(h, undefined, { 'X-Forwarded-For': '203.0.113.8' })).status).toBe(201);
  });

  describe('body cap', () => {
    beforeEach(async () => { h = await start(); });

    it('AC-06 answers 413 with a JSON body when Content-Length is over the cap, without reading it', async () => {
      const response = await register(h, 'x'.repeat(101));
      expect(response.status).toBe(413);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(await response.json()).toEqual({ error: 'invalid_request', error_description: expect.any(String) });
      expect(h.reached).toHaveLength(0);
    });

    it('AC-06 counts streamed bytes: a chunked body without Content-Length is rejected too', async () => {
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(`${h.url}/oauth/v2/register`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } }, res => { res.resume(); resolve(res.statusCode ?? 0); });
        req.on('error', error => { if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET' && (error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error); });
        for (let i = 0; i < 5; i++) req.write('y'.repeat(30));
        req.end();
      });
      expect(status).toBe(413);
      expect(h.reached).toHaveLength(0);
    });

    it('AC-06 passes a body of exactly the cap through, unchanged, as req.body', async () => {
      const exact = JSON.stringify({ a: 'z'.repeat(100 - 8) });
      expect(Buffer.byteLength(exact)).toBe(100);
      const response = await register(h, exact);
      expect(response.status).toBe(201);
      expect(Buffer.isBuffer(h.reached[0].body)).toBe(true);
      expect((h.reached[0].body as Buffer).toString()).toBe(exact);
    });
  });

  describe('source keys', () => {
    it.each([
      ['203.0.113.7', '203.0.113.7'],
      ['::ffff:203.0.113.7', '203.0.113.7'],
      ['2001:db8:1:2:3:4:5:6', '2001:0db8:0001:0002::/64'],
      ['2001:DB8:1:2:ffff::1', '2001:0db8:0001:0002::/64'],
      ['2001:db8:1:2::', '2001:0db8:0001:0002::/64'],
      ['::1', '0000:0000:0000:0000::/64'],
      ['fe80::1%eth0', 'fe80:0000:0000:0000::/64'],
      [undefined, 'unknown'],
    ])('AC-06 %s is keyed as %s', (ip, key) => {
      expect(dcrSourceKey(ip)).toBe(key);
    });

    it('AC-06 two addresses in the same /64 share a budget, another /64 does not', () => {
      expect(dcrSourceKey('2001:db8:1:2::1')).toBe(dcrSourceKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'));
      expect(dcrSourceKey('2001:db8:1:2::1')).not.toBe(dcrSourceKey('2001:db8:1:3::1'));
    });
  });

  describe('settings', () => {
    it('AC-06 defaults to 20 per hour and 10240 bytes', () => {
      expect(parseDcrLimits({})).toEqual({ maxPerHourPerIp: 20, maxBodyBytes: 10240 });
      expect(parseDcrLimits({ OAUTH_DCR_MAX_PER_HOUR_PER_IP: ' ', OAUTH_DCR_MAX_BODY_BYTES: '' })).toEqual({ maxPerHourPerIp: 20, maxBodyBytes: 10240 });
    });

    it('AC-06 reads the settings; 0 per hour is the off-switch', () => {
      expect(parseDcrLimits({ OAUTH_DCR_MAX_PER_HOUR_PER_IP: '0', OAUTH_DCR_MAX_BODY_BYTES: '2048' })).toEqual({ maxPerHourPerIp: 0, maxBodyBytes: 2048 });
    });

    it.each([
      [{ OAUTH_DCR_MAX_PER_HOUR_PER_IP: '-1' }, 'OAUTH_DCR_MAX_PER_HOUR_PER_IP'],
      [{ OAUTH_DCR_MAX_PER_HOUR_PER_IP: 'many' }, 'OAUTH_DCR_MAX_PER_HOUR_PER_IP'],
      [{ OAUTH_DCR_MAX_BODY_BYTES: '0' }, 'OAUTH_DCR_MAX_BODY_BYTES'],
      [{ OAUTH_DCR_MAX_BODY_BYTES: '1.5' }, 'OAUTH_DCR_MAX_BODY_BYTES'],
    ])('AC-06 rejects %j at startup naming the setting only', (source, name) => {
      expect(() => parseDcrLimits(source)).toThrow(`${name} must be an integer`);
    });
  });

  describe('wiring', () => {
    it('AC-06 mountDcrLimits registers the limits before anything mounted after it (the provider)', async () => {
      const app = express();
      const order: string[] = [];
      mountDcrLimits(app, { limits: { maxPerHourPerIp: 1, maxBodyBytes: 100 }, isProduction: false, trustProxyHops: 0 });
      app.use('/oauth/v2', (_req, res) => { order.push('provider'); res.status(201).json({}); });
      const server = app.listen(0, '127.0.0.1');
      await new Promise<void>(resolve => server.once('listening', () => resolve()));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/oauth/v2/register`;
      try {
        expect((await fetch(url, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })).status).toBe(201);
        expect((await fetch(url, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })).status).toBe(429);
        expect(order).toEqual(['provider']);
      } finally { server.closeAllConnections(); server.close(); }
    });

    it('AC-06 main.ts and the suite fixture mount the limits ahead of the provider', () => {
      const root = join(__dirname, '../../../../..');
      const main = readFileSync(join(root, 'src/main.ts'), 'utf8');
      expect(main.indexOf('mountDcrLimits(')).toBeGreaterThan(-1);
      expect(main.indexOf('mountDcrLimits(')).toBeLessThan(main.indexOf('OAuthProviderService).mount('));
      const fixture = readFileSync(join(root, 'scripts/oauth-v2/provider-fixture.cjs'), 'utf8');
      expect(fixture.indexOf('mountDcrLimits(app')).toBeGreaterThan(-1);
      expect(fixture.indexOf('mountDcrLimits(app')).toBeLessThan(fixture.indexOf('await service.mount(app)'));
    });

    it('AC-06 warns loudly in production when TRUST_PROXY_HOPS is 0, and only then', () => {
      const warn = jest.fn();
      const limits = { maxPerHourPerIp: 1, maxBodyBytes: 100 };
      mountDcrLimits(express(), { limits, isProduction: true, trustProxyHops: 0, warn });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('TRUST_PROXY_HOPS');
      mountDcrLimits(express(), { limits, isProduction: true, trustProxyHops: 2, warn });
      mountDcrLimits(express(), { limits, isProduction: false, trustProxyHops: 0, warn });
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });
});
