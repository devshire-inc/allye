import { StorageService } from '../../../../modules/storage/storage.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});

const mockRemove = jest.fn();
const mockCreateSignedUrl = jest.fn();
jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => ({
    storage: { from: jest.fn(() => ({ remove: mockRemove, createSignedUrl: mockCreateSignedUrl })) },
  })),
}));

/**
 * ALY-221.2 (AC-04, app half): two attachment rows share one storage path under different entities (the
 * rewrite points each content row at its own entity's attachment). Deleting one keeps the stored object and
 * leaves the other attachment resolvable; deleting the last one removes the object.
 */
describe('StorageService shared storage path (ALY-221 AC-04)', () => {
  const tenantId = 'tenant-1';
  const teamId = 'team-1';
  const userId = 'user-1';
  const ctx = { tenantId, userId, teamId, teamIds: [teamId], source: 'web' as const };
  const path = 'tenant-1/task/item-1/file.png';

  type Row = { id: string; tenant_id: string; team_id: string; entity_type: string; entity_id: string; created_by: string; storage_path: string; mime_type: string };
  let rows: Row[];
  let service: StorageService;

  const makeRow = (id: string, entityType: string, entityId: string): Row => ({
    id,
    tenant_id: tenantId,
    team_id: teamId,
    entity_type: entityType,
    entity_id: entityId,
    created_by: userId,
    storage_path: path,
    mime_type: 'image/png',
  });

  beforeEach(() => {
    mockRemove.mockReset().mockResolvedValue({ error: null });
    mockCreateSignedUrl.mockReset().mockResolvedValue({ data: { signedUrl: 'https://signed/x' }, error: null });
    rows = [makeRow('att-a', 'task', 'item-1'), makeRow('att-b', 'spec', 'spec-1')];
    const repository = {
      findById: jest.fn(async (id: string) => rows.find(r => r.id === id) ?? null),
      findByEntity: jest.fn(async (_t: string, type: string, id: string) => rows.filter(r => r.entity_type === type && r.entity_id === id)),
      countOthersWithStoragePath: jest.fn(async (p: string, excludeId: string) => rows.filter(r => r.storage_path === p && r.id !== excludeId).length),
      delete: jest.fn(async (id: string) => {
        rows = rows.filter(r => r.id !== id);
      }),
    };
    const access = {
      resolveTargetProject: jest.fn().mockResolvedValue({ id: 'proj-1', team_id: teamId }),
      assertCanRead: jest.fn().mockResolvedValue(undefined),
      assertCanWrite: jest.fn().mockResolvedValue(undefined),
    };
    const config = {
      get: jest.fn((key: string) =>
        key === 'SUPABASE_URL' ? 'https://test.supabase.co' : key === 'SUPABASE_SERVICE_ROLE_KEY' ? 'service-key' : undefined,
      ),
    };
    service = new StorageService(config as never, repository as never, access as never, { assertRoomEarly: jest.fn(), assertRoom: jest.fn() } as never);
  });

  it('deleting one of two attachments sharing a path keeps the object and the other stays resolvable', async () => {
    await service.deleteAttachment(ctx, 'att-a');

    expect(mockRemove).not.toHaveBeenCalled();
    expect(rows.map(r => r.id)).toEqual(['att-b']);
    const signed = await service.signAttachment(ctx, 'att-b');
    expect(signed.id).toBe('att-b');
    expect(mockCreateSignedUrl).toHaveBeenCalledWith(path, expect.any(Number));
  });

  it('deleting the last attachment of the path removes the object', async () => {
    await service.deleteAttachment(ctx, 'att-a');
    await service.deleteAttachment(ctx, 'att-b');

    expect(mockRemove).toHaveBeenCalledTimes(1);
    expect(mockRemove).toHaveBeenCalledWith([path]);
    expect(rows).toHaveLength(0);
  });

  it('deleting every attachment of one entity keeps the object while another entity still references it', async () => {
    await service.deleteAttachmentsForEntity(tenantId, 'task', 'item-1');

    expect(mockRemove).not.toHaveBeenCalled();
    expect(rows.map(r => r.id)).toEqual(['att-b']);
    await expect(service.signAttachment(ctx, 'att-b')).resolves.toMatchObject({ id: 'att-b' });

    await service.deleteAttachmentsForEntity(tenantId, 'spec', 'spec-1');
    expect(mockRemove).toHaveBeenCalledWith([path]);
  });
});
