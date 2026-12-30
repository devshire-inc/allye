import express from 'express';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import {
  EDGE_AUTH_HEADER,
  EDGE_CLIENT_IP_HEADER,
  EDGE_PROXY_SECRET_SETTING,
  EDGE_WARN_INTERVAL_MS,
  createEdgeProxyMiddleware,
  edgeProxyStartupWarning,
  parseEdgeProxySecrets,
} from '../../../config/edge-proxy.js';

/**
 * ALY-200.1: edge-secret client IP trust. Secrets below are throwaway values built in the test.
 */
const SECRET_A = 'a'.repeat(64);
const SECRET_B = 'b'.repeat(64);
const HOPS_IP = '10.8.0.1';
const PUBLIC_V4 = '8.8.4.4';
const PUBLIC_V6 = '2001:4860:4860::8844';

type FakeReq = {
  headers: Record<string, unknown>;
  rawHeaders: string[];
  ip: string;
};

function rawOf(headers: Record<string, string | string[]>): string[] {
  const raw: string[] = [];
  for (const [name, value] of Object.entries(headers)) {
    for (const item of Array.isArray(value) ? value : [value]) raw.push(name, item);
  }
  return raw;
}

function fakeReq(headers: Record<string, string | string[]>): FakeReq {
  const lowered: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    lowered[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return { headers: lowered, rawHeaders: rawOf(headers), ip: HOPS_IP };
}

function setup(secrets: string[] = [SECRET_A], startAt = 1_000_000) {
  const warn = jest.fn();
  let clock = startAt;
  const middleware = createEdgeProxyMiddleware({ secrets, warn, now: () => clock });
  const run = (req: FakeReq): jest.Mock => {
    const next = jest.fn();
    middleware(req as unknown as Request, {} as Response, next as unknown as NextFunction);
    return next;
  };
  return { warn, run, advance: (ms: number) => (clock += ms) };
}

describe('constants', () => {
  it('pins the names other slices consume', () => {
    expect(EDGE_PROXY_SECRET_SETTING).toBe('EDGE_PROXY_SECRET');
    expect(EDGE_AUTH_HEADER).toBe('x-allye-edge-auth');
    expect(EDGE_CLIENT_IP_HEADER).toBe('cf-connecting-ip');
    expect(EDGE_WARN_INTERVAL_MS).toBe(60_000);
  });
});

describe('parseEdgeProxySecrets (AC-04)', () => {
  it.each([[undefined], [''], ['   '], ['\t\n']])('%j disables the override', (raw) => {
    expect(parseEdgeProxySecrets(raw)).toEqual([]);
  });

  it('accepts one value, trimmed', () => {
    expect(parseEdgeProxySecrets(`  ${SECRET_A}  `)).toEqual([SECRET_A]);
  });

  it('accepts exactly two values for a rotation, trimmed', () => {
    expect(parseEdgeProxySecrets(` ${SECRET_A} , ${SECRET_B} `)).toEqual([SECRET_A, SECRET_B]);
  });

  it('accepts a value of exactly 32 characters', () => {
    expect(parseEdgeProxySecrets('c'.repeat(32))).toEqual(['c'.repeat(32)]);
  });

  it.each([
    ['a blank segment (trailing comma)', `${SECRET_A},`],
    ['a blank segment (leading comma)', `,${SECRET_A}`],
    ['a blank segment (middle)', `${SECRET_A},,${SECRET_B}`],
    ['a whitespace-only segment', `${SECRET_A},   `],
    ['more than two values', `${SECRET_A},${SECRET_B},${'c'.repeat(64)}`],
    ['a value of 31 characters', 'd'.repeat(31)],
    ['a short second value', `${SECRET_A},${'e'.repeat(10)}`],
    ['a value that is short only after trimming', ` ${'f'.repeat(31)} `],
  ])('refuses %s with an error naming EDGE_PROXY_SECRET and no value', (_label, raw) => {
    let error: unknown;
    try {
      parseEdgeProxySecrets(raw);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('EDGE_PROXY_SECRET');
    for (const piece of raw.split(',').map((part) => part.trim()).filter(Boolean)) {
      expect(message).not.toContain(piece);
    }
  });

  it('an invalid EDGE_PROXY_SECRET stops the environment import without echoing it', () => {
    const previous = process.env.EDGE_PROXY_SECRET;
    process.env.EDGE_PROXY_SECRET = 'g'.repeat(10);
    try {
      jest.isolateModules(() => {
        let error: unknown;
        try {
          require('../../../config/environments.js');
        } catch (caught) {
          error = caught;
        }
        expect((error as Error).message).toContain('EDGE_PROXY_SECRET');
        expect((error as Error).message).not.toContain('g'.repeat(10));
      });
    } finally {
      if (previous === undefined) delete process.env.EDGE_PROXY_SECRET;
      else process.env.EDGE_PROXY_SECRET = previous;
    }
  });

  it('a valid EDGE_PROXY_SECRET is exposed on env as a list', () => {
    const previous = process.env.EDGE_PROXY_SECRET;
    process.env.EDGE_PROXY_SECRET = ` ${SECRET_A},${SECRET_B}`;
    try {
      jest.isolateModules(() => {
        expect(require('../../../config/environments.js').env.EDGE_PROXY_SECRET).toEqual([SECRET_A, SECRET_B]);
      });
    } finally {
      if (previous === undefined) delete process.env.EDGE_PROXY_SECRET;
      else process.env.EDGE_PROXY_SECRET = previous;
    }
  });
});

describe('edge middleware: trust (AC-01, AC-02)', () => {
  it('overrides req.ip with a public IPv4 when the secret matches', () => {
    const { run, warn } = setup();
    const req = fakeReq({ 'X-Allye-Edge-Auth': SECRET_A, 'CF-Connecting-IP': PUBLIC_V4 });
    const next = run(req);
    expect(req.ip).toBe(PUBLIC_V4);
    expect(next).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('overrides req.ip with a public IPv6 when the secret matches', () => {
    const { run } = setup();
    const req = fakeReq({ 'X-Allye-Edge-Auth': SECRET_A, 'CF-Connecting-IP': PUBLIC_V6 });
    run(req);
    expect(req.ip).toBe(PUBLIC_V6);
  });

  it('accepts either value during a rotation', () => {
    const { run } = setup([SECRET_A, SECRET_B]);
    const first = fakeReq({ 'X-Allye-Edge-Auth': SECRET_A, 'CF-Connecting-IP': '1.1.1.1' });
    const second = fakeReq({ 'X-Allye-Edge-Auth': SECRET_B, 'CF-Connecting-IP': '1.1.1.1' });
    run(first);
    run(second);
    expect(first.ip).toBe('1.1.1.1');
    expect(second.ip).toBe('1.1.1.1');
  });

  it('uses an instance-level property over a prototype getter (D-14)', () => {
    class ExpressLikeReq {
      headers: Record<string, unknown> = { 'x-allye-edge-auth': SECRET_A, 'cf-connecting-ip': PUBLIC_V4 };
      rawHeaders = ['X-Allye-Edge-Auth', SECRET_A, 'CF-Connecting-IP', PUBLIC_V4];
      get ip(): string {
        return HOPS_IP;
      }
    }
    const { run } = setup();
    const req = new ExpressLikeReq();
    const other = new ExpressLikeReq();
    run(req as unknown as FakeReq);
    expect(req.ip).toBe(PUBLIC_V4);
    expect(Object.getOwnPropertyDescriptor(req, 'ip')).toMatchObject({ configurable: true, enumerable: true });
    expect(other.ip).toBe(HOPS_IP);
  });

  it.each([
    ['no secrets configured', [] as string[], { 'X-Allye-Edge-Auth': SECRET_A, 'CF-Connecting-IP': PUBLIC_V4 }],
    ['a missing edge header', [SECRET_A], { 'CF-Connecting-IP': PUBLIC_V4 }],
    ['a wrong secret of the same length', [SECRET_A], { 'X-Allye-Edge-Auth': SECRET_B, 'CF-Connecting-IP': PUBLIC_V4 }],
    ['a secret that is a prefix of the configured one', [SECRET_A], { 'X-Allye-Edge-Auth': SECRET_A.slice(0, 63), 'CF-Connecting-IP': PUBLIC_V4 }],
    ['a secret with an extra character', [SECRET_A], { 'X-Allye-Edge-Auth': `${SECRET_A}a`, 'CF-Connecting-IP': PUBLIC_V4 }],
    ['an empty edge header', [SECRET_A], { 'X-Allye-Edge-Auth': '', 'CF-Connecting-IP': PUBLIC_V4 }],
    ['a duplicated edge header with the right secret twice', [SECRET_A], { 'X-Allye-Edge-Auth': [SECRET_A, SECRET_A], 'CF-Connecting-IP': PUBLIC_V4 }],
    ['a duplicated edge header with one right secret', [SECRET_A], { 'X-Allye-Edge-Auth': [SECRET_B, SECRET_A], 'CF-Connecting-IP': PUBLIC_V4 }],
  ])('keeps the hops-resolved ip for %s', (_label, secrets, headers) => {
    const { run } = setup(secrets);
    const req = fakeReq(headers);
    const next = run(req);
    expect(req.ip).toBe(HOPS_IP);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing', undefined],
    ['a list', '8.8.4.4, 1.1.1.1'],
    ['a list with a private entry', '10.0.0.1, 8.8.4.4'],
    ['a zone id', 'fe80::1%eth0'],
    ['a public address with a zone id', '2001:4860:4860::8844%eth0'],
    ['loopback v4', '127.0.0.1'],
    ['loopback v6', '::1'],
    ['private 10/8', '10.1.2.3'],
    ['private 192.168/16', '192.168.1.1'],
    ['private 172.16/12', '172.16.0.1'],
    ['link-local v4', '169.254.1.1'],
    ['link-local v6', 'fe80::1'],
    ['ULA v6', 'fc00::1'],
    ['documentation 192.0.2.0/24', '192.0.2.10'],
    ['documentation 198.51.100.0/24', '198.51.100.7'],
    ['documentation 203.0.113.0/24', '203.0.113.9'],
    ['documentation 2001:db8::/32', '2001:db8::1'],
    ['documentation 2001:db8 uppercase long form', '2001:0DB8:0:0:0:0:0:1'],
    ['unspecified', '0.0.0.0'],
    ['carrier-grade NAT', '100.64.0.1'],
    ['multicast', '224.0.0.1'],
    ['an IPv4-mapped IPv6', '::ffff:8.8.4.4'],
    ['whitespace padded', ' 8.8.4.4'],
    ['a hostname', 'example.com'],
    ['garbage', 'not an ip'],
    ['empty', ''],
  ])('ignores CF-Connecting-IP and keeps req.ip when it is %s', (_label, cfIp) => {
    const { run, warn } = setup();
    const headers: Record<string, string> = { 'X-Allye-Edge-Auth': SECRET_A };
    if (cfIp !== undefined) headers['CF-Connecting-IP'] = cfIp;
    const req = fakeReq(headers);
    const next = run(req);
    expect(req.ip).toBe(HOPS_IP);
    expect(next).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('edge_cf_ip_invalid');
  });

  it('ignores a duplicated CF-Connecting-IP even if each copy is public', () => {
    const { run } = setup();
    const req = fakeReq({ 'X-Allye-Edge-Auth': SECRET_A, 'CF-Connecting-IP': [PUBLIC_V4, '1.1.1.1'] });
    run(req);
    expect(req.ip).toBe(HOPS_IP);
  });

  it('never overrides without the secret even for a valid public CF-Connecting-IP', () => {
    const { run } = setup();
    const req = fakeReq({ 'CF-Connecting-IP': PUBLIC_V4, 'cf-ray': 'abc' });
    run(req);
    expect(req.ip).toBe(HOPS_IP);
  });
});

describe('edge middleware: header removal (AC-03, BR-03)', () => {
  function expectClean(req: FakeReq): void {
    expect(req.headers[EDGE_AUTH_HEADER]).toBeUndefined();
    expect(Object.keys(req.headers)).not.toContain(EDGE_AUTH_HEADER);
    const names = req.rawHeaders.filter((_value, index) => index % 2 === 0).map((name) => name.toLowerCase());
    expect(names).not.toContain(EDGE_AUTH_HEADER);
    expect(req.rawHeaders.length % 2).toBe(0);
  }

  it.each([
    ['a valid secret', { 'X-Allye-Edge-Auth': SECRET_A, 'CF-Connecting-IP': PUBLIC_V4 }],
    ['a wrong secret', { 'X-Allye-Edge-Auth': SECRET_B }],
    ['an empty value', { 'X-Allye-Edge-Auth': '' }],
    ['a 10 KB value', { 'X-Allye-Edge-Auth': 'z'.repeat(10 * 1024) }],
    ['a non-ASCII value', { 'X-Allye-Edge-Auth': 'sécÿret' }],
    ['a duplicated header', { 'X-Allye-Edge-Auth': [SECRET_A, SECRET_B, 'zz'] }],
  ])('removes the header from headers and rawHeaders for %s', (_label, headers) => {
    const { run } = setup();
    const req = fakeReq(headers);
    run(req);
    expectClean(req);
  });

  it('removes every case variant and keeps all other pairs in order', () => {
    const { run } = setup();
    const req: FakeReq = {
      headers: { 'x-allye-edge-auth': `${SECRET_A}, ${SECRET_B}`, host: 'api.test', 'cf-ray': 'r' },
      rawHeaders: ['Host', 'api.test', 'X-Allye-Edge-Auth', SECRET_A, 'x-ALLYE-edge-AUTH', SECRET_B, 'CF-Ray', 'r', 'X-ALLYE-EDGE-AUTH', 'q'],
      ip: HOPS_IP,
    };
    run(req);
    expectClean(req);
    expect(req.rawHeaders).toEqual(['Host', 'api.test', 'CF-Ray', 'r']);
    expect(req.headers.host).toBe('api.test');
  });

  it('removes the header before any warn is emitted', () => {
    const seen: string[][] = [];
    const req = fakeReq({ 'X-Allye-Edge-Auth': SECRET_B, 'cf-ray': 'r' });
    const warn = jest.fn(() => seen.push([...req.rawHeaders]));
    const middleware = createEdgeProxyMiddleware({ secrets: [SECRET_A], warn, now: () => 1 });
    middleware(req as unknown as Request, {} as Response, jest.fn());
    expect(warn).toHaveBeenCalledWith('edge_secret_mismatch');
    expect(seen[0]).toEqual(['cf-ray', 'r']);
    expect(req.headers[EDGE_AUTH_HEADER]).toBeUndefined();
  });

  it('removes the header even when the warn function throws, and still calls next', () => {
    const req = fakeReq({ 'X-Allye-Edge-Auth': SECRET_B, 'cf-ray': 'r' });
    const next = jest.fn();
    const middleware = createEdgeProxyMiddleware({
      secrets: [SECRET_A],
      warn: () => {
        throw new Error('sink down');
      },
      now: () => 1,
    });
    expect(() => middleware(req as unknown as Request, {} as Response, next as unknown as NextFunction)).not.toThrow();
    expectClean(req);
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe('edge middleware: hostile input never throws (AC-16, NFR-01)', () => {
  it.each([
    ['an array value', { 'x-allye-edge-auth': [SECRET_A] }],
    ['a number value', { 'x-allye-edge-auth': 42 }],
    ['an object value', { 'x-allye-edge-auth': { toString: () => SECRET_A } }],
    ['a null value', { 'x-allye-edge-auth': null }],
    ['an array CF-Connecting-IP', { 'x-allye-edge-auth': SECRET_A, 'cf-connecting-ip': [PUBLIC_V4] }],
    ['an object CF-Connecting-IP', { 'x-allye-edge-auth': SECRET_A, 'cf-connecting-ip': { a: 1 } }],
    ['a 10 KB CF-Connecting-IP', { 'x-allye-edge-auth': SECRET_A, 'cf-connecting-ip': '1'.repeat(10 * 1024) }],
  ])('treats %s as absent and calls next', (_label, headers) => {
    const { run } = setup();
    const req: FakeReq = { headers: { ...headers }, rawHeaders: [], ip: HOPS_IP };
    let next: jest.Mock | undefined;
    expect(() => {
      next = run(req);
    }).not.toThrow();
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.ip).toBe(HOPS_IP);
    expect(req.headers[EDGE_AUTH_HEADER]).toBeUndefined();
  });

  it.each([
    ['a 10 KB value', 'y'.repeat(10 * 1024)],
    ['a wrong-length value', 'short'],
    ['a non-ASCII value of the right length', 'é'.repeat(64)],
    ['a value with control characters', `${SECRET_A.slice(0, 60)}\u0000\u0001\r\n`],
  ])('does not trust %s', (_label, value) => {
    const { run } = setup();
    const req = fakeReq({ 'X-Allye-Edge-Auth': value, 'CF-Connecting-IP': PUBLIC_V4 });
    const next = run(req);
    expect(req.ip).toBe(HOPS_IP);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('survives a request without headers or rawHeaders', () => {
    const { run } = setup();
    const req = {} as unknown as FakeReq;
    expect(() => run(req)).not.toThrow();
  });

  it('survives a request whose headers object throws on read', () => {
    const { run } = setup();
    const hostile = new Proxy({}, {
      get() {
        throw new Error('hostile');
      },
      has() {
        throw new Error('hostile');
      },
      deleteProperty() {
        throw new Error('hostile');
      },
    });
    const req = { headers: hostile, rawHeaders: [], ip: HOPS_IP } as unknown as FakeReq;
    let next: jest.Mock | undefined;
    expect(() => {
      next = run(req);
    }).not.toThrow();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('survives a frozen request that cannot take an ip override', () => {
    const { run } = setup();
    const req = Object.freeze(fakeReq({ 'X-Allye-Edge-Auth': SECRET_A, 'CF-Connecting-IP': PUBLIC_V4 }));
    let next: jest.Mock | undefined;
    expect(() => {
      next = run(req);
    }).not.toThrow();
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe('edge middleware: warns (AC-14, AC-15)', () => {
  it('edge_cf_ip_invalid at most once per 60 s, then again after the window', () => {
    const { run, warn, advance } = setup();
    const bad = () => fakeReq({ 'X-Allye-Edge-Auth': SECRET_A, 'CF-Connecting-IP': '10.0.0.1' });
    run(bad());
    run(bad());
    advance(EDGE_WARN_INTERVAL_MS - 1);
    run(bad());
    expect(warn).toHaveBeenCalledTimes(1);
    advance(1);
    run(bad());
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenNthCalledWith(2, 'edge_cf_ip_invalid');
  });

  it('edge_secret_mismatch for cf-ray alone, with a wrong secret', () => {
    const { run, warn } = setup();
    run(fakeReq({ 'X-Allye-Edge-Auth': SECRET_B, 'cf-ray': 'r' }));
    expect(warn).toHaveBeenCalledWith('edge_secret_mismatch');
  });

  it('edge_secret_mismatch for CF-Connecting-IP alone, with no edge header', () => {
    const { run, warn } = setup();
    run(fakeReq({ 'CF-Connecting-IP': PUBLIC_V4 }));
    expect(warn).toHaveBeenCalledWith('edge_secret_mismatch');
  });

  it('edge_secret_mismatch when no secret is configured', () => {
    const { run, warn } = setup([]);
    run(fakeReq({ 'cf-ray': 'r', 'CF-Connecting-IP': PUBLIC_V4 }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('edge_secret_mismatch');
  });

  it('edge_secret_mismatch at most once per 60 s', () => {
    const { run, warn, advance } = setup();
    run(fakeReq({ 'cf-ray': 'r' }));
    run(fakeReq({ 'cf-ray': 'r' }));
    advance(EDGE_WARN_INTERVAL_MS - 1);
    run(fakeReq({ 'cf-ray': 'r' }));
    expect(warn).toHaveBeenCalledTimes(1);
    advance(1);
    run(fakeReq({ 'cf-ray': 'r' }));
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('the two warns keep independent windows', () => {
    const { run, warn } = setup();
    run(fakeReq({ 'cf-ray': 'r' }));
    run(fakeReq({ 'X-Allye-Edge-Auth': SECRET_A }));
    expect(warn.mock.calls.map((call) => call[0])).toEqual(['edge_secret_mismatch', 'edge_cf_ip_invalid']);
  });

  it('does not warn for plain traffic with no proxy headers and no secret', () => {
    const { run, warn } = setup([]);
    run(fakeReq({ Host: 'api.test' }));
    run(fakeReq({}));
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not warn for a fully valid request', () => {
    const { run, warn } = setup();
    run(fakeReq({ 'X-Allye-Edge-Auth': SECRET_A, 'CF-Connecting-IP': PUBLIC_V4, 'cf-ray': 'r' }));
    expect(warn).not.toHaveBeenCalled();
  });

  it('rate-limit state is per middleware instance', () => {
    const first = setup();
    const second = setup();
    first.run(fakeReq({ 'cf-ray': 'r' }));
    second.run(fakeReq({ 'cf-ray': 'r' }));
    expect(first.warn).toHaveBeenCalledTimes(1);
    expect(second.warn).toHaveBeenCalledTimes(1);
  });

  it('the warn payload never carries a header value or a secret', () => {
    const { run, warn, advance } = setup([SECRET_A, SECRET_B]);
    const hostile = '203.0.113.99-canary-ip';
    run(fakeReq({ 'X-Allye-Edge-Auth': SECRET_A, 'CF-Connecting-IP': hostile }));
    advance(EDGE_WARN_INTERVAL_MS);
    run(fakeReq({ 'X-Allye-Edge-Auth': 'w'.repeat(64), 'CF-Connecting-IP': PUBLIC_V4, 'cf-ray': 'ray-canary' }));
    const dump = JSON.stringify(warn.mock.calls);
    expect(warn).toHaveBeenCalledTimes(2);
    for (const forbidden of [SECRET_A, SECRET_B, 'w'.repeat(64), hostile, PUBLIC_V4, 'ray-canary']) {
      expect(dump).not.toContain(forbidden);
    }
    expect(warn.mock.calls.every((call) => call.length === 1)).toBe(true);
  });
});

describe('edge middleware: wiring over real HTTP', () => {
  let server: http.Server;
  let port: number;
  const warn = jest.fn();

  beforeAll(async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(createEdgeProxyMiddleware({ secrets: [SECRET_A], warn }));
    app.get('/probe', (req, res) => {
      res.json({ ip: req.ip, header: req.headers[EDGE_AUTH_HEADER] ?? null, raw: req.rawHeaders.map((v) => v.toLowerCase()) });
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function get(headers: http.OutgoingHttpHeaders): Promise<{ status: number; body: { ip: string; header: unknown; raw: string[] } }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/probe', headers }, (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('trusts the valid secret and strips the header from rawHeaders', async () => {
    const res = await get({ 'X-Forwarded-For': '198.51.100.250, 172.71.1.1', 'X-Allye-Edge-Auth': SECRET_A, 'CF-Connecting-IP': PUBLIC_V4 });
    expect(res.status).toBe(200);
    expect(res.body.ip).toBe(PUBLIC_V4);
    expect(res.body.header).toBeNull();
    expect(res.body.raw).not.toContain('x-allye-edge-auth');
    expect(res.body.raw).not.toContain(SECRET_A);
  });

  it('keeps the hops-resolved address without the secret', async () => {
    const res = await get({ 'X-Forwarded-For': '198.51.100.250, 172.71.1.1', 'CF-Connecting-IP': PUBLIC_V4 });
    expect(res.body.ip).toBe('172.71.1.1');
  });

  it('treats a duplicated edge header as untrusted and removes both copies', async () => {
    const res = await get({ 'X-Forwarded-For': '172.71.1.1', 'X-Allye-Edge-Auth': [SECRET_A, SECRET_A], 'CF-Connecting-IP': PUBLIC_V4 });
    expect(res.status).toBe(200);
    expect(res.body.ip).toBe('172.71.1.1');
    expect(res.body.raw).not.toContain('x-allye-edge-auth');
    expect(res.body.raw).not.toContain(SECRET_A);
  });

  it('answers 200 for a 10 KB edge header and a non-ASCII one', async () => {
    const big = await get({ 'X-Forwarded-For': '172.71.1.1', 'X-Allye-Edge-Auth': 'x'.repeat(10 * 1024), 'CF-Connecting-IP': PUBLIC_V4 });
    const latin = await get({ 'X-Forwarded-For': '172.71.1.1', 'X-Allye-Edge-Auth': 'é'.repeat(64), 'CF-Connecting-IP': PUBLIC_V4 });
    expect(big.status).toBe(200);
    expect(big.body.ip).toBe('172.71.1.1');
    expect(latin.status).toBe(200);
    expect(latin.body.ip).toBe('172.71.1.1');
  });
});

describe('edgeProxyStartupWarning (AC-17)', () => {
  it('is null when no secret is configured, whatever the hops', () => {
    expect(edgeProxyStartupWarning([], 0)).toBeNull();
    expect(edgeProxyStartupWarning([], 2)).toBeNull();
  });

  it('is null with a secret and exactly one hop', () => {
    expect(edgeProxyStartupWarning([SECRET_A], 1)).toBeNull();
  });

  it.each([0, 2, 3])('names both settings and no value with a secret and %j hops', (hops) => {
    const message = edgeProxyStartupWarning([SECRET_A, SECRET_B], hops);
    expect(message).toEqual(expect.any(String));
    expect(message).toContain('EDGE_PROXY_SECRET');
    expect(message).toContain('TRUST_PROXY_HOPS');
    expect(message).not.toContain(SECRET_A);
    expect(message).not.toContain(SECRET_B);
  });
});
