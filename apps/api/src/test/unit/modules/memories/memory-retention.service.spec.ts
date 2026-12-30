import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { MemoryRetentionService, MEMORY_RETENTION_CONFIG } from '../../../../modules/memories/memory-retention.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { getMemoryRetentionMode } from '../../../../config/environments.js';
import { MemoryAccessQueueService } from '../../../../modules/memories/memory-access-queue.service.js';
import { DEFAULT_RETENTION_PARAMS } from '../../../../modules/memories/retention-score.util.js';

const createMockPrismaService = () => ({
  memory: {
    findMany: jest.fn(),
    updateMany: jest.fn(),
  },
});

const createMockConfigService = (overrides: Record<string, unknown> = {}) => ({
  get: jest.fn((key: string) => overrides[key]),
});

/** Builds a candidate row shape as returned by the pre-filtered findMany(). */
function buildCandidate(overrides: Partial<{
  id: string;
  user_id: string;
  created_at: Date;
  last_accessed: Date;
  priority_score: number;
  access_count: number;
  sector: string;
  pinned: boolean;
}> = {}) {
  const now = new Date();
  return {
    id: 'mem-1',
    user_id: 'user-1',
    created_at: new Date(now.getTime() - 200 * 24 * 60 * 60 * 1000),
    last_accessed: new Date(now.getTime() - 120 * 24 * 60 * 60 * 1000),
    priority_score: 0.1,
    access_count: 1,
    sector: 'knowledge',
    pinned: false,
    ...overrides,
  };
}

