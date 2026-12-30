import type { ExecutionContext, HttpException } from '@nestjs/common';
import { AuthBoundaryError } from '../../../../../common/http/auth-boundary-error.js';
import { AuthController } from '../../../../../access/auth/auth.controller.js';
import { McpDelegationGuard } from '../../../../../access/permissions/guards/mcp-delegation.guard.js';
import type { McpDelegationService } from '../../../../../access/permissions/mcp-delegation.service.js';

describe('McpDelegationGuard requestId plumbing', () => {
  it('passes the validated request id to resolveVerified', async () => {
    const principal = { userId: 'u', tenantId: 't', grantId: 'g', clientId: 'c', resource: 'r', scopes: ['mcp:tools'], teamIds: [], isMcpDelegation: true };
    const delegation = {
      isCandidate: jest.fn().mockReturnValue(true),
      authenticateService: jest.fn().mockReturnValue({ clientId: 'svc' }),
      resolveVerified: jest.fn().mockResolvedValue(principal),
    };
    const guard = new McpDelegationGuard(delegation as unknown as McpDelegationService);
    const request: Record<string, unknown> = {
      method: 'GET',
      requestId: 'r-1',
      headers: { authorization: 'Bearer service', 'x-allye-grant-id': 'grant-1', 'x-allye-mcp-resource': 'https://mcp.example.test/mcp' },
      rawHeaders: ['authorization', 'Bearer service'],
      query: {},
    };
    const context = {
      getClass: () => AuthController,
      getHandler: () => AuthController.prototype.getProfile,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).resolves.toBe(true);

    expect(delegation.resolveVerified).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'r-1', grantId: 'grant-1', route: '/api/auth/profile' }));
  });
});

