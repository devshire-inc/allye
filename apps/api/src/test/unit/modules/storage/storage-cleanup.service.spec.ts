/**
 * ALY-40.1 — AC-09: orphan cleanup. StorageCleanupService does not exist yet, so it is loaded with a
 * dynamic require inside the test: the suite compiles and fails on an explicit assertion.
 *
 * Pinned contract:
 *   new StorageCleanupService(configService, repository)
 *   repository.findRegisteredStoragePaths(paths: string[]): Promise<string[]>  // registered subset
 *   run(): removes bucket objects that are unregistered AND older than 24h (object created_at);
 *   fail closed: any listing/lookup error or missing created_at removes nothing.
 */
const mockStorage = { from: jest.fn() };
jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => ({ storage: mockStorage })),
}));

const HOUR = 3600 * 1000;
const NOW = new Date('2026-06-01T12:00:00Z').getTime();

function loadService(): any {
  let mod: any;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('../../../../modules/storage/storage-cleanup.service');
  } catch {
    mod = null;
  }
  expect(mod?.StorageCleanupService).toBeDefined(); // red until src/modules/storage/storage-cleanup.service.ts exists
  return mod.StorageCleanupService;
}

describe('StorageCleanupService (AC-09)', () => {
  let remove: jest.Mock;
  let list: jest.Mock;
  let repo: Record<string, jest.Mock>;
  let registered: string[];

  /**
   * Flat object map -> Supabase-like folder listing (folders have id null). A listing without
   * options is capped at 100 entries like Supabase; `{limit, offset}` pages it.
   * `undefined` created_at models an object without metadata.
   */
  const installBucket = (objects: Record<string, Date | undefined>, listError?: { message: string }) => {
    remove = jest.fn().mockResolvedValue({ data: [], error: null });
    list = jest.fn(async (prefix: string, opts?: { limit?: number; offset?: number }) => {
      if (listError) return { data: null, error: listError };
      const base = prefix ? `${prefix}/` : '';
      const children = new Map<string, { name: string; id: string | null; created_at?: string }>();
      for (const [path, created] of Object.entries(objects)) {
        if (!path.startsWith(base)) continue;
        const rest = path.slice(base.length).split('/');
        if (rest.length === 1) {
          children.set(rest[0], { name: rest[0], id: path, ...(created ? { created_at: created.toISOString() } : {}) });
        } else {
          children.set(rest[0], { name: rest[0], id: null });
        }
      }
      const all = [...children.values()];
      const offset = opts?.offset ?? 0;
      const limit = opts?.limit ?? 100;
      return { data: all.slice(offset, offset + limit), error: null };
    });
    mockStorage.from.mockReturnValue({ list, remove });
  };

  const removedPaths = (): string[] => remove.mock.calls.flatMap((c) => c[0] as string[]);

  const make = () => {
    const Cls = loadService();
    const config = { get: jest.fn((k: string) => (k.startsWith('SUPABASE') ? 'x' : undefined)) };
    return new Cls(config, repo);
  };

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    registered = [];
    repo = {
      findRegisteredStoragePaths: jest.fn(async (paths: string[]) => paths.filter((p) => registered.includes(p))),
    };
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('removes unregistered objects older than 24h and keeps young or registered ones', async () => {
    installBucket({
      't1/task/e1/old-orphan.png': new Date(NOW - 30 * HOUR),
      't1/task/e1/young-orphan.png': new Date(NOW - 2 * HOUR),
      't1/task/e1/old-registered.png': new Date(NOW - 72 * HOUR),
    });
    registered = ['t1/task/e1/old-registered.png'];

    await make().run();

    expect(removedPaths()).toEqual(['t1/task/e1/old-orphan.png']);
  });

  it('never removes registered objects, however old', async () => {
    installBucket({ 't1/task/e1/a.png': new Date(NOW - 400 * HOUR) });
    registered = ['t1/task/e1/a.png'];

    await make().run();

    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps an unregistered object of exactly 24h', async () => {
    installBucket({ 't1/task/e1/edge.png': new Date(NOW - 24 * HOUR) });

    await make().run();

    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps an object without created_at', async () => {
    installBucket({ 't1/task/e1/nometa.png': undefined, 't1/task/e1/old.png': new Date(NOW - 30 * HOUR) });

    await make().run();

    expect(removedPaths()).toEqual(['t1/task/e1/old.png']);
  });

  it('fails closed when the registered-paths lookup rejects: nothing is removed', async () => {
    installBucket({ 't1/task/e1/old.png': new Date(NOW - 30 * HOUR) });
    repo.findRegisteredStoragePaths.mockRejectedValue(new Error('db down'));

    await make().run().catch(() => undefined);

    expect(repo.findRegisteredStoragePaths).toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('fails closed when the bucket listing returns an error: nothing is removed', async () => {
    installBucket({ 't1/task/e1/old.png': new Date(NOW - 30 * HOUR) }, { message: 'list failed' });

    await make().run().catch(() => undefined);

    expect(list).toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it('pages through listings of more than 100 objects', async () => {
    const objects: Record<string, Date> = {};
    for (let i = 0; i < 250; i++) objects[`t1/task/e1/o-${String(i).padStart(3, '0')}.png`] = new Date(NOW - 30 * HOUR);
    installBucket(objects);

    await make().run();

    expect(removedPaths()).toHaveLength(250);
    expect(new Set(removedPaths()).size).toBe(250);
  });
});
