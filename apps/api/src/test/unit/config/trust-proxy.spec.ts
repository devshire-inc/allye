import { Controller, Get, INestApplication, Req } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { applyTrustProxy, parseTrustProxyHops } from '../../../config/trust-proxy.js';

/** ALY-192 D-11 / AC-18 / AC-28: TRUST_PROXY_HOPS is a hop count, never `true` and never an address list. */
@Controller('whoami')
class WhoAmIController {
  @Get()
  whoami(@Req() req: { ip?: string }) {
    return { ip: req.ip };
  }
}

describe('parseTrustProxyHops (AC-28)', () => {
  it.each([
    [undefined, 0],
    ['', 0],
    ['  ', 0],
    ['0', 0],
    ['1', 1],
    ['2', 2],
    [' 2 ', 2],
    ['10', 10],
  ])('%j -> %j', (raw, hops) => {
    expect(parseTrustProxyHops(raw)).toBe(hops);
  });

  it.each(['-1', '1.5', '2e0', 'true', 'false', 'loopback', '10.0.0.1', '1,2', '0x2', 'Infinity', '99999999999999999999'])(
    '%j refuses start with an error naming TRUST_PROXY_HOPS, never the value',
    (raw) => {
      let error: unknown;
      try {
        parseTrustProxyHops(raw);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain('TRUST_PROXY_HOPS');
      expect(message).not.toContain(raw);
    },
  );

  it('an invalid TRUST_PROXY_HOPS stops the environment import', () => {
    const previous = process.env.TRUST_PROXY_HOPS;
    process.env.TRUST_PROXY_HOPS = 'loopback';
    try {
      jest.isolateModules(() => {
        expect(() => require('../../../config/environments.js')).toThrow(/TRUST_PROXY_HOPS/);
      });
    } finally {
      if (previous === undefined) delete process.env.TRUST_PROXY_HOPS;
      else process.env.TRUST_PROXY_HOPS = previous;
    }
  });

  it('a valid TRUST_PROXY_HOPS is exposed as a number on env', () => {
    const previous = process.env.TRUST_PROXY_HOPS;
    process.env.TRUST_PROXY_HOPS = '2';
    try {
      jest.isolateModules(() => {
        expect(require('../../../config/environments.js').env.TRUST_PROXY_HOPS).toBe(2);
      });
    } finally {
      if (previous === undefined) delete process.env.TRUST_PROXY_HOPS;
      else process.env.TRUST_PROXY_HOPS = previous;
    }
  });
});

describe('applyTrustProxy (AC-18)', () => {
  const apps: INestApplication[] = [];

  async function appWithHops(hops: number): Promise<INestApplication> {
    const moduleRef = await Test.createTestingModule({ controllers: [WhoAmIController] }).compile();
    const nest = moduleRef.createNestApplication<NestExpressApplication>();
    applyTrustProxy(nest, hops);
    await nest.init();
    apps.push(nest);
    return nest;
  }

  afterAll(async () => {
    for (const app of apps) await app.close();
  });

  const SPOOFED_CHAIN = '198.51.100.7, 203.0.113.10, 192.0.2.20';

  it.each([
    [0, '::ffff:127.0.0.1'],
    [1, '192.0.2.20'],
    [2, '203.0.113.10'],
  ])('%j hops resolve req.ip that many hops from the right', async (hops, ip) => {
    const app = await appWithHops(hops);

    const res = await request(app.getHttpServer()).get('/whoami').set('X-Forwarded-For', SPOOFED_CHAIN);

    expect(res.body.ip).toBe(ip);
    expect(res.body.ip).not.toBe('198.51.100.7');
  });

  it('sets the numeric hop count, never true', async () => {
    const app = await appWithHops(2);
    const express = app.getHttpAdapter().getInstance();

    expect(express.get('trust proxy')).toBe(2);
  });
});

describe('trust-proxy documentation (ALY-200 D-04)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../../config/trust-proxy.ts'), 'utf8') as string;

  it('no longer claims that two hops are needed behind Cloudflare', () => {
    expect(source).not.toMatch(/2 behind Cloudflare/);
    expect(source).toContain('EDGE_PROXY_SECRET');
  });
});
