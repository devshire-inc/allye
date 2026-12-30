import { PatService } from '../../../access/pat/pat.service.js';
import { LoggerService } from '../../../common/logging/logger.service.js';
import { AuditService } from '../../../modules/audit/audit.service.js';
import { AuditCleanupService } from '../../../modules/audit/services/audit-cleanup.service.js';

/** Login and permission review of 2026-12-26: one behaviour per finding that needs no database. */
describe('a new token leaves no fingerprint in the log', () => {
  afterEach(() => jest.restoreAllMocks());

  it('logs neither the stored hash nor the token', async () => {
    const logged: unknown[] = [];
    for (const level of ['logInfo', 'logDebug', 'logWarn', 'logError'] as const) {
      jest.spyOn(LoggerService, level).mockImplementation((...args: unknown[]) => void logged.push(args));
    }
    const create = jest.fn().mockResolvedValue({});
    const tx = { $queryRaw: async () => [], tenantUser: { findFirst: async () => ({ id: 'membership-1' }) }, authPat: { create } };
    const service = new PatService(
      { authPat: { count: jest.fn().mockResolvedValue(0) }, $transaction: async (work: (client: unknown) => unknown) => work(tx) } as never,
      { assertRoom: async () => undefined } as never,
    );

    const result = (await service.create('owner-1', 'tenant-1', { name: 'ci', scopes: ['read:projects'] } as never)) as { token: string };

    const stored = create.mock.calls[0][0].data as { hash: string };
    const text = JSON.stringify(logged);
    expect(stored.hash).toHaveLength(64);
    expect(text).not.toContain(stored.hash);
    expect(text).not.toContain(result.token);
  });
});

describe('a change of the audit settings is always recorded', () => {
  const config = { is_enabled: true, retention_days: 365, log_level: 'info' };
  const build = () => {
    const calls: string[] = [];
    const logs = { create: jest.fn(async () => void calls.push('entry')) };
    const configs = {
      findByTenant: jest.fn().mockResolvedValue({ ...config, is_enabled: false }),
      update: jest.fn(async () => void calls.push('update')),
    };
    return { calls, logs, configs, service: new AuditService(logs as never, configs as never, {} as never) };
  };

  it.each([
    ['auditing is switched off', { is_enabled: false }],
    ['auditing is already off', { retention_days: 30 }],
  ])('also when %s, and before the change', async (_name, change) => {
    const { calls, logs, service } = build();

    await service.updateAuditConfig('tenant-1', 'individual', change as never, 'admin-1');

    expect(calls).toEqual(['entry', 'update']);
    expect(logs.create).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'UPDATE_AUDIT_CONFIG', user_id: 'admin-1', tenant_id: 'tenant-1', resource: 'audit_config' }),
    );
  });

  it('a change that cannot be recorded is not made', async () => {
    const { logs, configs, service } = build();
    logs.create.mockRejectedValue(new Error('down'));

    await expect(service.updateAuditConfig('tenant-1', 'individual', { is_enabled: false } as never, 'admin-1')).rejects.toThrow();

    expect(configs.update).not.toHaveBeenCalled();
  });
});

describe('a manual cleanup of the audit log is always recorded (ALY-337 AC-14)', () => {
  const NOW = Date.parse('2026-12-28T12:00:00Z');
  beforeEach(() => void jest.useFakeTimers({ now: NOW }));
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const build = (config: object | null) => {
    jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => undefined);
    jest.spyOn(LoggerService, 'logWarn').mockImplementation(() => undefined);
    const calls: string[] = [];
    const logs = {
      create: jest.fn(async () => void calls.push('entry')),
      deleteOlderThan: jest.fn(async () => { calls.push('delete'); return 7; }),
    };
    const configs = { findByTenant: jest.fn().mockResolvedValue(config) };
    return { calls, logs, service: new AuditService(logs as never, configs as never, new AuditCleanupService(logs as never, configs as never)) };
  };

  it.each([true, false])('before it runs, with who, where, the days and the limit (auditing on: %s)', async (is_enabled) => {
    const { calls, logs, service } = build({ is_enabled, retention_days: 30 });

    await expect(service.cleanupOldLogs('tenant-1', 'individual', 'admin-1')).resolves.toBe(7);

    expect(calls).toEqual(['entry', 'delete']);
    const limit = new Date('2026-11-28T12:00:00Z');
    expect(logs.create).toHaveBeenCalledWith(expect.objectContaining({
      action: 'CLEANUP_AUDIT_LOGS', entity: 'tenant', entity_id: 'tenant-1', resource: 'audit_logs', user_id: 'admin-1', tenant_id: 'tenant-1',
      new_values: { retention_days: 30, older_than: limit.toISOString() },
    }));
    expect(logs.deleteOlderThan).toHaveBeenCalledWith('tenant-1', limit);
  });

  it('a cleanup that cannot be recorded deletes nothing', async () => {
    const { logs, service } = build({ is_enabled: true, retention_days: 30 });
    logs.create.mockRejectedValue(new Error('down'));

    await expect(service.cleanupOldLogs('tenant-1', 'individual', 'admin-1')).rejects.toThrow();

    expect(logs.deleteOlderThan).not.toHaveBeenCalled();
  });

  it('without settings nothing is deleted, so nothing is recorded', async () => {
    const { calls, service } = build(null);
    await expect(service.cleanupOldLogs('tenant-1', 'individual', 'admin-1')).resolves.toBe(0);
    expect(calls).toEqual([]);
  });
});
