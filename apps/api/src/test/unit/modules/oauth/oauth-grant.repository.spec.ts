import { OAuthGrantRepository } from '../../../../modules/oauth/infrastructure/oauth-grant.repository.js';
import type { OAuthTransactionService } from '../../../../modules/oauth/infrastructure/oauth-transaction.service.js';
import type { GrantActor } from '../../../../modules/oauth/oauth-contracts.js';

/**
 * ALY-193.7 grant cascade (D-17, BR-08, BR-11, AC-20, AC-23 unit side): OAuthGrantRepository.revoke revokes every
 * active hook credential bound to the grant, in the same OAuth transaction, only when the grant row itself was
 * revoked, and writes one HOOK_CREDENTIAL_REVOKED audit per credential with the 193.2 contract. Real-DB proof of
 * the same behavior is CI-only (hook-credentials.db.cascade.integration.spec.ts).
 */
const GRANT_ID = 'grant-1';
const grantRow = {
  id: GRANT_ID,
  userId: 'owner-1',
  tenantId: 'tenant-1',
  clientId: 'client-1',
  resource: 'https://mcp.example.test/mcp',
  scopes: ['mcp:tools'],
  createdAt: new Date('2026-10-01T00:00:00Z'),
  expiresAt: new Date('2026-12-30T00:00:00Z'),
  revokedAt: new Date('2026-10-22T00:00:00Z'),
  revokedBy: 'actor-1',
  revokeReason: 'user_request',
};

type QueryCall = [string, unknown[] | undefined];

function setup(options: { grantUpdated: boolean; credentials?: Array<{ id: string; user_id: string; tenant_id: string }> }) {
  const order: string[] = [];
  let depth = 0; // nested tx.run joins the outer transaction, like OAuthTransactionService
  const query = jest.fn(async (sql: string) => {
    if (depth === 0) throw new Error('query outside tx.run');
    if (/^\s*UPDATE oauth_grants/.test(sql)) return { rows: options.grantUpdated ? [grantRow] : [], rowCount: options.grantUpdated ? 1 : 0 };
    if (/^\s*UPDATE hook_credentials/.test(sql)) return { rows: options.credentials ?? [], rowCount: (options.credentials ?? []).length };
    return { rows: [], rowCount: 0 };
  });
  const tx = {
    run: jest.fn(async (operation: () => Promise<unknown>) => {
      depth += 1;
      try { return await operation(); } finally { depth -= 1; if (depth === 0) order.push('commit'); }
    }),
    query,
    markGrantRevocation: jest.fn(() => { order.push('markGrantRevocation'); }),
    getActor: jest.fn(() => ({ userId: null, correlationId: '', reason: 'security' })),
  };
  const repository = new OAuthGrantRepository(tx as unknown as OAuthTransactionService);
  const calls = () => query.mock.calls as unknown as QueryCall[];
  return { repository, tx, calls };
}

const hookAudits = (calls: QueryCall[]) =>
  calls.filter(([sql, params]) => /INSERT INTO audit_logs/.test(sql) && params?.[1] === 'HOOK_CREDENTIAL_REVOKED');
const hookCascades = (calls: QueryCall[]) => calls.filter(([sql]) => /hook_credentials/.test(sql));

