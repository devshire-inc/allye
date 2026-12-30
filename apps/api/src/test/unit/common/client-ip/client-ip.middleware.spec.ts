import { Controller, Get, INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { createClientIpMiddleware } from '../../../../common/client-ip/client-ip.middleware.js';
import { getClientIp, runWithClientIp } from '../../../../common/client-ip/client-ip.context.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { EDGE_AUTH_HEADER, EDGE_CLIENT_IP_HEADER, createEdgeProxyMiddleware } from '../../../../config/edge-proxy.js';
import { applyTrustProxy } from '../../../../config/trust-proxy.js';

@Controller('seen')
class SeenController {
  @Get()
  async seen() {
    const before = getClientIp();
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { reqIpSeen: before, after: getClientIp() };
  }
}

describe('client IP context and middleware (ALY-226.1)', () => {
  const apps: INestApplication[] = [];
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
  });
  afterEach(() => warn.mockRestore());
  afterAll(async () => {
    for (const app of apps) await app.close();
  });

  async function appWith(hops: number, before?: (req: Request, res: Response, next: NextFunction) => void) {
    const moduleRef = await Test.createTestingModule({ controllers: [SeenController] }).compile();
    const nest = moduleRef.createNestApplication<NestExpressApplication>();
    applyTrustProxy(nest, hops);
    if (before) nest.use(before);
    nest.use(createClientIpMiddleware());
    await nest.init();
    apps.push(nest);
    return nest;
  }

  it('AC-02: outside a request there is no client IP', () => {
    expect(getClientIp()).toBeUndefined();
  });

  it('getClientIp returns the stored ip inside runWithClientIp and nothing after', () => {
    runWithClientIp('8.8.8.8', () => expect(getClientIp()).toBe('8.8.8.8'));
    expect(getClientIp()).toBeUndefined();
  });

  it('AC-01: a handler reads exactly the trust-proxy req.ip, also after an await', async () => {
    const app = await appWith(1);
    const res = await request(app.getHttpServer()).get('/seen').set('X-Forwarded-For', '8.8.4.4');
    expect(res.body).toEqual({ reqIpSeen: '8.8.4.4', after: '8.8.4.4' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('AC-03: forged sb-forwarded-for / x-forwarded-for are ignored with 0 hops (peer is loopback, so undefined)', async () => {
    const app = await appWith(0);
    const res = await request(app.getHttpServer())
      .get('/seen')
      .set('sb-forwarded-for', '8.8.8.8')
      .set('X-Forwarded-For', '1.1.1.1');
    expect(res.body.reqIpSeen).toBeUndefined();
  });

  it('AC-03: with 1 hop the forged left-most entries lose to the proxy-appended one', async () => {
    const app = await appWith(1);
    const res = await request(app.getHttpServer())
      .get('/seen')
      .set('sb-forwarded-for', '9.9.9.9')
      .set('X-Forwarded-For', '1.1.1.1, 8.8.4.4');
    expect(res.body.reqIpSeen).toBe('8.8.4.4');
  });

  it('AC-07: a forged CF-Connecting-IP is never read; the trust-proxy req.ip is used', async () => {
    const app = await appWith(1);
    const res = await request(app.getHttpServer())
      .get('/seen')
      .set('CF-Connecting-IP', '9.9.9.9')
      .set('X-Forwarded-For', '8.8.4.4');
    expect(res.body.reqIpSeen).toBe('8.8.4.4');
  });

  it.each(['10.0.0.5', '127.0.0.1', '169.254.1.1', '0.0.0.0', '::1', '::ffff:8.8.8.8'])(
    'AC-06: req.ip %s gives undefined and a warn log without the ip',
    async (ip) => {
      const app = await appWith(0, (req, _res, next) => {
        Object.defineProperty(req, 'ip', { value: ip, configurable: true });
        next();
      });
      const res = await request(app.getHttpServer()).get('/seen');
      expect(res.body.reqIpSeen).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(ip);
    },
  );

  it('keeps ids isolated between concurrent requests', async () => {
    const app = await appWith(1);
    const ips = ['8.8.4.4', '1.1.1.1', '9.9.9.9', '208.67.222.222', '2001:4860:4860::8844'];
    const results = await Promise.all(
      ips.map((ip) => request(app.getHttpServer()).get('/seen').set('X-Forwarded-For', ip)),
    );
    expect(results.map((r) => r.body)).toEqual(ips.map((ip) => ({ reqIpSeen: ip, after: ip })));
  });

  describe('ALY-200: the store follows req.ip when the edge middleware ran first (AC-13)', () => {
    // Throwaway fake secret.
    const SECRET = `fake-edge-secret-${'c'.repeat(46)}`;
    const edge = () => createEdgeProxyMiddleware({ secrets: [SECRET], warn: () => undefined });

    it('a valid secret and a public CF-Connecting-IP is the stored client IP, also after an await', async () => {
      const app = await appWith(1, edge());
      const res = await request(app.getHttpServer())
        .get('/seen')
        .set(EDGE_AUTH_HEADER, SECRET)
        .set(EDGE_CLIENT_IP_HEADER, '1.1.1.1')
        .set('X-Forwarded-For', '8.8.4.4');
      expect(res.body).toEqual({ reqIpSeen: '1.1.1.1', after: '1.1.1.1' });
    });

    it('a forged secret with CF-Connecting-IP leaves the trust-proxy address in the store', async () => {
      const app = await appWith(1, edge());
      const res = await request(app.getHttpServer())
        .get('/seen')
        .set(EDGE_AUTH_HEADER, `fake-edge-secret-${'d'.repeat(46)}`)
        .set(EDGE_CLIENT_IP_HEADER, '1.1.1.1')
        .set('X-Forwarded-For', '8.8.4.4');
      expect(res.body).toEqual({ reqIpSeen: '8.8.4.4', after: '8.8.4.4' });
    });

    it('a valid secret with a private CF-Connecting-IP leaves the trust-proxy address in the store', async () => {
      const app = await appWith(1, edge());
      const res = await request(app.getHttpServer())
        .get('/seen')
        .set(EDGE_AUTH_HEADER, SECRET)
        .set(EDGE_CLIENT_IP_HEADER, '10.0.0.5')
        .set('X-Forwarded-For', '8.8.4.4');
      expect(res.body).toEqual({ reqIpSeen: '8.8.4.4', after: '8.8.4.4' });
    });
  });

  it('never throws, even without req', () => {
    const next = jest.fn();
    expect(() => createClientIpMiddleware()({} as Request, {} as Response, next)).not.toThrow();
    expect(next).toHaveBeenCalledTimes(1);
  });
});
