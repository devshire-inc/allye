import { CanActivate, ExecutionContext, INestApplication, UnauthorizedException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthGuard } from '../../../../access/permissions/guards/auth.guard.js';
import { isMcpDelegationRouteAllowed, registeredRouteFor } from '../../../../access/permissions/mcp-delegation-routes.js';
import { PAT_ROUTE_RULES } from '../../../../access/pat/pat-route-scopes.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { GlobalExceptionsFilter } from '../../../../common/http/exceptions.filter.js';
import { createValidationPipe } from '../../../../common/http/api-error.js';
import { OrganizationController } from '../../../../modules/organization/organization.controller.js';
import { OrganizationService } from '../../../../modules/organization/organization.service.js';

/**
 * ALY-197 (D-06): the five organization routes over HTTP with the REAL PermissionsGuard, a local fake AuthGuard
 * and a mocked accessGroupPermission.findMany. Headers drive the fake principal:
 * - `x-test-perms`: comma-separated "module:action" grants returned by the grant lookup;
 * - `x-test-pat: 1`: the principal is a PAT whose owner is `owner-1` (AuthGuard sets userId to the owner);
 * - `x-test-mcp: 1`: an MCP-delegated principal.
 * No database is needed (NFR-03).
 */
class OrganizationFakeAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    if (!req.headers.authorization) throw new UnauthorizedException();
    const isPat = req.headers['x-test-pat'] === '1';
    req.user = {
      userId: isPat ? 'owner-1' : 'user-1',
      tenantId: 'tenant-1',
      isPat,
      isMcpDelegation: req.headers['x-test-mcp'] === '1',
    };
    return true;
  }
}

type Route = { method: 'get' | 'patch'; path: string; handler: keyof OrganizationController; body?: object };

const FIVE_ROUTES: Array<[string, Route]> = [
  ['GET /organization/settings', { method: 'get', path: '/organization/settings', handler: 'getSettings' }],
  ['PATCH /organization/settings', { method: 'patch', path: '/organization/settings', handler: 'updateSettings', body: { cascade_status_move: true } }],
  ['GET /organization/tenant', { method: 'get', path: '/organization/tenant', handler: 'getTenant' }],
  ['PATCH /organization/tenant', { method: 'patch', path: '/organization/tenant', handler: 'updateTenant', body: { name: 'Acme' } }],
  ['PATCH /organization/mfa', { method: 'patch', path: '/organization/mfa', handler: 'updateMfa', body: { mfa_required: true } }],
];

const EXPECTED_BODY: Record<string, { message: string }> = {
  getSettings: { message: 'Organization settings retrieved successfully' },
  updateSettings: { message: 'Organization settings updated successfully' },
  getTenant: { message: 'Organization details retrieved successfully' },
  updateTenant: { message: 'Organization details updated successfully' },
  updateMfa: { message: 'MFA settings updated successfully' },
};

const MISSING_ORGANIZATION_MANAGE = {
  code: 'MISSING_PERMISSION',
  message: 'Insufficient permissions: requires organization:manage',
  details: { required: ['organization:manage'], mode: 'any' },
};

