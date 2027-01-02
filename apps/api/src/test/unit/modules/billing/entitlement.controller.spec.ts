import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { PermissionsModule } from '../../../../access/permissions/permissions.module.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { MailService } from '../../../../common/mail/mail.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';
import { PlanUsageRepository } from '../../../../common/plan-limits/plan-usage.repository.js';
import { BILLING_SETTINGS, type BillingSettings } from '../../../../config/billing.js';
import { applyJsonBodyLimit, applyStatementBodyLimit } from '../../../../config/body-parser.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { PlanLimitsModule } from '../../../../common/plan-limits/plan-limits.module.js';
import { BillingModule } from '../../../../modules/billing/billing.module.js';
import { EntitlementController } from '../../../../modules/billing/entitlement.controller.js';
import { EntitlementRepository } from '../../../../modules/billing/entitlement.repository.js';
import { EntitlementService } from '../../../../modules/billing/entitlement.service.js';
import { RefusedStatementLimiter } from '../../../../modules/billing/refused-statement-limiter.js';
import { statementSigner } from '../../../support/statement-signer.js';

/** ALY-380 AC-02, AC-13: what the route does before the database. The database stands in and only counts its use. */
describe('POST /api/entitlements', () => {
  const { settings, statement } = statementSigner();
  const apps: INestApplication[] = [];
  const $transaction = jest.fn();
  let logError: jest.SpyInstance;

  const start = async (current: BillingSettings | null = settings) => {
    const moduleRef = await Test.createTestingModule({
      controllers: [EntitlementController],
      providers: [
        EntitlementService, EntitlementRepository, PlanUsageRepository, RefusedStatementLimiter,
        { provide: BILLING_SETTINGS, useValue: current }, { provide: MailService, useValue: {} }, { provide: PrismaService, useValue: { $transaction } },
      ],
    }).compile();
    const app = moduleRef.createNestApplication<NestExpressApplication>();
    app.setGlobalPrefix('api');
    applyStatementBodyLimit(app);
    applyJsonBodyLimit(app, '2mb');
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
    apps.push(app);
    return (body: string | object) => request(app.getHttpServer()).post('/api/entitlements').send(body);
  };
  beforeEach(() => {
    logError = jest.spyOn(LoggerService, 'logError').mockImplementation(() => undefined);
    $transaction.mockResolvedValue({ outcome: 'older', revision: 7 });
  });
  afterAll(() => Promise.all(apps.map((app) => app.close())));

  it('answers the organization and the revision the API has now, and ignores fields it does not know', async () => {
    const answer = await (await start())({ statement: statement('org-1'), later: true });
    expect([answer.status, answer.body]).toEqual([200, { organization: 'org-1', revision: 7 }]);
  });

  it('refuses a wrong statement with 401, touches no data and logs one word, never the text', async () => {
    const send = await start();
    const valid = statement('org-1');
    for (const body of [{}, { statement: 5 }, { statement: `${valid}x` }, { statement: statement('org-1', { aud: 'https://other.test' }) }, { statement: statement('org-1', { seats: 0 }) }]) {
      const answer = await send(body);
      expect([answer.status, answer.body.error.message]).toEqual([401, { code: 'ENTITLEMENT_NOT_VALID', message: 'The statement is not valid.' }]);
    }
    expect($transaction).not.toHaveBeenCalled();
    expect(logError.mock.calls.map(([event, context]) => [event, context.data])).toEqual(
      ['form', 'form', 'form', 'address', 'claims'].map((reason) => ['entitlement.rejected', { reason }]),
    );
  });

  it('after 30 refused ones answers 429 and logs no more, while a valid one still passes', async () => {
    const send = await start();
    for (let i = 0; i < 30; i += 1) expect((await send({ statement: 'x' })).status).toBe(401);
    const answer = await send({ statement: 'x' });
    expect([answer.status, answer.body.error.message.code]).toEqual([429, 'TOO_MANY_REFUSED_STATEMENTS']);
    expect(Number(answer.headers['retry-after'])).toBeGreaterThan(800);
    expect(logError).toHaveBeenCalledTimes(30);
    expect((await send({ statement: statement('org-1') })).status).toBe(200);
  });

  it('takes at most 16 KB', async () => {
    const answer = await (await start())({ statement: 'x'.repeat(16 * 1024) });
    expect([answer.status, answer.body.error.message.code]).toEqual([413, 'PAYLOAD_TOO_LARGE']);
  });

  it('answers 404 without billing, even if the request got this far', async () => {
    expect((await (await start(null))({ statement: statement('org-1') })).status).toBe(404);
    expect($transaction).not.toHaveBeenCalled();
  });
});

/** ALY-380 BR-09: the module reads the settings of the server once, at its start. */
describe('the start of the billing module', () => {
  const before = { ...process.env };
  const compile = async (settings: Record<string, string>) => {
    Object.assign(process.env, settings);
    const moduleRef = await Test.createTestingModule({ imports: [PlanLimitsModule, PermissionsModule, BillingModule] })
      .overrideProvider(PrismaService).useValue({}).overrideGuard(AuthGuard).useValue({}).compile();
    return moduleRef.get<BillingSettings | null>(BILLING_SETTINGS);
  };
  afterEach(() => {
    process.env = { ...before };
  });

  it('is off without the settings, and on a self-hosted server with any', async () => {
    expect(await compile({})).toBeNull();
    expect(await compile({ ALLYE_DEPLOYMENT: 'self_hosted', BILLING_URL: 'wrong' })).toBeNull();
  });

  it('stops in the cloud with an incomplete set', async () => {
    await expect(compile({ ALLYE_DEPLOYMENT: 'cloud', BILLING_URL: 'https://billing.example.test' })).rejects.toThrow('Set all four billing settings or none');
  });
});
