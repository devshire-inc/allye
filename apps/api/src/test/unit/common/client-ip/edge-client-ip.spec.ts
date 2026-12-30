/**
 * ALY-200.2: one harness proves that the throttler key, the audit IP, the OAuth DCR limiter and the client-IP
 * context (terms, waitlist, gate, Supabase sb-forwarded-for) all see the same address (AC-01, AC-02, AC-13, AC-16).
 *
 * The app mounts, in main.ts order: trust proxy (1 hop) -> edge-secret middleware -> client-IP store -> DCR limits
 * on the Express instance -> Nest with UserThrottlerGuard and AuditInterceptor. Fake secrets only. The probe
 * reads req.ip, getClientIp(), the value withForwardedIp() would send as sb-forwarded-for, and whether the edge
 * header is still visible in req.headers or req.rawHeaders (headersDistinct is not read on purpose).
 */
import { Controller, Get, INestApplication, Req } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Throttle, ThrottlerModule } from '@nestjs/throttler';
import type { Request } from 'express';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { JwtService } from '../../../../access/jwt/jwt.service.js';
import { getClientIp } from '../../../../common/client-ip/client-ip.context.js';
import { createClientIpMiddleware } from '../../../../common/client-ip/client-ip.middleware.js';
import { SB_FORWARDED_FOR, withForwardedIp } from '../../../../common/client-ip/with-forwarded-ip.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { UserThrottlerGuard } from '../../../../common/security/user-throttler.guard.js';
import {
  EDGE_AUTH_HEADER,
  EDGE_CLIENT_IP_HEADER,
  EDGE_WARN_INTERVAL_MS,
  createEdgeProxyMiddleware,
  type EdgeProxyWarnEvent,
} from '../../../../config/edge-proxy.js';
import { applyTrustProxy } from '../../../../config/trust-proxy.js';
import { AuditService } from '../../../../modules/audit/audit.service.js';
import { Auditable } from '../../../../modules/audit/decorators/auditable.decorator.js';
import { AuditInterceptor } from '../../../../modules/audit/interceptors/audit.interceptor.js';
import { AuditAction, AuditEntity } from '../../../../modules/audit/types/audit.types.js';
import { DCR_REGISTER_PATH, mountDcrLimits } from '../../../../modules/oauth/oauth-dcr-limits.middleware.js';

// Throwaway fake secrets: never real ones.
const SECRET_A = `fake-edge-secret-a-${'a'.repeat(44)}`;
const SECRET_B = `fake-edge-secret-b-${'b'.repeat(44)}`;
const FORGED = `fake-edge-secret-x-${'x'.repeat(44)}`;
const LIMIT = 2;
const DCR_LIMIT = 2;

/** Public addresses outside the documentation ranges (never 203.0.113.N here: the edge refuses it). */
const HOPS_IP = '8.8.4.4';
const EDGE_IP = '1.1.1.1';
const EDGE_IP_2 = '9.9.9.9';
const EDGE_V6 = '2606:4700:4700::1111';

@Controller('edge')
class EdgeProbeController {
  @Get('probe')
  @Auditable({ action: AuditAction.LOGIN, entity: AuditEntity.USER, description: 'edge client ip probe' })
  async probe(@Req() req: Request) {
    // Read after an await: the store must survive it (AC-13).
    await new Promise((resolve) => setTimeout(resolve, 1));
    let forwarded: string | null = null;
    const capture: typeof fetch = async (_input, init) => {
      forwarded = new Headers(init?.headers).get(SB_FORWARDED_FOR);
      return new Response('ok');
    };
    await withForwardedIp(capture)('https://supabase.test/auth/v1/user', {
      headers: { [SB_FORWARDED_FOR]: '6.6.6.6' },
    });
    return {
      ip: req.ip,
      clientIp: getClientIp() ?? null,
      forwarded,
      edgeInHeaders: EDGE_AUTH_HEADER in req.headers,
      edgeInRaw: req.rawHeaders.some((entry) => entry.toLowerCase() === EDGE_AUTH_HEADER),
    };
  }

  @Get('limited')
  @Throttle({ default: { limit: LIMIT, ttl: 60_000 } })
  limited(@Req() req: Request) {
    return { ip: req.ip };
  }
}

