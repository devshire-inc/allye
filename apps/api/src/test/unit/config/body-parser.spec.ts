import { Controller, Post, Body, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import express from 'express';
import http from 'node:http';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  applyIngestBodyLimit,
  createIngestBodyLimitMiddleware,
  applyJsonBodyLimit,
  DEFAULT_JSON_BODY_LIMIT,
  INGEST_BODY_LIMIT_BYTES,
  isIngestRequest,
  isStatementRequest,
  applyStatementBodyLimit,
  resolveJsonBodyLimit,
} from '../../../config/body-parser.js';
import { env } from '../../../config/environments.js';

@Controller('echo')
class EchoController {
  @Post()
  echo(@Body() body: { content: string }) {
    return { length: body.content.length };
  }
}

describe('JSON body limit (API-F2-13)', () => {
  it('JSON_BODY_LIMIT defaults to 2mb', () => {
    expect(DEFAULT_JSON_BODY_LIMIT).toBe('2mb');
    expect(resolveJsonBodyLimit(undefined)).toBe('2mb');
    expect(resolveJsonBodyLimit('  ')).toBe('2mb');
    expect(resolveJsonBodyLimit('5mb')).toBe('5mb');
    expect(env.JSON_BODY_LIMIT).toBe(process.env.JSON_BODY_LIMIT?.trim() || '2mb');
  });

  describe('HTTP', () => {
    let app: INestApplication;

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({ controllers: [EchoController] }).compile();
      const nest = moduleRef.createNestApplication<NestExpressApplication>();
      applyJsonBodyLimit(nest, '1mb');
      app = nest;
      await app.init();
    });
    afterAll(async () => app.close());

    it('accepts 500KB content', async () => {
      const content = 'x'.repeat(500 * 1024);
      const res = await request(app.getHttpServer()).post('/echo').send({ content }).expect(201);
      expect(res.body).toEqual({ length: content.length });
    });

    it('rejects bodies above the limit with 413', async () => {
      await request(app.getHttpServer()).post('/echo').send({ content: 'x'.repeat(1100 * 1024) }).expect(413);
    });
  });
});

