import { ConfigService } from '@nestjs/config';
import { TeamRole } from '@prisma/client';
import { PrismaService } from '../../../../database/prisma.service.js';
import { MemoryRetentionService, MEMORY_RETENTION_CONFIG } from '../../../../modules/memories/memory-retention.service.js';
import {
  MemoryDbContext,
  MemorySeed,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
} from './harness.js';

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

/**
 * Retention against a real database (AC-21, D-07, D-23). The sweep is global, so assertions look
 * only at this context's rows. search_vector is not used.
 */
describeMemoryDb('memory retention (real DB)', () => {
  let ctx: MemoryDbContext;
  let seed: MemorySeed;
  let service: MemoryRetentionService;
  const originalMode = process.env.MEMORY_RETENTION_MODE;

  const archivedAt = async (id: string) =>
    (await ctx.prisma.memory.findUniqueOrThrow({ where: { id }, select: { archived_at: true } })).archived_at;

  beforeEach(async () => {
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, {
      users: ['owner', 'mate'],
      teams: ['t'],
      memberships: [
        { user: 'owner', team: 't', role: TeamRole.member },
        { user: 'mate', team: 't', role: TeamRole.member },
      ],
    });
    service = new MemoryRetentionService(ctx.prisma as unknown as PrismaService, {
      get: () => undefined,
    } as unknown as ConfigService);
  });

  afterEach(async () => {
    if (originalMode === undefined) delete process.env.MEMORY_RETENTION_MODE;
    else process.env.MEMORY_RETENTION_MODE = originalMode;
    await ctx.cleanup();
  });

  async function fixtures() {
    const old = { created_at: ago(400), last_accessed: ago(300) };
    const aged = await insertMemoryRow(ctx, { user_id: seed.users.owner, content: 'aged', ...old });
    const agedHighPriority = await insertMemoryRow(ctx, {
      user_id: seed.users.owner,
      content: 'aged, default priority, accessed',
      priority_score: 0.5,
      access_count: 5,
      created_at: ago(900),
      last_accessed: ago(800),
    });
    const readByTeammate = await insertMemoryRow(ctx, {
      user_id: seed.users.owner,
      team_id: seed.teams.t,
      scope: 'team',
      content: 'team memory read by a teammate inside the window',
      created_at: ago(400),
      last_accessed: ago(3),
    });
    const pinned = await insertMemoryRow(ctx, { user_id: seed.users.owner, content: 'pinned', pinned: true, ...old });
    const prefs = await insertMemoryRow(ctx, { user_id: seed.users.owner, content: 'prefs', sector: 'preferences', ...old });
    return { aged, agedHighPriority, readByTeammate, pinned, prefs };
  }

  it('report mode (default) archives nothing but counts the eligible rows', async () => {
    delete process.env.MEMORY_RETENTION_MODE;
    const f = await fixtures();
    const report = await service.archiveStaleMemories();
    expect(report.mode).toBe('report');
    expect(report.archived).toBe(0);
    expect(report.eligible).toBeGreaterThanOrEqual(2);
    for (const id of Object.values(f)) expect(await archivedAt(id)).toBeNull();
  });

  it('archive mode archives aged rows, keeps teammate-read, pinned and preferences rows', async () => {
    process.env.MEMORY_RETENTION_MODE = 'archive';
    const f = await fixtures();
    const report = await service.archiveStaleMemories();
    expect(report.mode).toBe('archive');
    expect(await archivedAt(f.aged)).not.toBeNull();
    expect(await archivedAt(f.agedHighPriority)).not.toBeNull();
    expect(await archivedAt(f.readByTeammate)).toBeNull();
    expect(await archivedAt(f.pinned)).toBeNull();
    expect(await archivedAt(f.prefs)).toBeNull();
  });

  it('archives at most the per-run cap', async () => {
    process.env.MEMORY_RETENTION_MODE = 'archive';
    const ids: string[] = [];
    // Oldest last_accessed first, so these sort ahead of any other rows in the sweep.
    for (let i = 0; i < MEMORY_RETENTION_CONFIG.maxArchivePerRun + 20; i += 1) {
      ids.push(
        await insertMemoryRow(ctx, {
          user_id: seed.users.owner,
          content: `bulk ${i}`,
          created_at: new Date(Date.UTC(1990, 0, 1)),
          last_accessed: new Date(Date.UTC(1990, 0, 1, 0, 0, i)),
        }),
      );
    }
    const report = await service.archiveStaleMemories();
    expect(report.archived).toBe(MEMORY_RETENTION_CONFIG.maxArchivePerRun);
    expect(report.capped).toBe(true);
    const archived = await ctx.prisma.memory.count({ where: { id: { in: ids }, archived_at: { not: null } } });
    expect(archived).toBeLessThanOrEqual(MEMORY_RETENTION_CONFIG.maxArchivePerRun);
    expect(archived).toBeGreaterThan(0);
  });
});