interface Harness {
  readonly nest: INestApplication;
  readonly baseUrl: string;
  readonly port: number;
  readonly audit: jest.Mock;
  readonly warn: jest.Mock;
}

let clock = 0;
const harnesses: Harness[] = [];

async function buildHarness(secrets: readonly string[]): Promise<Harness> {
  const audit = jest.fn().mockResolvedValue(undefined);
  const warn = jest.fn<void, [EdgeProxyWarnEvent]>();
  const moduleRef = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }])],
    controllers: [EdgeProbeController],
    providers: [
      { provide: APP_GUARD, useClass: UserThrottlerGuard },
      { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
      { provide: AuditService, useValue: { createAuditLog: audit } },
      { provide: JwtService, useValue: { verifyBearer: jest.fn().mockRejectedValue(new Error('no bearer here')) } },
    ],
  }).compile();
  const nest = moduleRef.createNestApplication<NestExpressApplication>();
  applyTrustProxy(nest, 1);
  // Every emit passes the 60 s warn window, so warn events are deterministic without wall-clock waits.
  nest.use(createEdgeProxyMiddleware({ secrets, warn, now: () => (clock += EDGE_WARN_INTERVAL_MS + 1) }));
  nest.use(createClientIpMiddleware());
  const express = nest.getHttpAdapter().getInstance();
  mountDcrLimits(express, {
    limits: { maxPerHourPerIp: DCR_LIMIT, maxBodyBytes: 10_240 },
    isProduction: false,
    trustProxyHops: 1,
  });
  express.post(DCR_REGISTER_PATH, (req: Request, res: any) =>
    res.status(201).json({ ip: req.ip }),
  );
  await nest.listen(0, '127.0.0.1');
  const port = (nest.getHttpServer().address() as AddressInfo).port;
  const harness = { nest, baseUrl: `http://127.0.0.1:${port}`, port, audit, warn };
  harnesses.push(harness);
  return harness;
}