describe('OAuthGrantRepository.revoke hook credential cascade (ALY-193.7)', () => {
  const actor: GrantActor = { userId: 'actor-1', correlationId: 'corr-1', reason: 'user_request' };

  it('revokes the active credentials bound to the grant with reason grant_revoked, the grant instant and the actor, inside the same transaction', async () => {
    const { repository, tx, calls } = setup({ grantUpdated: true, credentials: [{ id: 'cred-1', user_id: 'owner-1', tenant_id: 'tenant-1' }] });

    await repository.revoke(GRANT_ID, actor);

    expect(tx.run).toHaveBeenCalledTimes(1);
    const cascades = hookCascades(calls());
    expect(cascades).toHaveLength(1);
    const [sql, params] = cascades[0];
    expect(sql).toMatch(/^\s*UPDATE hook_credentials/);
    expect(sql).toMatch(/revoke_reason\s*=\s*'grant_revoked'/);
    expect(sql).toMatch(/mcp_grant_id\s*=\s*\$1/);
    expect(sql).toMatch(/revoked_at IS NULL/);
    // same instant as the grant: read back from the grant row this transaction just revoked
    expect(sql).toMatch(/SELECT revoked_at FROM oauth_grants WHERE id\s*=\s*\$1/);
    expect(sql).toMatch(/RETURNING id, user_id, tenant_id/);
    expect(params).toEqual([GRANT_ID, 'actor-1']);
    // the cascade follows the grant update, inside the transaction
    const sqls = calls().map(([s]) => s);
    expect(sqls.findIndex((s) => /UPDATE oauth_grants/.test(s))).toBeLessThan(sqls.findIndex((s) => /UPDATE hook_credentials/.test(s)));
  });

  it('writes one HOOK_CREDENTIAL_REVOKED audit per revoked credential with exactly the 193.2 contract', async () => {
    const credentials = [
      { id: 'cred-1', user_id: 'owner-1', tenant_id: 'tenant-1' },
      { id: 'cred-2', user_id: 'owner-1', tenant_id: 'tenant-1' },
    ];
    const { repository, calls } = setup({ grantUpdated: true, credentials });

    await repository.revoke(GRANT_ID, actor);

    const audits = hookAudits(calls());
    expect(audits).toHaveLength(2);
    audits.forEach(([sql, params], index) => {
      expect(sql).toMatch(/INSERT INTO audit_logs\(id,action,entity,entity_id,metadata,resource,tenant_id,user_id\)/);
      const [id, action, entity, entityId, metadata, resource, tenantId, userId] = params as string[];
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      expect(action).toBe('HOOK_CREDENTIAL_REVOKED');
      expect(entity).toBe('hook_credential');
      expect(entityId).toBe(credentials[index].id);
      expect(resource).toBe('hook_credentials');
      expect(tenantId).toBe('tenant-1');
      expect(userId).toBe('owner-1');
      expect(JSON.parse(metadata)).toStrictEqual({
        credentialId: credentials[index].id,
        reason: 'grant_revoked',
        actorUserId: 'actor-1',
        tenantId: 'tenant-1',
        userId: 'owner-1',
      });
    });
    expect(new Set(audits.map(([, params]) => (params as string[])[0])).size).toBe(2);
  });

  it('records a null actor when the revocation has no acting user (client revocation endpoint, refresh replay)', async () => {
    const { repository, calls } = setup({ grantUpdated: true, credentials: [{ id: 'cred-1', user_id: 'owner-1', tenant_id: 'tenant-1' }] });

    await repository.revoke(GRANT_ID, { userId: null, correlationId: 'corr-2', reason: 'refresh_replay' });

    expect(hookCascades(calls())[0][1]).toEqual([GRANT_ID, null]);
    const [, params] = hookAudits(calls())[0];
    expect(JSON.parse((params as string[])[4]).actorUserId).toBeNull();
  });

  it('keeps the grant audit and writes no credential audit when no credential was active', async () => {
    const { repository, tx, calls } = setup({ grantUpdated: true, credentials: [] });

    await repository.revoke(GRANT_ID, actor);

    expect(hookCascades(calls())).toHaveLength(1);
    expect(hookAudits(calls())).toHaveLength(0);
    expect(calls().filter(([, params]) => params?.[1] === 'OAUTH_GRANT_REVOKED')).toHaveLength(1);
    expect(tx.markGrantRevocation).toHaveBeenCalledTimes(1);
  });

  it('touches no credential when the grant was already revoked (no grant row updated)', async () => {
    const { repository, tx, calls } = setup({ grantUpdated: false });

    await repository.revoke(GRANT_ID, actor);

    expect(hookCascades(calls())).toHaveLength(0);
    expect(hookAudits(calls())).toHaveLength(0);
    expect(tx.markGrantRevocation).not.toHaveBeenCalled();
  });

  it('grant expiry revokes nothing: only revoke() writes to hook_credentials', async () => {
    const { repository, calls } = setup({ grantUpdated: true });
    await (repository as unknown as { tx: { run: (op: () => Promise<unknown>) => Promise<unknown> } }).tx.run(async () => {
      await repository.find(GRANT_ID);
      await repository.create({ ...grantRow, revokedAt: null, revokedBy: null, revokeReason: null });
      await repository.listOwned('owner-1', 'tenant-1', undefined, 10);
      await repository.requireActive(GRANT_ID).catch(() => undefined);
    });

    expect(hookCascades(calls())).toHaveLength(0);
  });
});

describe('OAuthGrantRepository.listActiveGrantIdsForUser (ALY-99.3)', () => {
  it('selects the ids of the user\'s unrevoked grants across tenants with a parameterised query', async () => {
    const { repository, tx, calls } = setup({ grantUpdated: false });
    tx.query.mockImplementationOnce(async () => ({ rows: [{ id: 'g1' }, { id: 'g2' }], rowCount: 2 }) as never);

    await expect(repository.listActiveGrantIdsForUser('owner-1')).resolves.toEqual(['g1', 'g2']);

    const [sql, params] = calls()[0];
    expect(sql).toMatch(/^\s*SELECT id FROM oauth_grants WHERE user_id\s*=\s*\$1 AND revoked_at IS NULL/);
    expect(sql).toContain('($2::text IS NULL OR tenant_id=$2)');
    expect(params).toEqual(['owner-1', null]);
  });

  it('filters by tenant with a bound parameter when a tenant is given (ALY-214)', async () => {
    const { repository, tx, calls } = setup({ grantUpdated: false });
    tx.query.mockImplementationOnce(async () => ({ rows: [{ id: 'gA' }], rowCount: 1 }) as never);

    await expect(repository.listActiveGrantIdsForUser('owner-1', 'tenant-A')).resolves.toEqual(['gA']);

    const [sql, params] = calls()[0];
    expect(sql).not.toContain('tenant-A');
    expect(params).toEqual(['owner-1', 'tenant-A']);
  });
});