// ALY-98.2 (AC-05): pin the exact status and MCP_* code of each rejected delegation request.
describe('McpDelegationGuard AC-05 rejection matrix', () => {
  const resource = 'https://mcp.example.test/mcp';
  const principal = { userId: 'u', tenantId: 't', grantId: 'g', clientId: 'c', resource, scopes: ['mcp:tools'], teamIds: ['team-1'], isMcpDelegation: true };

  function build(options: { headers?: Record<string, unknown>; raw?: string[]; query?: Record<string, unknown>; method?: string; handler?: unknown; resolve?: jest.Mock } = {}) {
    const delegation = {
      isCandidate: jest.fn().mockReturnValue(true),
      authenticateService: jest.fn().mockReturnValue({ clientId: 'svc' }),
      resolveVerified: options.resolve ?? jest.fn().mockResolvedValue(principal),
    };
    const merged: Record<string, unknown> = { authorization: 'Bearer service', 'x-allye-grant-id': 'grant-1', 'x-allye-mcp-resource': resource, ...options.headers };
    const headers = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined));
    const rawHeaders = options.raw ?? Object.entries(headers).flatMap(([name, value]) => [name, String(value)]);
    const request = { method: options.method ?? 'GET', headers, rawHeaders, query: options.query ?? {} };
    const context = {
      getClass: () => AuthController,
      getHandler: () => options.handler ?? AuthController.prototype.getProfile,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    return { guard: new McpDelegationGuard(delegation as unknown as McpDelegationService), context, delegation };
  }

  async function rejection(context: ExecutionContext, guard: McpDelegationGuard): Promise<{ status: number; code: string }> {
    try {
      await guard.canActivate(context);
    } catch (error) {
      const exception = error as HttpException;
      const body = exception.getResponse() as { code: string };
      return { status: exception.getStatus(), code: body.code };
    }
    throw new Error('expected the guard to reject');
  }

  it('AC-05 a request without Authorization is 401 MCP_SERVICE_UNAUTHORIZED', async () => {
    const { guard, context, delegation } = build({ headers: { authorization: undefined }, raw: ['x-allye-grant-id', 'grant-1', 'x-allye-mcp-resource', resource] });
    await expect(rejection(context, guard)).resolves.toEqual({ status: 401, code: 'MCP_SERVICE_UNAUTHORIZED' });
    expect(delegation.resolveVerified).not.toHaveBeenCalled();
  });

  it('AC-05 an invalid service token is 401 MCP_SERVICE_UNAUTHORIZED and nothing else is read', async () => {
    const { guard, context, delegation } = build();
    delegation.authenticateService.mockImplementation(() => { throw new AuthBoundaryError('MCP_SERVICE_UNAUTHORIZED'); });
    await expect(rejection(context, guard)).resolves.toEqual({ status: 401, code: 'MCP_SERVICE_UNAUTHORIZED' });
    expect(delegation.resolveVerified).not.toHaveBeenCalled();
  });

  it.each([
    ['authorization', 401, 'MCP_SERVICE_UNAUTHORIZED'],
    ['x-allye-grant-id', 401, 'MCP_GRANT_INVALID'],
    ['x-allye-mcp-resource', 401, 'MCP_GRANT_INVALID'],
    ['x-team-id', 403, 'MCP_FORBIDDEN'],
  ])('AC-05 a duplicated %s header is %i %s', async (name, status, code) => {
    const base = { authorization: 'Bearer service', 'x-allye-grant-id': 'grant-1', 'x-allye-mcp-resource': resource, 'x-team-id': 'team-1' };
    const raw = Object.entries(base).flatMap(([header, value]) => [header, value]).concat([name, 'second']);
    const { guard, context, delegation } = build({ headers: base, raw });
    await expect(rejection(context, guard)).resolves.toEqual({ status, code });
    expect(delegation.resolveVerified).not.toHaveBeenCalled();
  });

  it.each([
    ['X-User-Id header', { headers: { 'x-user-id': 'someone-else' } }],
    ['X-Tenant-Id header', { headers: { 'x-tenant-id': 'other-tenant' } }],
    ['tenantId query', { query: { tenantId: 'other-tenant' } }],
    ['token query', { query: { token: 'forged' } }],
  ])('AC-05 a client-supplied %s is 403 MCP_FORBIDDEN', async (_label, options) => {
    const { guard, context, delegation } = build(options);
    await expect(rejection(context, guard)).resolves.toEqual({ status: 403, code: 'MCP_FORBIDDEN' });
    expect(delegation.resolveVerified).not.toHaveBeenCalled();
  });

  it('AC-05 a missing grant or resource header is 401 MCP_GRANT_INVALID', async () => {
    for (const missing of ['x-allye-grant-id', 'x-allye-mcp-resource']) {
      const { guard, context } = build({ headers: { [missing]: undefined } });
      await expect(rejection(context, guard)).resolves.toEqual({ status: 401, code: 'MCP_GRANT_INVALID' });
    }
  });

  it('AC-05 a delegated request to a route outside the allowlist is 403 MCP_FORBIDDEN even with a valid service token', async () => {
    const { guard, context, delegation } = build({ handler: AuthController.prototype.login });
    await expect(rejection(context, guard)).resolves.toEqual({ status: 403, code: 'MCP_FORBIDDEN' });
    expect(delegation.resolveVerified).not.toHaveBeenCalled();
  });

  // ALY-222 AC-09: mock-level case; the service-level proof is in mcp-delegation.service.spec.ts
  it('AC-05 a team the user does not hold is 403 MCP_FORBIDDEN, passed through from the verified resolution', async () => {
    const resolve = jest.fn().mockRejectedValue(new AuthBoundaryError('MCP_FORBIDDEN'));
    const { guard, context } = build({ headers: { 'x-team-id': 'foreign-team' }, resolve });
    await expect(rejection(context, guard)).resolves.toEqual({ status: 403, code: 'MCP_FORBIDDEN' });
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ requestedTeamId: 'foreign-team' }));
  });

  it('AC-05 a grant or resource the user does not hold is 401 MCP_GRANT_INVALID, passed through from the verified resolution', async () => {
    const resolve = jest.fn().mockRejectedValue(new AuthBoundaryError('MCP_GRANT_INVALID'));
    const { guard, context } = build({ headers: { 'x-allye-mcp-resource': 'https://other.example.test/mcp' }, resolve });
    await expect(rejection(context, guard)).resolves.toEqual({ status: 401, code: 'MCP_GRANT_INVALID' });
  });
});
