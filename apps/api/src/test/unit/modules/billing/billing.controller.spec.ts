import type { ExecutionContext, INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsModule } from '../../../../access/permissions/permissions.module.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PlanLimitsModule } from '../../../../common/plan-limits/plan-limits.module.js';
import { BILLING_SETTINGS } from '../../../../config/billing.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { createBillingOffMiddleware } from '../../../../modules/billing/billing-off.middleware.js';
import { BillingModule } from '../../../../modules/billing/billing.module.js';
import { fakeBillingService } from '../../../support/fake-billing-service.js';

/** ALY-380 AC-07, AC-09, AC-13, D-42 over HTTP. The sign-in check and the database stand in; what needs transactions is in billing-seats.db. */
describe('the billing routes', () => {
  const service = fakeBillingService();
  const ROUTES: Array<[string, object]> = [
    ['checkout', { interval: 'month', seats: 3 }], ['change/preview', { seats: 3 }], ['change', { previewId: 'p', seats: 3 }], ['portal', {}], ['free', {}], ['refresh', {}],
  ];
  const $transaction = jest.fn();
  const apps: INestApplication[] = [];
  let user: Record<string, unknown>;
  let manages: boolean;

  const start = async (settings: typeof service.settings | null = service.settings) => {
    const moduleRef = await Test.createTestingModule({ imports: [PlanLimitsModule, PermissionsModule, BillingModule] })
      .overrideProvider(BILLING_SETTINGS).useValue(settings)
      .overrideProvider(PrismaService).useValue({
        $transaction,
        organizationEntitlement: { findUnique: async () => null }, tenantUser: { count: async () => 2 },
        accessGroupPermission: {
          findMany: async () => (manages ? [{ module: 'organization', action: 'manage' }] : []), findFirst: async () => (manages ? { id: 'p' } : null),
        },
      })
      .overrideGuard(AuthGuard).useValue({ canActivate: (context: ExecutionContext) => Object.assign(context.switchToHttp().getRequest(), { user }) })
      .compile();
    const app = moduleRef.createNestApplication<NestExpressApplication>();
    app.setGlobalPrefix('api');
    app.use(createBillingOffMiddleware(settings));
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
    apps.push(app);
    return app.getHttpServer();
  };
  const codeOf = (answer: request.Response) => [answer.status, answer.body.error?.message?.code];

  beforeEach(() => {
    service.reset();
    service.start();
    for (const level of ['logError', 'logWarn'] as const) jest.spyOn(LoggerService, level).mockImplementation(() => undefined);
    user = { principal: 'jwt', userId: 'u', tenantId: 't', email: 'm@example.test', authTime: Math.floor(Date.now() / 1000), anyTenantMfaRequired: false };
    manages = true;
  });
  afterAll(() => Promise.all(apps.map((app) => app.close())));

  it('a member without the right reads the state and gets 403 on everything else', async () => {
    const server = await start();
    manages = false;
    const answer = await request(server).get('/api/billing');
    expect([answer.status, answer.body]).toEqual([200, { state: 'none', reason: null, readOnlyAt: null, canManage: false, canMoveToFree: false, subscription: null }]);
    for (const [route, body] of ROUTES) expect([route, ...codeOf(await request(server).post(`/api/billing/${route}`).send(body))]).toEqual([route, 403, 'MISSING_PERMISSION']);
    expect(service.received).toEqual([]);
  });

  it('an access token gets 403 on every route, also when the check of scopes let it pass', async () => {
    const server = await start();
    user = { ...user, principal: 'pat' };
    expect(codeOf(await request(server).get('/api/billing'))).toEqual([403, 'INTERACTIVE_SESSION_REQUIRED']);
    for (const [route, body] of ROUTES) expect([route, ...codeOf(await request(server).post(`/api/billing/${route}`).send(body))]).toEqual([route, 403, 'INTERACTIVE_SESSION_REQUIRED']);
    expect(service.received).toEqual([]);
  });

  it('passes a preview and the portal on, for the organization and person of the session', async () => {
    const server = await start();
    const preview = { previewId: 'p-1', currency: 'USD', dueNow: '2000', creditNextPayment: '0', nextPaymentAmount: '5000', nextPaymentAt: '2027-02-10T12:00:00.000Z' };
    service.on('change/preview', { body: preview });
    service.on('portal', { body: { url: 'https://portal.example.test/x' } });
    expect((await request(server).post('/api/billing/change/preview').send({ seats: 5 })).body).toEqual(preview);
    expect((await request(server).post('/api/billing/portal')).body).toEqual({ url: 'https://portal.example.test/x' });
    expect(service.received.map(({ path, claims, body }) => [path, claims.organization, claims.actor, body])).toEqual([
      ['/v1/organizations/t/change/preview', 't', 'u', { seats: 5, people: 2 }], ['/v1/organizations/t/portal', 't', 'u', {}],
    ]);
  });

  it('keeps the body of the 503 when the billing service does not answer, and GET still answers', async () => {
    const server = await start();
    const answer = await request(server).post('/api/billing/portal');
    expect([answer.status, answer.body.error.message]).toEqual([503, { code: 'BILLING_UNAVAILABLE', message: 'The billing service did not answer. Try again in some minutes.' }]);
    expect((await request(server).get('/api/billing')).status).toBe(200);
  });

  it('refuses a preview with fewer seats than people and sends nothing', async () => {
    const answer = await request(await start()).post('/api/billing/change/preview').send({ seats: 1 });
    expect([answer.status, answer.body.error.message]).toMatchObject([409, { code: 'BILLING_SEATS_BELOW_PEOPLE', details: { people: 2 } }]);
    expect(service.received).toEqual([]);
  });

  it.each([
    ['checkout', { interval: 'month', seats: 0 }], ['checkout', { interval: 'week', seats: 2 }], ['checkout', { interval: 'month', seats: 2.5 }], ['checkout', { interval: 'month', seats: 2, plan: 'team' }],
    ['change/preview', {}], ['change/preview', { seats: null }], ['change', { seats: 3 }], ['change', { previewId: 'p' }], ['change', { previewId: 'p', seats: 3, people: 1 }],
  ])('refuses %s with %j', async (route, body) => {
    expect(codeOf(await request(await start()).post(`/api/billing/${route}`).send(body))).toEqual([400, 'VALIDATION_FAILED']);
    expect(service.received).toEqual([]);
  });

  it('without billing every route answers 404 before the caller and the body are looked at', async () => {
    const server = await start(null);
    user = { principal: 'pat' };
    expect((await request(server).get('/api/billing')).status).toBe(404);
    for (const [route] of ROUTES) expect([route, (await request(server).post(`/api/billing/${route}`).send({ wrong: 1 })).status]).toEqual([route, 404]);
    expect(service.received).toEqual([]);
  });
});
