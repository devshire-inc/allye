/**
 * ALY-40.8 safety behaviors of the cleanup job: modes, path-shape safety, pre-removal re-check,
 * tenant rotation and reaping of attachment rows of deleted comments.
 */
const mockStorage = { from: jest.fn() };
jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => ({ storage: mockStorage })),
}));

import { StorageCleanupService } from '../../../../modules/storage/storage-cleanup.service.js';
import { LoggerService } from '../../../../common/logging/logger.service.js';

jest.spyOn(LoggerService, 'logError').mockImplementation(() => {});
jest.spyOn(LoggerService, 'logInfo').mockImplementation(() => {});

const OLD = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
type Listing = Record<string, Array<{ name: string; id: string | null; created_at?: string }>>;

describe('StorageCleanupService safety (ALY-40.8)', () => {
  let remove: jest.Mock;
  let list: jest.Mock;
  let repo: Record<string, jest.Mock>;

  const bucket = (listing: Listing) => {
    remove = jest.fn().mockResolvedValue({ data: [], error: null });
    list = jest.fn(async (prefix: string, opts?: { offset?: number }) => ({
      data: (opts?.offset ?? 0) === 0 ? (listing[prefix] ?? []) : [],
      error: null,
    }));
    mockStorage.from.mockReturnValue({ list, remove });
  };
  const make = (mode?: string) =>
    new StorageCleanupService(
      { get: jest.fn((k: string) => (k === 'STORAGE_CLEANUP_MODE' ? mode : 'x')) } as any,
      repo as any,
    );
  const oneOrphan: Listing = {
    '': [{ name: 't1', id: null }],
    t1: [{ name: 'task', id: null }],
    't1/task': [{ name: 'e1', id: null }],
    't1/task/e1': [{ name: 'a.png', id: 'o', created_at: OLD }],
  };

  beforeEach(() => {
    repo = {
      findRegisteredStoragePaths: jest.fn().mockResolvedValue([]),
      findOrphanCommentAttachments: jest.fn().mockResolvedValue([]),
      deleteManyByIds: jest.fn().mockResolvedValue(undefined),
    };
  });

  describe('STORAGE_CLEANUP_MODE', () => {
    it('delete (default and explicit) removes orphans', async () => {
      bucket(oneOrphan);
      await make().run();
      expect(remove).toHaveBeenCalledWith(['t1/task/e1/a.png']);
      remove.mockClear();
      await make('delete').run();
      expect(remove).toHaveBeenCalledWith(['t1/task/e1/a.png']);
    });

    it.each(['report', 'bogus'])('%s scans and logs but removes and deletes nothing', async (mode) => {
      bucket(oneOrphan);
      repo.findOrphanCommentAttachments.mockResolvedValue([{ id: 'r', tenant_id: 't1', storage_path: 'p' }]);
      await make(mode).run();
      expect(list).toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(repo.deleteManyByIds).not.toHaveBeenCalled();
    });

    it('off skips the run entirely', async () => {
      bucket(oneOrphan);
      await make('off').run();
      expect(list).not.toHaveBeenCalled();
      expect(repo.findOrphanCommentAttachments).not.toHaveBeenCalled();
    });
  });

  it('only touches objects at <tenant>/<type>/<id>/<name>.<image ext> depth', async () => {
    bucket({
      '': [{ name: 't1', id: null }, { name: 'stray.png', id: 'x', created_at: OLD }],
      t1: [{ name: 'task', id: null }, { name: 'x.png', id: 'y', created_at: OLD }],
      't1/task': [{ name: 'e1', id: null }],
      't1/task/e1': [
        { name: 'ok.png', id: 'o', created_at: OLD },
        { name: 'script.html', id: 'h', created_at: OLD },
        { name: 'sub', id: null },
      ],
      't1/task/e1/sub': [{ name: 'a.png', id: 'z', created_at: OLD }],
    });
    await make().run();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(['t1/task/e1/ok.png']);
  });

  it('re-checks registration right before removal and drops objects registered meanwhile', async () => {
    bucket(oneOrphan);
    repo.findRegisteredStoragePaths.mockResolvedValueOnce([]).mockResolvedValueOnce(['t1/task/e1/a.png']);
    await make().run();
    expect(repo.findRegisteredStoragePaths).toHaveBeenCalledTimes(2);
    expect(remove).not.toHaveBeenCalled();
  });

  it('skips a batch when the pre-removal lookup rejects', async () => {
    bucket(oneOrphan);
    repo.findRegisteredStoragePaths.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('db'));
    await make().run();
    expect(remove).not.toHaveBeenCalled();
  });

  it('rotates the starting tenant between runs', async () => {
    const tenant = (t: string) => ({ [t]: [{ name: 'task', id: null }], [`${t}/task`]: [{ name: 'e', id: null }],
      [`${t}/task/e`]: [{ name: 'a.png', id: 'o', created_at: OLD }] });
    bucket({ '': [{ name: 'ta', id: null }, { name: 'tb', id: null }], ...tenant('ta'), ...tenant('tb') });
    const service = make();
    // Rotation is observable through the order in which tenant prefixes are listed.
    await service.run();
    const first = list.mock.calls.filter(([p]) => p === 'ta' || p === 'tb').map(([p]) => p);
    list.mockClear();
    await service.run();
    const second = list.mock.calls.filter(([p]) => p === 'ta' || p === 'tb').map(([p]) => p);
    expect(first[0]).toBe('ta');
    expect(second[0]).toBe('tb');
  });

  describe('attachment rows of deleted comments', () => {
    it('reaps rows only, tenant-scoped, and removes no objects itself', async () => {
      bucket({});
      repo.findOrphanCommentAttachments.mockResolvedValue([
        { id: 'r1', tenant_id: 't1', storage_path: 't1/comment/c-1/a.png' },
        { id: 'r2', tenant_id: 't1', storage_path: 't1/comment/c-1/b.png' },
        { id: 'r3', tenant_id: 't2', storage_path: 't2/comment/c-2/c.png' },
      ]);
      await make().run();
      expect(repo.deleteManyByIds).toHaveBeenCalledWith('t1', ['r1', 'r2']);
      expect(repo.deleteManyByIds).toHaveBeenCalledWith('t2', ['r3']);
      expect(remove).not.toHaveBeenCalled();
    });

    it('a failing orphan-row lookup is logged and does not throw', async () => {
      bucket({});
      repo.findOrphanCommentAttachments.mockRejectedValue(new Error('db'));
      await expect(make().run()).resolves.toBeUndefined();
      expect(repo.deleteManyByIds).not.toHaveBeenCalled();
    });
  });
});