describe('MemoryRetentionService', () => {
  let service: MemoryRetentionService;
  let prisma: ReturnType<typeof createMockPrismaService>;
  let configService: ReturnType<typeof createMockConfigService>;

  const buildService = async (configOverrides: Record<string, unknown> = {}) => {
    prisma = createMockPrismaService();
    configService = createMockConfigService(configOverrides);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        MemoryRetentionService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: configService },
      ],
    }).compile();

    return module.get<MemoryRetentionService>(MemoryRetentionService);
  };

  beforeEach(async () => {
    service = await buildService();
  });

  const DAY = 24 * 60 * 60 * 1000;
  const originalMode = process.env.MEMORY_RETENTION_MODE;
  afterEach(() => {
    if (originalMode === undefined) delete process.env.MEMORY_RETENTION_MODE;
    else process.env.MEMORY_RETENTION_MODE = originalMode;
  });

  describe('getMemoryRetentionMode()', () => {
    it('defaults to report and fails safe on anything but archive', () => {
      delete process.env.MEMORY_RETENTION_MODE;
      expect(getMemoryRetentionMode()).toBe('report');
      for (const bad of ['', 'ARCHIVE_NOW', 'true', 'delete', '1']) {
        process.env.MEMORY_RETENTION_MODE = bad;
        expect(getMemoryRetentionMode()).toBe('report');
      }
      for (const inexact of [' Archive ', 'ARCHIVE', 'Archive', 'archive ']) {
        process.env.MEMORY_RETENTION_MODE = inexact;
        expect(getMemoryRetentionMode()).toBe('report');
      }
      process.env.MEMORY_RETENTION_MODE = 'archive';
      expect(getMemoryRetentionMode()).toBe('archive');
    });
  });

  describe('archiveStaleMemories()', () => {
    it('reports zero counts when nothing is found', async () => {
      prisma.memory.findMany.mockResolvedValue([]);
      const result = await service.archiveStaleMemories();
      expect(result).toEqual({ mode: 'report', examined: 0, eligible: 0, archived: 0, capped: false, pages: 1, accessQueueDrops: 0 });
      expect(prisma.memory.updateMany).not.toHaveBeenCalled();
    });

    it('report mode (default) counts eligible rows but never writes', async () => {
      prisma.memory.findMany.mockResolvedValue([
        buildCandidate({ id: 'mem-1' }),
        buildCandidate({ id: 'mem-2' }),
      ]);
      const result = await service.archiveStaleMemories();
      expect(result).toEqual({ mode: 'report', examined: 2, eligible: 2, archived: 0, capped: false, pages: 1, accessQueueDrops: 0 });
      expect(prisma.memory.updateMany).not.toHaveBeenCalled();
    });

    it('archive mode archives eligible rows', async () => {
      process.env.MEMORY_RETENTION_MODE = 'archive';
      prisma.memory.findMany.mockResolvedValue([buildCandidate({ id: 'mem-1' }), buildCandidate({ id: 'mem-2' })]);
      prisma.memory.updateMany.mockResolvedValue({ count: 2 });
      const result = await service.archiveStaleMemories();
      expect(result).toEqual({ mode: 'archive', examined: 2, eligible: 2, archived: 2, capped: false, pages: 1, accessQueueDrops: 0 });
      expect(prisma.memory.updateMany).toHaveBeenCalledWith({
        where: expect.objectContaining({
          id: { in: ['mem-1', 'mem-2'] },
          archived_at: null,
          invalidated_at: null,
          last_accessed: { lt: expect.any(Date) },
        }),
        data: { archived_at: expect.any(Date), updated_at: expect.any(Date) },
      });
    });

    it('re-checks the pinned/preferences exemption in the UPDATE guard (race between select and update)', async () => {
      process.env.MEMORY_RETENTION_MODE = 'archive';
      prisma.memory.findMany.mockResolvedValue([buildCandidate({ id: 'mem-1' }), buildCandidate({ id: 'mem-2' })]);
      // mem-2 was pinned after the select: the guarded UPDATE only matches one row.
      prisma.memory.updateMany.mockResolvedValue({ count: 1 });
      const result = await service.archiveStaleMemories();
      const where = prisma.memory.updateMany.mock.calls[0][0].where;
      expect(where.NOT).toEqual({ OR: [{ sector: 'preferences' }, { pinned: true }] });
      expect(where.OR).toEqual([{ scope: { not: 'team' } }, { team_id: null }, { team: { deleted_at: null } }]);
      expect(result.eligible).toBe(2);
      expect(result.archived).toBe(1);
    });

    it('keeps date pre-filters and exemptions, and drops the priority and access pre-filters', async () => {
      prisma.memory.findMany.mockResolvedValue([]);
      await service.archiveStaleMemories();
      const call = prisma.memory.findMany.mock.calls[0][0];
      expect(call.where).toEqual({
        archived_at: null,
        invalidated_at: null,
        last_accessed: { lt: expect.any(Date) },
        created_at: { lt: expect.any(Date) },
        NOT: { OR: [{ sector: 'preferences' }, { pinned: true }] },
        OR: [{ scope: { not: 'team' } }, { team_id: null }, { team: { deleted_at: null } }],
      });
      expect(call.where).not.toHaveProperty('priority_score');
      expect(call.where).not.toHaveProperty('access_count');
      expect(call.orderBy).toEqual([{ last_accessed: 'asc' }, { id: 'asc' }]);
      expect(call.take).toBe(MEMORY_RETENTION_CONFIG.pageSize);
    });

    it('selects a high-priority, frequently accessed row when its score is below the threshold (no old pre-filter)', async () => {
      // Score is decided by computeRetentionScore only; very old, priority 0.5 -> low score.
      process.env.MEMORY_RETENTION_MODE = 'archive';
      const old = buildCandidate({ id: 'old', priority_score: 0.5, access_count: 10, created_at: new Date(Date.now() - 1000 * DAY), last_accessed: new Date(Date.now() - 400 * DAY) });
      prisma.memory.findMany.mockResolvedValue([old]);
      prisma.memory.updateMany.mockResolvedValue({ count: 1 });
      const result = await service.archiveStaleMemories();
      expect(result.eligible).toBe(1);
      expect(result.archived).toBe(1);
    });

    it('does not select a row scoring above the threshold', async () => {
      process.env.MEMORY_RETENTION_MODE = 'archive';
      prisma.memory.findMany.mockResolvedValue([
        buildCandidate({ id: 'strong', created_at: new Date(Date.now() - 31 * DAY), priority_score: 0.9 }),
      ]);
      const result = await service.archiveStaleMemories();
      expect(result.eligible).toBe(0);
      expect(prisma.memory.updateMany).not.toHaveBeenCalled();
    });

    it('hard-keeps a row whose last_accessed is inside the policy window even if the query returned it', async () => {
      process.env.MEMORY_RETENTION_MODE = 'archive';
      prisma.memory.findMany.mockResolvedValue([
        buildCandidate({ id: 'read-by-teammate', priority_score: 0, access_count: 0, created_at: new Date(Date.now() - 1000 * DAY), last_accessed: new Date(Date.now() - 5 * DAY) }),
      ]);
      const result = await service.archiveStaleMemories();
      expect(result.eligible).toBe(0);
      expect(prisma.memory.updateMany).not.toHaveBeenCalled();
    });

    it('archives at most the per-run cap and flags capped', async () => {
      process.env.MEMORY_RETENTION_MODE = 'archive';
      const page = Array.from({ length: 150 }, (_, i) => buildCandidate({ id: `m-${i}` }));
      prisma.memory.findMany.mockResolvedValue(page);
      prisma.memory.updateMany.mockImplementation(async ({ where }: any) => ({ count: where.id.in.length }));
      const result = await service.archiveStaleMemories();
      expect(MEMORY_RETENTION_CONFIG.maxArchivePerRun).toBe(100);
      expect(result.archived).toBe(100);
      expect(result.eligible).toBe(150);
      expect(result.capped).toBe(true);
      expect(prisma.memory.updateMany.mock.calls[0][0].where.id.in).toHaveLength(100);
    });

    it('pages by keyset cursor and stops at the page budget with capped true', async () => {
      // every page full of rows that are NOT eligible, so examined rows are bounded by the budget alone
      const full = (n: number) =>
        Array.from({ length: MEMORY_RETENTION_CONFIG.pageSize }, (_, i) =>
          buildCandidate({ id: `p${n}-${i}`, priority_score: 0.9, created_at: new Date(Date.now() - 31 * DAY) }),
        );
      let n = 0;
      prisma.memory.findMany.mockImplementation(async () => full(n++));
      const result = await service.archiveStaleMemories();
      expect(result.pages).toBe(MEMORY_RETENTION_CONFIG.maxPages);
      expect(result.examined).toBe(MEMORY_RETENTION_CONFIG.maxPages * MEMORY_RETENTION_CONFIG.pageSize);
      expect(result.capped).toBe(true);
      const second = prisma.memory.findMany.mock.calls[1][0];
      expect(second.where.AND ?? second.where.OR).toBeDefined();
      expect(JSON.stringify(second.where)).toContain(`p0-${MEMORY_RETENTION_CONFIG.pageSize - 1}`);
    });
  });

  describe('runScheduledCleanup()', () => {
    it('runs a report and does not throw', async () => {
      prisma.memory.findMany.mockResolvedValue([buildCandidate({ id: 'mem-1' })]);
      await service.runScheduledCleanup();
      expect(prisma.memory.updateMany).not.toHaveBeenCalled();
    });
  });
  // AC-21 / AC-27: access-queue drops are part of the report, and a teammate's read
  // (through the real queue) keeps a team memory out of the sweep.
  describe('access queue integration', () => {
    const NOW = Date.now();
    const daysAgo = (d: number) => new Date(NOW - d * DAY);

    interface Row {
      id: string;
      user_id: string;
      scope: 'personal' | 'team';
      team_id: string | null;
      created_at: Date;
      last_accessed: Date;
      priority_score: number;
      access_count: number;
    }

    function world(rows: Row[]) {
      const fakeRepo = {
        applyAccessBatch: jest.fn(async (reader: any, entries: any[]) => {
          const applied: string[] = [];
          for (const e of entries) {
            const row = rows.find((r) => r.id === e.id);
            const visible =
              row &&
              ((row.scope === 'personal' && row.user_id === reader.userId) ||
                (row.scope === 'team' && row.team_id !== null && reader.teamIds.includes(row.team_id)));
            if (!row || !visible) continue;
            row.access_count += e.count;
            if (e.lastAccessedAt > row.last_accessed) row.last_accessed = e.lastAccessedAt;
            applied.push(e.id);
          }
          return { applied, contended: [] as string[] };
        }),
      };
      const queue = new MemoryAccessQueueService(fakeRepo as any);
      const p = createMockPrismaService();
      p.memory.findMany.mockImplementation(async ({ where }: any) => {
        const lt: Date = (where.AND ? where.AND[0] : where).last_accessed.lt;
        return rows.filter((r) => r.last_accessed < lt).map((r) => ({ ...r }));
      });
      const svc = new MemoryRetentionService(p as any, createMockConfigService() as any, queue);
      return { queue, svc };
    }

    const aged = (id: string, over: Partial<Row> = {}): Row => ({
      id,
      user_id: 'author',
      scope: 'team',
      team_id: 'team-1',
      created_at: daysAgo(400),
      last_accessed: daysAgo(300),
      priority_score: 0.1,
      access_count: 0,
      ...over,
    });
    const teammate = { userId: 'mate', tenantId: 't', teamIds: ['team-1'] };

    it('control: nobody read the aged team memory, so the sweep selects it (report only)', async () => {
      const rows = [aged('team-mem')];
      const { svc } = world(rows);
      const report = await svc.archiveStaleMemories();
      expect(report.mode).toBe('report');
      expect(report.eligible).toBe(1);
      expect(report.archived).toBe(0);
    });

    it('a teammate read of a team memory, flushed by the queue, keeps it out of the sweep although the author never touched it', async () => {
      const rows = [aged('team-mem'), aged('other-mem')];
      const { queue, svc } = world(rows);

      queue.record(teammate, ['team-mem']);
      await queue.flush();

      expect(rows[0].last_accessed.getTime()).toBeGreaterThan(daysAgo(1).getTime());
      const report = await svc.archiveStaleMemories();
      expect(report.eligible).toBe(1); // only the untouched one
      expect(report.examined).toBe(1);
    });

    it('a reader who cannot see the memory does not refresh it (still selected)', async () => {
      const rows = [aged('team-mem')];
      const { queue, svc } = world(rows);

      queue.record({ userId: 'outsider', tenantId: 't', teamIds: ['team-9'] }, ['team-mem']);
      await queue.flush();

      expect((await svc.archiveStaleMemories()).eligible).toBe(1);
    });

    it('puts the access queue drops since the last report in the report, then resets them', async () => {
      const rows = [aged('team-mem')];
      const { queue, svc } = world(rows);
      (queue as any).repo.applyAccessBatch.mockRejectedValue(new Error('db'));
      queue.record(teammate, ['a', 'b', 'c']);
      await queue.flush();
      await queue.flush(); // retried once, then dropped

      expect((await svc.archiveStaleMemories()).accessQueueDrops).toBe(3);
      expect((await svc.archiveStaleMemories()).accessQueueDrops).toBe(0);
    });
  });
});