describe('ingest body limit (ALY-201 BR-15, D-14, AC-18)', () => {
  let server: http.Server;
  let reachedGuard: string[];
  let reachedHandler: string[];
  const MARK = 'HOSTILE_BODY_MARK_5d2a';

  /** JSON of exactly `bytes` bytes. */
  const jsonOf = (bytes: number): string => {
    const base = '{"pad":""}';
    return `{"pad":"${'x'.repeat(bytes - base.length)}"}`;
  };

  beforeAll(async () => {
    const app = express();
    app.use((req, _res, next) => {
      Object.assign(req, { requestId: 'req-1', correlationId: 'corr-1' });
      next();
    });
    applyIngestBodyLimit(app as never);
    app.use(express.json({ limit: '2mb' }));
    app.use(express.urlencoded({ extended: true, limit: '100kb' }));
    // Stands in for the guards: reached only when the body parser let the request through.
    app.use((req, res, next) => {
      reachedGuard.push(req.path);
      if (req.headers.authorization === 'Bearer invalid') return res.status(401).json({ code: 'INVALID' });
      next();
    });
    app.all('/{*path}', (req, res) => {
      reachedHandler.push(req.path);
      res.status(202).json({ keys: Object.keys(req.body ?? {}) });
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });
  afterAll(async () => new Promise<void>((resolve) => server.close(() => resolve())));
  beforeEach(() => {
    reachedGuard = [];
    reachedHandler = [];
  });

  const http$ = () => request(server);

  /** POST with `Transfer-Encoding: chunked` (no Content-Length). */
  function chunked(path: string, payload: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
    return rawPost(path, payload, { 'content-type': 'application/json', 'transfer-encoding': 'chunked', ...headers });
  }

  function rawPost(path: string, payload: string | Buffer, headers: Record<string, string>): Promise<{ status: number; body: any }> {
    return new Promise((resolve, reject) => {
      const { port } = server.address() as AddressInfo;
      const req = http.request(
        { host: '127.0.0.1', port, path, method: 'POST', headers, agent: false },
        (res) => {
          let text = '';
          res.on('data', (c) => (text += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined }));
        },
      );
      req.on('error', reject);
      req.write(payload.slice(0, 1000));
      req.write(payload.slice(1000));
      req.end();
    });
  }

  it('pins the limit at 16,384 bytes', () => {
    expect(INGEST_BODY_LIMIT_BYTES).toBe(16384);
  });

  it('answers a 1 MB body with an invalid token 413 PAYLOAD_TOO_LARGE before any guard', async () => {
    const res = await http$().post('/api/agent-runs/events').set('Authorization', 'Bearer invalid').set('Content-Type', 'application/json').send(jsonOf(1024 * 1024));
    expect(res.status).toBe(413);
    expect(res.body.error.statusCode).toBe(413);
    expect(res.body.error.message.code).toBe('PAYLOAD_TOO_LARGE');
    expect(res.body.requestId).toBe('req-1');
    expect(res.body.correlationId).toBe('corr-1');
    expect(res.body.path).toBe('/api/agent-runs/events');
    expect(reachedGuard).toEqual([]);
  });

  it('accepts exactly 16,384 bytes and refuses 16,385 (Content-Length)', async () => {
    const ok = await http$().post('/api/agent-runs/events').set('Content-Type', 'application/json').send(jsonOf(16384));
    expect(ok.status).toBe(202);
    expect(ok.body.keys).toEqual(['pad']);
    const over = await http$().post('/api/agent-runs/events').set('Content-Type', 'application/json').send(jsonOf(16385));
    expect(over.status).toBe(413);
    expect(over.body.error.message.code).toBe('PAYLOAD_TOO_LARGE');
    expect(reachedHandler).toHaveLength(1);
  });

  it('applies the same limit without a Content-Length (chunked)', async () => {
    const ok = await chunked('/api/agent-runs/events', jsonOf(16384));
    expect(ok.status).toBe(202);
    const over = await chunked('/api/agent-runs/events', jsonOf(16385));
    expect(over.status).toBe(413);
    expect(over.body.error.message.code).toBe('PAYLOAD_TOO_LARGE');
    const big = await chunked('/api/agent-runs/events', jsonOf(1024 * 1024), { authorization: 'Bearer invalid' });
    expect(big.status).toBe(413);
    expect(reachedGuard).toHaveLength(1);
  });

  it.each([
    '/api/agent-runs/events/',
    '/api/Agent-Runs/Events',
    '/API/AGENT-RUNS/EVENTS/',
    '/api/agent-runs/events?x=1',
  ])('cannot be bypassed through the spelling %s', async (path) => {
    const res = await http$().post(path).set('Content-Type', 'application/json').send(jsonOf(16385));
    expect(res.status).toBe(413);
  });

  it('keeps the 2 MB global parser on every other route and method', async () => {
    const other = await http$().post('/api/agent-runs/other').set('Content-Type', 'application/json').send(jsonOf(100 * 1024));
    expect(other.status).toBe(202);
    const sibling = await http$().post('/api/agent-runs/events/extra').set('Content-Type', 'application/json').send(jsonOf(100 * 1024));
    expect(sibling.status).toBe(202);
    const put = await http$().put('/api/agent-runs/events').set('Content-Type', 'application/json').send(jsonOf(100 * 1024));
    expect(put.status).toBe(202);
  });

  it('answers malformed JSON 400 VALIDATION_FAILED without echoing the body', async () => {
    const res = await http$().post('/api/agent-runs/events').set('Content-Type', 'application/json').send(`{"a":"${MARK}", broken`);
    expect(res.status).toBe(400);
    expect(res.body.error.message.code).toBe('VALIDATION_FAILED');
    expect(JSON.stringify(res.body)).not.toContain(MARK);
    expect(reachedGuard).toEqual([]);
  });

  it('leaves the parsed body to the global parser pass-through (parsed once)', async () => {
    const res = await http$().post('/api/agent-runs/events').set('Content-Type', 'application/json').send({ a: 1, b: 2 });
    expect(res.status).toBe(202);
    expect(res.body.keys).toEqual(['a', 'b']);
  });

  describe('the cap holds for every request target and content type', () => {
    it.each([
      ['gzip', gzipSync],
      ['br', brotliCompressSync],
    ] as const)('counts the decompressed bytes of a %s body', async (encoding, compress) => {
      const post = (bytes: number) => {
        const body = compress(Buffer.from(jsonOf(bytes)));
        return rawPost('/api/agent-runs/events', body, { 'content-type': 'application/json', 'content-encoding': encoding, 'content-length': String(body.length) });
      };
      expect((await post(16384)).status).toBe(202);
      expect((await post(16385)).status).toBe(413);
      expect(reachedHandler).toHaveLength(1);
    });

    it('applies the 16 KB cap to an absolute-form request target', async () => {
      const res = await rawPost('http://127.0.0.1/api/agent-runs/events', jsonOf(50 * 1024), { 'content-type': 'application/json', 'content-length': String(50 * 1024) });
      expect(res.status).toBe(413);
      expect(reachedGuard).toEqual([]);
      const ok = await rawPost('http://x/api/agent-runs/events', jsonOf(16384), { 'content-type': 'application/json', 'content-length': '16384' });
      expect(ok.status).toBe(202);
    });

    it('matches absolute-form targets the way Express does', () => {
      expect(isIngestRequest({ method: 'POST', url: 'http://x/api/Agent-Runs/Events/?a=1' })).toBe(true);
      expect(isIngestRequest({ method: 'POST', url: 'http://x/api/agent-runs/events2' })).toBe(false);
    });

    it('applies the cap to empty-authority and scheme-case absolute targets that Express still routes', async () => {
      for (const target of [
        'http:///api/agent-runs/events',
        'https:///api/agent-runs/events',
        'HTTP:///API/agent-runs/events/',
      ]) {
        reachedGuard.length = 0;
        const res = await rawPost(target, jsonOf(50 * 1024), { 'content-type': 'application/json', 'content-length': String(50 * 1024) });
        expect(res.status).toBe(413);
        expect(reachedGuard).toEqual([]);
        expect(isIngestRequest({ method: 'POST', url: target })).toBe(true);
      }
    });

    it('closes the connection after an early rejection that leaves the body unread', async () => {
      const { port } = server.address() as AddressInfo;
      const headers = await new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port, path: '/api/agent-runs/events', method: 'POST', agent: false, headers: { 'content-type': 'text/plain', 'content-length': '10000' } },
          (res) => {
            res.resume();
            resolve(res.headers);
          },
        );
        req.on('error', reject);
        req.write('x');
      });
      expect(String(headers.connection).toLowerCase()).toBe('close');
    });

    it('refuses a 50 KB urlencoded body with 413 and never reads it into another parser', async () => {
      const res = await http$().post('/api/agent-runs/events').type('form').send(`a=${'x'.repeat(50 * 1024)}`);
      expect(res.status).toBe(413);
      expect(reachedGuard).toEqual([]);
    });

    it('refuses a small urlencoded body without parsing it (400 VALIDATION_FAILED)', async () => {
      const res = await http$().post('/api/agent-runs/events').type('form').send('a=1&b=2');
      expect(res.status).toBe(400);
      expect(res.body.error.message.code).toBe('VALIDATION_FAILED');
      expect(reachedGuard).toEqual([]);
      expect(reachedHandler).toEqual([]);
    });

    it('refuses a chunked non-JSON body without reading it', async () => {
      const res = await rawPost('/api/agent-runs/events', 'a=1'.repeat(10), { 'content-type': 'application/x-www-form-urlencoded', 'transfer-encoding': 'chunked' });
      expect(res.status).toBe(400);
      expect(reachedGuard).toEqual([]);
    });

    it('refuses a body with an oversized Content-Length before reading it, whatever the content type', async () => {
      const res = await rawPost('/api/agent-runs/events', 'x', { 'content-type': 'text/plain', 'content-length': String(1024 * 1024) });
      expect(res.status).toBe(413);
      expect(reachedGuard).toEqual([]);
    });

    it('leaves other routes on their own parsers', async () => {
      const res = await http$().post('/api/agent-runs/other').type('form').send('a=1');
      expect(res.status).toBe(202);
      expect(res.body.keys).toEqual(['a']);
    });
  });

  describe('every parser error becomes the envelope, never a raw error', () => {
    const MESSAGE = 'RAW_PARSER_MESSAGE_77';
    const STACKY = 'STACK_MARK_88';

    async function answer(error: unknown) {
      const parser: any = (_req: unknown, _res: unknown, cb: (e?: unknown) => void) => cb(error);
      const app = express();
      const next = jest.fn();
      app.use(createIngestBodyLimitMiddleware(16384, parser));
      app.use((err: unknown, _req: any, _res: any, nextFn: any) => {
        next(err);
        nextFn(err);
      });
      app.use((_req, res) => res.status(202).json({ reached: true }));
      const res = await request(app).post('/api/agent-runs/events').set('Content-Type', 'application/json').send('{}');
      return { res, next };
    }

    it.each([
      ['request.aborted', { type: 'request.aborted', status: 400, message: MESSAGE, stack: STACKY }, 400],
      ['request.size.invalid', { type: 'request.size.invalid', status: 400, message: MESSAGE, stack: STACKY }, 400],
      ['encoding.unsupported', { type: 'encoding.unsupported', status: 415, message: MESSAGE, stack: STACKY }, 415],
      ['charset.unsupported', { type: 'charset.unsupported', statusCode: 415, message: MESSAGE, stack: STACKY }, 415],
      ['entity.parse.failed', { type: 'entity.parse.failed', status: 400, message: MESSAGE, stack: STACKY }, 400],
      ['entity.too.large', { type: 'entity.too.large', status: 413, message: MESSAGE, stack: STACKY }, 413],
      ['a stream error without a status', Object.assign(new Error(MESSAGE), { stack: STACKY }), 400],
      ['a 5xx error', { type: 'x', status: 500, message: MESSAGE, stack: STACKY }, 400],
    ])('maps %s to an envelope with the right status and no error text', async (_label, error, status) => {
      const { res, next } = await answer(error);
      expect(res.status).toBe(status);
      expect(res.body.error.statusCode).toBe(status);
      expect(typeof res.body.error.message.code).toBe('string');
      expect(typeof res.body.timestamp).toBe('string');
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(MESSAGE);
      expect(text).not.toContain(STACKY);
      expect(next).not.toHaveBeenCalled();
    });

    it('answers a real corrupt gzip body with an envelope, not a raw error', async () => {
      const res = await rawPost('/api/agent-runs/events', Buffer.from('not gzip at all'), { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '15' });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
      expect(typeof res.body.error.message.code).toBe('string');
      expect(reachedGuard).toEqual([]);
    });
  });

  it('mounts the ingest limit after CorrelationMiddleware and before the global parser in main.ts', () => {
    const source = readFileSync(join(__dirname, '../../../main.ts'), 'utf8');
    const correlation = source.indexOf('app.use(new CorrelationMiddleware().use)');
    const ingest = source.indexOf('applyIngestBodyLimit(app)');
    const global = source.indexOf('applyJsonBodyLimit(app,');
    expect(correlation).toBeGreaterThan(-1);
    expect(ingest).toBeGreaterThan(correlation);
    expect(global).toBeGreaterThan(ingest);
  });

  it('matches only POST on the ingest path', () => {
    expect(isIngestRequest({ method: 'POST', url: '/api/agent-runs/events' })).toBe(true);
    expect(isIngestRequest({ method: 'GET', url: '/api/agent-runs/events' })).toBe(false);
    expect(isIngestRequest({ method: 'POST', url: '/api/agent-runs/events2' })).toBe(false);
    expect(isIngestRequest({ method: 'POST', url: '/api/x/api/agent-runs/events' })).toBe(false);
    expect(isIngestRequest({ method: 'POST', url: '//api/agent-runs/events' })).toBe(false);
  });
});

