import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HttpException } from '@nestjs/common';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { BillingClient } from '../../../../modules/billing/billing-client.js';
import { fakeBillingService, type FakeAnswer } from '../../../support/fake-billing-service.js';

const examples = JSON.parse(readFileSync(join(__dirname, '../../../fixtures/billing-contract/requests.json'), 'utf8')) as {
  now: string; issuer: string; audience: string; key: { kid: string };
  requests: Array<{ name: string; method: string; path: string; body: string; authorization: string }>;
};
const ORG = '6f1f4d0e-6c0b-4f3a-9d55-3d1a0f2b7c10';
const ACTOR = '0d0e3c52-52f7-4a43-8a36-7d6d1a1f9b21';

/** ALY-380 D-143: what goes to the billing service, and what of its answers comes back. */
describe('BillingClient', () => {
  const service = fakeBillingService();
  const client = (changes = {}) => new BillingClient({ ...service.settings, ...changes });
  const answerOf = (run: Promise<unknown>) => run.then((value) => value, (error: HttpException) => [error.getStatus(), (error.getResponse() as { code: string }).code]);
  const UNAVAILABLE = [503, 'BILLING_UNAVAILABLE'];
  let fetched: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let alert: jest.SpyInstance;

  beforeEach(() => {
    service.reset();
    fetched = service.start();
    warn = jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
    alert = jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('sends the bytes, header and claims of the contract examples', async () => {
    jest.useFakeTimers({ now: new Date(examples.now), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const api = client({ requestKey: { kid: examples.key.kid, key: service.settings.requestKey.key } });
    await Promise.allSettled([
      api.checkout(ORG, ACTOR, { interval: 'month', seats: 3, people: 2, name: 'Example', email: 'manager@example.test' }),
      api.preview(ORG, ACTOR, { seats: 5, people: 2 }),
      api.change(ORG, ACTOR, { previewId: 'example-preview', seats: 5, people: 2 }),
      api.portal(ORG, ACTOR),
      api.release(ORG, ACTOR, 1, new Date(examples.now)),
      api.entitlement(ORG),
      api.paidOrganizations([{ id: ORG, source: 'statement' }, { id: 'b7a1f3a0-2a44-4a5e-9d0b-0a8f6a1e5c33', source: 'operator' }]),
    ]);
    const decode = (authorization: string) => authorization.replace('Bearer ', '').split('.').slice(0, 2).map((part) => Buffer.from(part, 'base64url').toString());
    const withoutId = (text: string) => text.replace(/"jti":"[^"]+"/, '"jti":""');
    expect(fetched.mock.calls.map(([url, init]) => [init.method, url, init.body ?? '', decode(init.headers.Authorization).map(withoutId)])).toEqual(
      examples.requests.map((e) => [e.method, `${examples.audience}${e.path}`, e.body, decode(e.authorization).map(withoutId)]),
    );
    expect(new Set(service.received.map((r) => r.claims.jti)).size).toBe(examples.requests.length);
    expect(examples.issuer).toBe(service.settings.apiOrigin);
  });

  it('follows no redirect and stops after a time', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    await answerOf(client().portal(ORG, ACTOR));
    expect(timeout.mock.calls).toEqual([[10_000]]);
    expect(fetched.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
    expect(fetched.mock.calls[0][1].signal).toBe(timeout.mock.results[0].value);
  });

  it('signs a request for fewer seats with the time it is given', async () => {
    await answerOf(client().change(ORG, ACTOR, { previewId: 'p', seats: 3, people: 2 }, new Date('2027-01-01T00:00:07Z')));
    expect(service.received[0].claims).toMatchObject({ iat: 1798761607, exp: 1798761667 });
  });

  it('passes on only the fields of the contract', async () => {
    const preview = { previewId: 'p-1', currency: 'USD', dueNow: '2000', creditNextPayment: '0', nextPaymentAmount: '5000', nextPaymentAt: '2027-02-10T12:00:00.000Z' };
    service.on('change/preview', { body: { ...preview, internal: 'x' } });
    expect(await client().preview(ORG, ACTOR, { seats: 5, people: 2 })).toEqual(preview);
    service.on('checkout', { body: { checkoutUrl: 'https://pay.example.test/p?x=1', more: 1 } });
    expect(await client().checkout(ORG, ACTOR, { interval: 'month', seats: 1, people: 1, name: 'n', email: 'e' })).toEqual({ checkoutUrl: 'https://pay.example.test/p?x=1' });
    for (const broken of [{ dueNow: 2000 }, { dueNow: '-1' }, { currency: 'usd' }, { nextPaymentAt: 'soon' }, { previewId: '' }]) {
      service.on('change/preview', { body: { ...preview, ...broken } });
      expect(await answerOf(client().preview(ORG, ACTOR, { seats: 5, people: 2 }))).toEqual(UNAVAILABLE);
    }
  });

  it.each(['http://pay.example.test/', 'javascript:alert(1)', 'https://user@pay.example.test/', 'https://:secret@pay.example.test/', '/portal', null])('does not pass on the address %s', async (url) => {
    service.on('portal', { body: { url } });
    expect(await answerOf(client().portal(ORG, ACTOR))).toEqual(UNAVAILABLE);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('pay.example');
  });

  it('repeats a refusal it knows with its own text', async () => {
    service.on('change', { status: 402, body: { code: 'BILLING_PAYMENT_DECLINED', message: 'internal text' } });
    const refusal = await client().change(ORG, ACTOR, { previewId: 'p', seats: 9, people: 2 }).catch((error: HttpException) => error) as HttpException;
    expect([refusal.getStatus(), refusal.getResponse()]).toEqual([402, { code: 'BILLING_PAYMENT_DECLINED', message: 'The card was declined. The seats did not change.' }]);
    service.on('change', { status: 409, body: { code: 'BILLING_SEATS_BELOW_PEOPLE' } });
    expect(await client().change(ORG, ACTOR, { previewId: 'p', seats: 1, people: 2 }).catch((error: HttpException) => error.getResponse())).toMatchObject({ details: { people: 2 } });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each<[string, FakeAnswer]>([
    ['no answer', 'no answer'],
    ['a code it does not know', { status: 409, body: { code: 'BILLING_SOMETHING_ELSE' } }],
    ['a name that every object has', { status: 409, body: { code: 'toString' } }],
    ['the code of an outage', { status: 409, body: { code: 'BILLING_UNAVAILABLE' } }],
    ['a known code without a refusal', { status: 503, body: { code: 'BILLING_CHANGE_LOCKED' } }],
    ['a wrong key', { status: 401, body: {} }],
    ['text', new Response('<html>', { status: 200 })],
    ['a list', { body: [] }],
  ])('answers 503 for %s', async (_name, answer) => {
    service.on('portal', answer);
    expect(await answerOf(client().portal(ORG, ACTOR))).toEqual(UNAVAILABLE);
    expect(service.received).toHaveLength(1); // never sent again
  });

  it('reads at most 64 KB', async () => {
    service.on('portal', { body: { url: 'https://pay.example.test/', pad: 'x'.repeat(64 * 1024) } });
    expect(await answerOf(client().portal(ORG, ACTOR))).toEqual(UNAVAILABLE);
    expect(warn.mock.calls[0]).toEqual(['billing.unavailable', { service: 'BillingClient', data: { request: 'portal', reason: 'too_large' } }]);
  });

  it('alerts only when nothing was answered for 10 minutes', async () => {
    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const api = client();
    const fail = () => answerOf(api.portal(ORG, ACTOR));
    await fail();
    now += 9 * 60_000;
    await fail();
    expect(alert).not.toHaveBeenCalled();
    now += 60_000;
    await fail();
    expect(alert).toHaveBeenCalledWith('billing.unavailable', { service: 'BillingClient', data: { request: 'portal', reason: 'timeout' } });
    // a refusal is an answer
    service.on('portal', { status: 429, body: { code: 'BILLING_TOO_MANY_CHANGES' } });
    await fail();
    service.on('portal', 'no answer');
    await fail();
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it('asks nothing without billing on this server', async () => {
    await expect(new BillingClient(null).entitlement(ORG)).rejects.toMatchObject({ status: 404 });
    expect(fetched).not.toHaveBeenCalled();
  });
});