describe('Organization HTTP boundary (ALY-197)', () => {
  let app: INestApplication;
  let currentPerms: string[] = [];
  const data = { id: 'tenant-1', name: 'Acme' };
  const service = {
    getSettings: jest.fn(async () => data),
    updateSettings: jest.fn(async () => data),
    getTenant: jest.fn(async () => data),
    updateTenant: jest.fn(async () => data),
    updateMfa: jest.fn(async () => data),
    getUsage: jest.fn(async () => data),
  };
  const findMany = jest.fn(async (_args: unknown) =>
    currentPerms.map((p) => {
      const [module, action] = p.split(':');
      return { module, action };
    }),
  );

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [OrganizationController],
      providers: [
        { provide: OrganizationService, useValue: service },
        { provide: PrismaService, useValue: { accessGroupPermission: { findMany } } },
      ],
    })
      .overrideGuard(AuthGuard)
      .useClass(OrganizationFakeAuthGuard)
      .compile();
    app = moduleRef.createNestApplication();
    app.use((req: any, _res: any, next: () => void) => {
      currentPerms = String(req.headers['x-test-perms'] ?? '')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      next();
    });
    app.useGlobalPipes(createValidationPipe());
    app.useGlobalFilters(new GlobalExceptionsFilter());
    await app.init();
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());

  const call = (route: Route, headers: Record<string, string> = {}) => {
    let req = request(app.getHttpServer())[route.method](route.path).set('Authorization', 'Bearer x');
    for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
    return route.body ? req.send(route.body) : req;
  };
  const serviceCalls = () => Object.values(service).reduce((n, fn) => n + fn.mock.calls.length, 0);

  it.each(FIVE_ROUTES)(
    'AC-01 %s answers 403 MISSING_PERMISSION to a member without organization:manage and never calls OrganizationService',
    async (_label, route) => {
      const res = await call(route, { 'x-test-perms': 'organization:select,memories:select' });
      expect(res.status).toBe(403);
      expect(res.body.error.message).toEqual(MISSING_ORGANIZATION_MANAGE);
      expect(serviceCalls()).toBe(0);
    },
  );

  it.each(FIVE_ROUTES)(
    'AC-02 %s answers 200 with the unchanged body to a holder of organization:manage, for the caller tenant',
    async (_label, route) => {
      const res = await call(route, { 'x-test-perms': 'organization:manage' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ statusCode: 200, message: EXPECTED_BODY[route.handler].message, data });
      const fn = service[route.handler as keyof typeof service];
      expect(fn).toHaveBeenCalledTimes(1);
      expect((fn.mock.calls[0] as unknown[])[0]).toBe('tenant-1');
      if (route.body) expect((fn.mock.calls[0] as unknown[])[1]).toEqual(route.body);
    },
  );

  it.each(FIVE_ROUTES)(
    'AC-03 %s decides a PAT with the owner grants: 403 MISSING_PERMISSION without, 200 with',
    async (_label, route) => {
      const denied = await call(route, { 'x-test-pat': '1', 'x-test-perms': 'memories:select' });
      expect(denied.status).toBe(403);
      expect(denied.body.error.message).toEqual(MISSING_ORGANIZATION_MANAGE);
      expect(serviceCalls()).toBe(0);
      expect(findMany).toHaveBeenCalledTimes(1);
      expect(findMany.mock.calls[0][0]).toMatchObject({
        where: { is_granted: true, group: { tenant_users: { some: { user: { user_id: 'owner-1', tenant_id: 'tenant-1', status: 'active' } } } } },
      });

      const allowed = await call(route, { 'x-test-pat': '1', 'x-test-perms': 'organization:manage' });
      expect(allowed.status).toBe(200);
      expect(allowed.body.message).toBe(EXPECTED_BODY[route.handler].message);
      expect(service[route.handler as keyof typeof service]).toHaveBeenCalledTimes(1);
    },
  );

  it.each(FIVE_ROUTES)(
    'AC-04 %s answers 403 MCP_FORBIDDEN to an MCP-delegated caller and never calls OrganizationService',
    async (_label, route) => {
      const res = await call(route, { 'x-test-mcp': '1', 'x-test-perms': 'memories:select' });
      expect(res.status).toBe(403);
      expect(res.body.error.message).toMatchObject({ code: 'MCP_FORBIDDEN' });
      expect(serviceCalls()).toBe(0);
    },
  );

  it('AC-04 none of the five organization routes is in the MCP delegation allowlist', () => {
    const proto = OrganizationController.prototype as unknown as Record<string, object>;
    const keys = FIVE_ROUTES.map(([, route]) => {
      const registered = registeredRouteFor({
        getClass: () => OrganizationController,
        getHandler: () => proto[route.handler],
      } as unknown as ExecutionContext)!;
      return { key: `${registered.method} ${registered.route}`, allowed: isMcpDelegationRouteAllowed(registered) };
    });
    expect(keys).toEqual([
      { key: 'GET /api/organization/settings', allowed: false },
      { key: 'PATCH /api/organization/settings', allowed: false },
      { key: 'GET /api/organization/tenant', allowed: false },
      { key: 'PATCH /api/organization/tenant', allowed: false },
      { key: 'PATCH /api/organization/mfa', allowed: false },
    ]);
  });

  it.each(FIVE_ROUTES)('BR-04 %s a failed grant lookup answers 503 and never calls OrganizationService', async (_label, route) => {
    findMany.mockRejectedValueOnce(new Error('db down'));
    const res = await call(route, { 'x-test-perms': 'organization:manage' });
    expect(res.status).toBe(503);
    expect(serviceCalls()).toBe(0);
  });

  it('NFR-01 each of the five handlers still declares exactly organization:manage', () => {
    const proto = OrganizationController.prototype as unknown as Record<string, object>;
    for (const [, route] of FIVE_ROUTES) {
      expect(Reflect.getMetadata('permissions', proto[route.handler])).toEqual([{ module: 'organization', action: 'manage' }]);
      expect(Reflect.getMetadata('allPermissions', proto[route.handler])).toBeUndefined();
    }
  });

  it('NFR-02 one grant lookup per request and a revoked grant is denied on the next request', async () => {
    const [, route] = FIVE_ROUTES[4];
    const first = await call(route, { 'x-test-perms': 'organization:manage' });
    expect(first.status).toBe(200);
    expect(findMany).toHaveBeenCalledTimes(1);

    const revoked = await call(route, { 'x-test-perms': '' });
    expect(revoked.status).toBe(403);
    expect(revoked.body.error.message).toEqual(MISSING_ORGANIZATION_MANAGE);
    expect(findMany).toHaveBeenCalledTimes(2);
    expect(service.updateMfa).toHaveBeenCalledTimes(1);
  });

  it('ALY-342 AC-19 GET /organization/usage answers a member without any permission, for the session organization only', async () => {
    const res = await request(app.getHttpServer())
      .get('/organization/usage?tenantId=other')
      .set('Authorization', 'Bearer x')
      .set('x-tenant-id', 'other')
      .expect(200);
    expect(res.body).toEqual({ statusCode: 200, message: 'Organization usage retrieved successfully', data });
    expect(service.getUsage).toHaveBeenCalledWith('tenant-1', 'user-1');

    jest.clearAllMocks();
    await request(app.getHttpServer()).get('/organization/usage').expect(401);
    expect(serviceCalls()).toBe(0);
  });

  it('ALY-342 GET /organization/usage is closed to access tokens and to agents', () => {
    expect(PAT_ROUTE_RULES['GET /api/organization/usage']).toEqual(PAT_ROUTE_RULES['GET /api/organization/settings']);
    expect(isMcpDelegationRouteAllowed({ method: 'GET', route: '/api/organization/usage' } as never)).toBe(false);
  });

  it('answers 401 without credentials and never calls OrganizationService', async () => {
    await request(app.getHttpServer()).get('/organization/settings').expect(401);
    expect(serviceCalls()).toBe(0);
  });
});
