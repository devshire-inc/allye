import { McpGrantCheckController } from '../../../../modules/oauth/mcp-grant-check.controller.js';
import type { McpDelegationService } from '../../../../access/permissions/mcp-delegation.service.js';

describe('McpGrantCheckController requestId plumbing', () => {
  it('passes the validated request id to checkGrant', async () => {
    const servicePrincipal = { clientId: 'svc', resource: 'internal', scopes: ['mcp:delegate'], expiresAt: 1 };
    const delegation = {
      checkGrant: jest.fn().mockResolvedValue({
        principal: { grantId: 'g', userId: 'u', tenantId: 't', clientId: 'c', resource: 'r', scopes: ['mcp:tools'], teamIds: [] },
        expiresAt: new Date('2026-12-31T00:00:00Z'),
      }),
    };
    const controller = new McpGrantCheckController(delegation as unknown as McpDelegationService);
    const request = { requestId: 'r-1', headers: {}, rawHeaders: [], mcpServicePrincipal: servicePrincipal };

    await controller.check({ grant_id: 'grant-1', resource: 'https://mcp.example.test/mcp' }, request as never);

    expect(delegation.checkGrant).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'r-1', grantId: 'grant-1' }));
  });
});
