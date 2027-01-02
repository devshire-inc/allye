import { readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import express from 'express';
import { createBillingOffMiddleware } from '../../../../modules/billing/billing-off.middleware.js';
import type { BillingSettings } from '../../../../config/billing.js';
import { statementSigner } from '../../../support/statement-signer.js';

/** ALY-380 BR-09, AC-13. */
describe('a server without billing', () => {
  const { settings, statement } = statementSigner();
  const servers: http.Server[] = [];
  let reached: string[];

  const start = async (current: BillingSettings | null) => {
    const app = express();
    app.use(createBillingOffMiddleware(current));
    app.use(express.json());
    app.all('/{*path}', (req, res) => {
      reached.push(req.path);
      res.status(202).json({});
    });
    const server = http.createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (method: string, path: string, body = '') =>
      new Promise<{ status?: number; body: string }>((resolve, reject) => {
        const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) };
        const req = http.request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method, path, headers, agent: false }, (res) => {
          let text = '';
          res.on('data', (chunk) => (text += chunk));
          res.on('end', () => resolve({ status: res.statusCode, body: text }));
        });
        req.on('error', reject);
        req.end(body);
      });
  };
  beforeEach(() => {
    reached = [];
  });
  afterAll(() => Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve)))));

  it('answers 404 on every billing route, before the body is read: a valid statement and broken JSON get the same', async () => {
    const send = await start(null);
    const calls: Array<[string, string, string?]> = [
      ['POST', '/api/entitlements', JSON.stringify({ statement: statement('org') })], ['POST', '/api/entitlements', '{broken'], ['POST', '/API/Entitlements/?a=1'],
      ['GET', '/api/billing'], ['GET', '/api/billing/'], ['POST', '/api/billing/checkout', '{broken'], ['POST', '/api/billing/change/preview'], ['POST', '/Api/BILLING/free'],
      ['GET', 'http://x/api/billing'], ['POST', 'http:///api/entitlements'],
    ];
    for (const [method, path, body] of calls) {
      const answer = await send(method, path, body);
      expect([path, answer.status, JSON.parse(answer.body).error]).toEqual([path, 404, { statusCode: 404, message: 'Not Found' }]);
    }
    expect(reached).toEqual([]);
  });

  it('lets every other route through', async () => {
    const send = await start(null);
    for (const path of ['/api/billings', '/api/entitlements/extra', '/api/tenants/billing', '/health']) expect((await send('POST', path, '{}')).status).toBe(202);
  });

  it('with billing on, lets the billing routes through', async () => {
    const send = await start(settings);
    expect((await send('POST', '/api/entitlements', '{}')).status).toBe(202);
    expect((await send('GET', '/api/billing')).status).toBe(202);
  });

  it('is mounted once, after the request ids and before both body parsers', () => {
    const main = readFileSync(join(__dirname, '../../../../main.ts'), 'utf8');
    const order = ['app.use(new CorrelationMiddleware().use)', 'app.use(createBillingOffMiddleware(app.get(BILLING_SETTINGS)))', 'applyIngestBodyLimit(app)', 'applyStatementBodyLimit(app)', 'applyJsonBodyLimit(app,'];
    const places = order.map((line) => main.indexOf(line));
    expect(places.every((place) => place > 0)).toBe(true);
    expect([...places].sort((a, b) => a - b)).toEqual(places);
  });
});