/** Sends a GET with an exact list of raw header pairs (supertest cannot send a duplicated header). */
function rawGet(port: number, path: string, pairs: readonly string[]): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'GET', headers: [`Host`, `127.0.0.1:${port}`, ...pairs] as any },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: any = text;
          try {
            body = JSON.parse(text);
          } catch {
            // keep the text
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

type Probe = { ip: string; clientIp: string | null; forwarded: string | null; edgeInHeaders: boolean; edgeInRaw: boolean };

describe('ALY-200.2: edge client IP across the throttler, audit, DCR limiter and client-IP context', () => {
  let configured: Harness;
  let unset: Harness;
  let freshCounter = 0;
  let spies: jest.SpyInstance[];

  /** A fresh public address per call, so buckets never leak between tests. */
  const fresh = (prefix: string) => {
    freshCounter += 1;
    return `${prefix}.${(freshCounter >> 8) & 255}.${freshCounter & 255}.9`;
  };

  beforeAll(async () => {
    spies = (['logInfo', 'logDebug', 'logError', 'logWarn'] as const).map((method) =>
      jest.spyOn(LoggerService, method).mockImplementation(() => undefined),
    );
    configured = await buildHarness([SECRET_A, SECRET_B]);
    unset = await buildHarness([]);
  });

  afterAll(async () => {
    for (const harness of harnesses) await harness.nest.close();
    for (const spy of spies) spy.mockRestore();
  });

  beforeEach(() => {
    for (const harness of harnesses) {
      harness.audit.mockClear();
      harness.warn.mockClear();
    }
  });

  const get = (harness: Harness, headers: Record<string, string>, path = '/edge/probe') => {
    let call = request(harness.baseUrl).get(path);
    for (const [name, value] of Object.entries(headers)) call = call.set(name, value);
    return call;
  };

  /** Every AC-13 / AC-16 invariant for one probe response: all readers agree on `expected`, no edge header leaks. */
  async function expectAllReadersAgree(harness: Harness, res: { status: number; body: Probe }, expected: string) {
    expect(res.status).toBe(200);
    expect(res.body.ip).toBe(expected);
    expect(res.body.clientIp).toBe(res.body.ip);
    expect(res.body.forwarded).toBe(res.body.ip);
    expect(res.body.edgeInHeaders).toBe(false);
    expect(res.body.edgeInRaw).toBe(false);
    expect(harness.audit).toHaveBeenCalledTimes(1);
    expect(harness.audit.mock.calls[0][0].ip_address).toBe(res.body.ip);
    expect(JSON.stringify(harness.warn.mock.calls)).not.toMatch(/fake-edge-secret/);
  }

  describe('AC-01: a valid secret and one valid public CF-Connecting-IP', () => {
    it.each([
      ['public IPv4 with the first secret', SECRET_A, EDGE_IP],
      ['public IPv6', SECRET_A, EDGE_V6],
      ['the second (rotation) secret', SECRET_B, EDGE_IP_2],
    ])('%s becomes req.ip, the client-IP context, sb-forwarded-for and the audit IP', async (_label, secret, edgeIp) => {
      const res = await get(configured, {
        [EDGE_AUTH_HEADER]: secret,
        [EDGE_CLIENT_IP_HEADER]: edgeIp,
        'X-Forwarded-For': `6.6.6.6, ${HOPS_IP}`,
        [SB_FORWARDED_FOR]: '7.7.7.7',
      });

      await expectAllReadersAgree(configured, res as any, edgeIp);
      expect(configured.warn).not.toHaveBeenCalled();
    });

    it('a client-supplied sb-forwarded-for never wins over the resolved address', async () => {
      const res = await get(configured, { [SB_FORWARDED_FOR]: '7.7.7.7', 'X-Forwarded-For': HOPS_IP });

      await expectAllReadersAgree(configured, res as any, HOPS_IP);
    });
  });

  describe('AC-02 / AC-13: the hops-resolved address wins', () => {
    it.each([
      ['a forged secret', { [EDGE_AUTH_HEADER]: FORGED, [EDGE_CLIENT_IP_HEADER]: EDGE_IP }],
      ['a forged secret with a Cloudflare ray', { [EDGE_AUTH_HEADER]: FORGED, [EDGE_CLIENT_IP_HEADER]: EDGE_IP, 'CF-Ray': 'abc-GRU' }],
      ['a secret that is only a prefix of a real one', { [EDGE_AUTH_HEADER]: SECRET_A.slice(0, 40), [EDGE_CLIENT_IP_HEADER]: EDGE_IP }],
      ['a real secret in upper case', { [EDGE_AUTH_HEADER]: SECRET_A.toUpperCase(), [EDGE_CLIENT_IP_HEADER]: EDGE_IP }],
      ['a missing secret header', { [EDGE_CLIENT_IP_HEADER]: EDGE_IP }],
      ['no edge headers at all', {}],
      ['a valid secret and no CF-Connecting-IP', { [EDGE_AUTH_HEADER]: SECRET_A }],
    ])('%s', async (_label, headers) => {
      const res = await get(configured, { ...headers, 'X-Forwarded-For': `6.6.6.6, ${HOPS_IP}` });

      await expectAllReadersAgree(configured, res as any, HOPS_IP);
    });

    it('a configured-looking secret is ignored when EDGE_PROXY_SECRET is unset', async () => {
      const res = await get(unset, {
        [EDGE_AUTH_HEADER]: SECRET_A,
        [EDGE_CLIENT_IP_HEADER]: EDGE_IP,
        'X-Forwarded-For': HOPS_IP,
      });

      await expectAllReadersAgree(unset, res as any, HOPS_IP);
    });

    it('reports a mismatch event only by name when a proxied request has a forged secret', async () => {
      await get(configured, { [EDGE_AUTH_HEADER]: FORGED, [EDGE_CLIENT_IP_HEADER]: EDGE_IP, 'X-Forwarded-For': HOPS_IP });

      expect(configured.warn.mock.calls).toEqual([['edge_secret_mismatch']]);
    });
  });

  describe('AC-02: hostile CF-Connecting-IP with a valid secret', () => {
    it.each([
      ['a list', '1.1.1.1, 9.9.9.9'],
      ['a list with a space only', '1.1.1.1 9.9.9.9'],
      ['a zone id on a link-local address', 'fe80::1%eth0'],
      ['a zone id on a public IPv6 address', `${EDGE_V6}%eth0`],
      ['a private address (10/8)', '10.0.0.5'],
      ['a private address (192.168/16)', '192.168.1.10'],
      ['a loopback IPv4 address', '127.0.0.1'],
      ['a loopback IPv6 address', '::1'],
      ['a link-local IPv4 address', '169.254.1.1'],
      ['a documentation address (TEST-NET-3)', '203.0.113.7'],
      ['a documentation address (TEST-NET-2)', '198.51.100.9'],
      ['a documentation IPv6 address', '2001:db8::1'],
      ['an IPv4-mapped IPv6 address', '::ffff:8.8.8.8'],
      ['a hostname', 'example.com'],
      ['an address with a port', '1.1.1.1:443'],
      ['an address with an inner tab', '1.1.1.\t1'],
      ['a zero-padded address', '01.1.1.1'],
      ['an empty value', ''],
      ['a 10 KB value', '1'.repeat(10 * 1024)],
    ])('%s is ignored', async (_label, hostile) => {
      const res = await get(configured, {
        [EDGE_AUTH_HEADER]: SECRET_A,
        [EDGE_CLIENT_IP_HEADER]: hostile,
        'X-Forwarded-For': HOPS_IP,
      });

      await expectAllReadersAgree(configured, res as any, HOPS_IP);
    });

    it('two CF-Connecting-IP headers are ignored even when both are valid', async () => {
      const res = await rawGet(configured.port, '/edge/probe', [
        EDGE_AUTH_HEADER, SECRET_A,
        'CF-Connecting-IP', EDGE_IP,
        'CF-Connecting-IP', EDGE_IP_2,
        'X-Forwarded-For', HOPS_IP,
      ]);

      await expectAllReadersAgree(configured, res, HOPS_IP);
    });
  });

  describe('AC-16: a hostile edge header is processed as absent, never a 500', () => {
    const withCf = (pairs: string[]) => [...pairs, 'CF-Connecting-IP', EDGE_IP, 'X-Forwarded-For', HOPS_IP];

    it.each([
      ['empty', [EDGE_AUTH_HEADER, '']],
      ['of the wrong length (short)', [EDGE_AUTH_HEADER, 'abc']],
      ['of the wrong length (secret plus one character)', [EDGE_AUTH_HEADER, `${SECRET_A}z`]],
      ['10 KB long', [EDGE_AUTH_HEADER, 'k'.repeat(10 * 1024)]],
      ['10 KB long and starting with a real secret', [EDGE_AUTH_HEADER, SECRET_A + 'k'.repeat(10 * 1024)]],
      ['non-ASCII', [EDGE_AUTH_HEADER, `${SECRET_A.slice(0, 40)}éé`]],
      ['only non-ASCII', [EDGE_AUTH_HEADER, 'ééé']],
      ['with an inner space', [EDGE_AUTH_HEADER, `${SECRET_A.slice(0, 30)} ${SECRET_A.slice(31)}`]],
      ['duplicated with two equal valid secrets', [EDGE_AUTH_HEADER, SECRET_A, EDGE_AUTH_HEADER, SECRET_A]],
      ['duplicated with a valid and a forged secret', [EDGE_AUTH_HEADER, SECRET_A, EDGE_AUTH_HEADER, FORGED]],
      ['duplicated with a forged and a valid secret', [EDGE_AUTH_HEADER, FORGED, EDGE_AUTH_HEADER, SECRET_B]],
      ['duplicated with different case names', [EDGE_AUTH_HEADER, SECRET_A, 'X-ALLYE-EDGE-AUTH', SECRET_A]],
    ])('an edge header that is %s', async (_label, pairs) => {
      const res = await rawGet(configured.port, '/edge/probe', withCf(pairs));

      expect(res.status).not.toBe(500);
      await expectAllReadersAgree(configured, res, HOPS_IP);
    });

    it('an edge header in mixed case with a valid secret is still recognised and removed', async () => {
      const res = await rawGet(configured.port, '/edge/probe', withCf(['X-Allye-Edge-Auth', SECRET_A]));

      await expectAllReadersAgree(configured, res, EDGE_IP);
    });
  });

  describe('AC-01 / AC-02: the throttler key', () => {
    const limited = (harness: Harness, headers: Record<string, string>) => get(harness, headers, '/edge/limited');
    const statuses = async (count: number, send: () => PromiseLike<{ status: number }>) => {
      const result: number[] = [];
      for (let i = 0; i < count; i += 1) result.push((await send()).status);
      return result;
    };

    it('distinct valid CF addresses behind one shared hops address get separate buckets', async () => {
      const shared = fresh('45');
      const a = fresh('104');
      const b = fresh('104');
      const call = (cf: string) => () =>
        limited(configured, { [EDGE_AUTH_HEADER]: SECRET_A, [EDGE_CLIENT_IP_HEADER]: cf, 'X-Forwarded-For': shared });

      expect(await statuses(LIMIT + 1, call(a))).toEqual([200, 200, 429]);
      expect(await statuses(LIMIT, call(b))).toEqual([200, 200]);
    });

    it('the same valid CF address shares one bucket across different hops addresses', async () => {
      const cf = fresh('104');
      const call = () =>
        limited(configured, { [EDGE_AUTH_HEADER]: SECRET_B, [EDGE_CLIENT_IP_HEADER]: cf, 'X-Forwarded-For': fresh('45') });

      expect(await statuses(LIMIT + 1, call)).toEqual([200, 200, 429]);
    });

    it('a forged secret keeps the hops-resolved bucket, whatever CF-Connecting-IP says', async () => {
      const shared = fresh('45');
      const call = () =>
        limited(configured, { [EDGE_AUTH_HEADER]: FORGED, [EDGE_CLIENT_IP_HEADER]: fresh('104'), 'X-Forwarded-For': shared });

      expect(await statuses(LIMIT + 1, call)).toEqual([200, 200, 429]);
      expect((await limited(configured, { 'X-Forwarded-For': fresh('45') })).status).toBe(200);
    });

    it('valid, forged and plain requests from one hops address share the hops bucket only when not valid', async () => {
      const shared = fresh('45');
      const plain = () => limited(configured, { 'X-Forwarded-For': shared });
      const forged = () =>
        limited(configured, { [EDGE_AUTH_HEADER]: FORGED, [EDGE_CLIENT_IP_HEADER]: fresh('104'), 'X-Forwarded-For': shared });
      const valid = () =>
        limited(configured, { [EDGE_AUTH_HEADER]: SECRET_A, [EDGE_CLIENT_IP_HEADER]: fresh('104'), 'X-Forwarded-For': shared });

      expect((await plain()).status).toBe(200);
      expect((await forged()).status).toBe(200);
      expect((await plain()).status).toBe(429);
      expect((await valid()).status).toBe(200);
    });

    it('keys valid IPv6 CF clients by their /64', async () => {
      const shared = fresh('45');
      const call = (cf: string) => () =>
        limited(configured, { [EDGE_AUTH_HEADER]: SECRET_A, [EDGE_CLIENT_IP_HEADER]: cf, 'X-Forwarded-For': shared });

      expect(await statuses(LIMIT, call('2606:4700:4700::1111'))).toEqual([200, 200]);
      expect(await statuses(1, call('2606:4700:4700::2222'))).toEqual([429]);
      expect(await statuses(1, call('2001:4860:4860::8844'))).toEqual([200]);
    });

    it('an unset secret leaves the hops-resolved bucket even with a well-formed header pair', async () => {
      const shared = fresh('45');
      const call = () =>
        limited(unset, { [EDGE_AUTH_HEADER]: SECRET_A, [EDGE_CLIENT_IP_HEADER]: fresh('104'), 'X-Forwarded-For': shared });

      expect(await statuses(LIMIT + 1, call)).toEqual([200, 200, 429]);
    });
  });

  describe('AC-01 / AC-02: the OAuth DCR limiter', () => {
    const register = (harness: Harness, headers: Record<string, string>) => {
      let call = request(harness.baseUrl).post(DCR_REGISTER_PATH).send({});
      for (const [name, value] of Object.entries(headers)) call = call.set(name, value);
      return call;
    };
    const statuses = async (count: number, send: () => PromiseLike<{ status: number }>) => {
      const result: number[] = [];
      for (let i = 0; i < count; i += 1) result.push((await send()).status);
      return result;
    };

    // The limiter buffers the body and calls next() from a stream event, outside the client-IP store; the DCR
    // route is not a client-IP context reader, so only req.ip (the limiter's key) is asserted here.
    it('reaches the provider side with the edge address as req.ip', async () => {
      const cf = fresh('104');
      const res = await register(configured, { [EDGE_AUTH_HEADER]: SECRET_A, [EDGE_CLIENT_IP_HEADER]: cf, 'X-Forwarded-For': HOPS_IP });

      expect(res.status).toBe(201);
      expect(res.body.ip).toBe(cf);
    });

    it('two clients with different valid CF addresses behind one hops address get separate buckets', async () => {
      const shared = fresh('45');
      const call = (cf: string) => () =>
        register(configured, { [EDGE_AUTH_HEADER]: SECRET_A, [EDGE_CLIENT_IP_HEADER]: cf, 'X-Forwarded-For': shared });
      const a = fresh('104');

      expect(await statuses(DCR_LIMIT + 1, call(a))).toEqual([201, 201, 429]);
      expect(await statuses(DCR_LIMIT, call(fresh('104')))).toEqual([201, 201]);
    });

    it('forged requests that share a hops address share the hops-resolved bucket', async () => {
      const shared = fresh('45');
      const call = () =>
        register(configured, { [EDGE_AUTH_HEADER]: FORGED, [EDGE_CLIENT_IP_HEADER]: fresh('104'), 'X-Forwarded-For': shared });

      expect(await statuses(DCR_LIMIT + 1, call)).toEqual([201, 201, 429]);
    });

    it('a valid client is not throttled by forged traffic from the same hops address', async () => {
      const shared = fresh('45');
      const forged = () =>
        register(configured, { [EDGE_AUTH_HEADER]: FORGED, [EDGE_CLIENT_IP_HEADER]: fresh('104'), 'X-Forwarded-For': shared });
      await statuses(DCR_LIMIT + 1, forged);

      const res = await register(configured, {
        [EDGE_AUTH_HEADER]: SECRET_A,
        [EDGE_CLIENT_IP_HEADER]: fresh('104'),
        'X-Forwarded-For': shared,
      });
      expect(res.status).toBe(201);
    });
  });

  describe('AC-02: warn events never carry a value', () => {
    it('a valid secret with a hostile CF-Connecting-IP reports edge_cf_ip_invalid by name', async () => {
      await get(configured, { [EDGE_AUTH_HEADER]: SECRET_A, [EDGE_CLIENT_IP_HEADER]: '10.0.0.1', 'X-Forwarded-For': HOPS_IP });

      expect(configured.warn.mock.calls).toEqual([['edge_cf_ip_invalid']]);
    });
  });

  it('concurrent valid and forged requests keep their own addresses', async () => {
    const mix = [
      { secret: SECRET_A, cf: EDGE_IP, expected: EDGE_IP, hops: '8.8.4.4' },
      { secret: FORGED, cf: EDGE_IP, expected: '8.8.8.8', hops: '8.8.8.8' },
      { secret: SECRET_B, cf: EDGE_V6, expected: EDGE_V6, hops: '9.9.9.9' },
      { secret: FORGED, cf: EDGE_V6, expected: '208.67.222.222', hops: '208.67.222.222' },
    ];
    const results = await Promise.all(
      mix.map(({ secret, cf, hops }) =>
        get(configured, { [EDGE_AUTH_HEADER]: secret, [EDGE_CLIENT_IP_HEADER]: cf, 'X-Forwarded-For': hops }),
      ),
    );

    expect(results.map((res) => [res.body.ip, res.body.clientIp, res.body.forwarded])).toEqual(
      mix.map(({ expected }) => [expected, expected, expected]),
    );
  });

  it('the audit service receives the auditable action of the probe', async () => {
    await get(configured, { 'X-Forwarded-For': HOPS_IP });

    expect(configured.audit).toHaveBeenCalledTimes(1);
    expect(configured.audit.mock.calls[0][0]).toMatchObject({ action: AuditAction.LOGIN, entity: AuditEntity.USER });
  });
});