/** ALY-380 D-142: the same parser for the statement route. */
describe('statement body limit', () => {
  const app = express();
  applyStatementBodyLimit(app as never);
  app.use(express.json({ limit: '2mb' }));
  app.all('/{*path}', (_req, res) => void res.status(202).json({}));
  const post = (path: string, bytes: number) => request(app).post(path).set('Content-Type', 'application/json').send(`{"pad":"${'x'.repeat(bytes - 10)}"}`);

  it.each(['/api/entitlements', '/API/Entitlements/', '/api/entitlements?x=1'])('takes 16,384 bytes at %s and refuses one more', async (path) => {
    expect((await post(path, 16384)).status).toBe(202);
    const over = await post(path, 16385);
    expect([over.status, over.body.error.message.code]).toEqual([413, 'PAYLOAD_TOO_LARGE']);
  });

  it('is only for that route', async () => {
    for (const path of ['/api/entitlements/extra', '/api/specs']) expect((await post(path, 50 * 1024)).status).toBe(202);
    expect(isStatementRequest({ method: 'POST', url: 'http:///api/entitlements' })).toBe(true);
    expect(isStatementRequest({ method: 'PUT', url: '/api/entitlements' })).toBe(false);
    expect(isIngestRequest({ method: 'POST', url: '/api/entitlements' })).toBe(false);
  });
});
