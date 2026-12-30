import { ConfigService } from '@nestjs/config';
import { TeamRole } from '@prisma/client';
import { PrismaService } from '../../../../database/prisma.service.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { MemoryAccessQueueService } from '../../../../modules/memories/memory-access-queue.service.js';
import { MemoryRetentionService } from '../../../../modules/memories/memory-retention.service.js';
import {
  MemoryDbContext,
  MemorySeed,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
} from './harness.js';
import { recordMetric, timeMsAsync } from '../../../test-metrics.js';

const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

/**
 * ALY-36.20 (AC-27, AC-21): the access-count flush against a real database. CI-only (skips without
 * OAUTH_DATABASE_URL). The unit specs cover the queue; this covers the SQL: ordered FOR UPDATE
 * SKIP LOCKED, visibility restriction, GREATEST, no waiting on an author's row lock, no deadlock.
 */
describeMemoryDb('access-count flush (real DB)', () => {
  let ctx: MemoryDbContext;
  let seed: MemorySeed;
  let other: MemoryDbContext | undefined;
  let repo: MemoriesRepository;
  let repoB: MemoriesRepository;

  const reader = () => ({ userId: seed.users.mate, tenantId: seed.tenantId, teamIds: [seed.teams.t] });
  const row = async (id: string) =>
    ctx.prisma.memory.findUniqueOrThrow({ where: { id }, select: { access_count: true, last_accessed: true } });

  beforeEach(async () => {
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, {
      users: ['owner', 'mate', 'stranger'],
      teams: ['t', 'x'],
      memberships: [
        { user: 'owner', team: 't', role: TeamRole.member },
        { user: 'mate', team: 't', role: TeamRole.member },
        { user: 'stranger', team: 'x', role: TeamRole.member },
      ],
    });
    repo = new MemoriesRepository(ctx.prisma as unknown as PrismaService);
    repoB = new MemoriesRepository(ctx.second() as unknown as PrismaService);
  });

  afterEach(async () => {
    await ctx.cleanup();
    if (other) await other.cleanup();
    other = undefined;
  });

  it('(1) adds n to access_count and moves last_accessed forward only (GREATEST), clamps a future queued time to the DB clock, for visible rows', async () => {
    const old = await insertMemoryRow(ctx, { user_id: seed.users.owner, scope: 'team', team_id: seed.teams.t, content: 'old', last_accessed: ago(100) });
    const future = new Date(Date.now() + DAY);
    const ahead = await insertMemoryRow(ctx, { user_id: seed.users.owner, scope: 'team', team_id: seed.teams.t, content: 'ahead', last_accessed: future, access_count: 4 });
    const readAt = new Date();

    const result = await repo.applyAccessBatch(reader(), [
      { id: old, count: 3, lastAccessedAt: readAt },
      { id: ahead, count: 2, lastAccessedAt: readAt },
    ]);

    expect([...result.applied].sort()).toEqual([old, ahead].sort());
    expect(result.contended).toEqual([]);
    const a = await row(old);
    expect(a.access_count).toBe(3);
    expect(Math.abs(a.last_accessed!.getTime() - readAt.getTime())).toBeLessThan(5);
    const b = await row(ahead);
    expect(b.access_count).toBe(6);
    expect(b.last_accessed!.getTime()).toBe(future.getTime());

    // Clock skew: a queued time in the future is clamped to the database clock, never stored.
    const skewed = await insertMemoryRow(ctx, { user_id: seed.users.owner, scope: 'team', team_id: seed.teams.t, content: 'skew', last_accessed: ago(100) });
    await repo.applyAccessBatch(reader(), [{ id: skewed, count: 1, lastAccessedAt: new Date(Date.now() + 7 * DAY) }]);
    expect((await row(skewed)).last_accessed!.getTime()).toBeLessThan(Date.now() + DAY);
    expect((await row(skewed)).access_count).toBe(1);
  });

  it('(2) never increments a row the reader cannot see, even when its id is queued', async () => {
    other = await createMemoryDbContext();
    const otherSeed = await seedMemoryTenant(other, { users: ['o'], teams: ['ot'], memberships: [{ user: 'o', team: 'ot' }] });
    const mk = (over: Record<string, unknown>) =>
      insertMemoryRow(ctx, { user_id: seed.users.owner, content: 'c', last_accessed: ago(50), ...over } as any);
    const othersPersonal = await mk({ user_id: seed.users.stranger });
    const otherTeam = await mk({ user_id: seed.users.stranger, scope: 'team', team_id: seed.teams.x });
    const invalidated = await mk({ scope: 'team', team_id: seed.teams.t, invalidated_at: new Date(), invalidated_by: seed.users.owner });
    const foreignTenant = await insertMemoryRow(other, {
      user_id: otherSeed.users.o,
      scope: 'team',
      team_id: otherSeed.teams.ot,
      content: 'foreign tenant',
      last_accessed: ago(50),
    });
    const visible = await mk({ scope: 'team', team_id: seed.teams.t });
    const staleSnapshot = { ...reader(), teamIds: [seed.teams.t, otherSeed.teams.ot] };
    const at = new Date();

    const result = await repo.applyAccessBatch(
      staleSnapshot,
      [othersPersonal, otherTeam, invalidated, foreignTenant, visible].map((id) => ({ id, count: 5, lastAccessedAt: at })),
    );

    expect(result.applied).toEqual([visible]);
    expect(result.contended).toEqual([]);
    for (const id of [othersPersonal, otherTeam, invalidated]) {
      expect((await row(id)).access_count).toBe(0);
    }
    const foreign = await other.prisma.memory.findUniqueOrThrow({ where: { id: foreignTenant }, select: { access_count: true } });
    expect(foreign.access_count).toBe(0);
    expect((await row(visible)).access_count).toBe(5);
  });

  it('(3) skips a row locked by an author (does not wait, does not delay the author), and counts it in the next flush', async () => {
    const locked = await insertMemoryRow(ctx, { user_id: seed.users.owner, scope: 'team', team_id: seed.teams.t, content: 'being merged', last_accessed: ago(10) });
    const free = await insertMemoryRow(ctx, { user_id: seed.users.owner, scope: 'team', team_id: seed.teams.t, content: 'free', last_accessed: ago(10) });

    let authorHasLock!: () => void;
    const lockTaken = new Promise<void>((resolve) => (authorHasLock = resolve));
    let releaseAuthor!: () => void;
    const authorMayCommit = new Promise<void>((resolve) => (releaseAuthor = resolve));
    const author = ctx.second().$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM memories WHERE id = ${locked} FOR UPDATE`;
        authorHasLock();
        await authorMayCommit;
        await tx.$executeRaw`UPDATE memories SET content = 'merged' WHERE id = ${locked}`;
      },
      { timeout: 30000, maxWait: 30000 },
    );
    await lockTaken;

    const { result, ms } = await timeMsAsync(() =>
      repo.applyAccessBatch(reader(), [
        { id: locked, count: 2, lastAccessedAt: new Date() },
        { id: free, count: 1, lastAccessedAt: new Date() },
      ]),
    );
    recordMetric('memories.access-flush.locked-row-skip', ms, 'ms');

    // The flush does not sit on the author's lock: the author holds it until releaseAuthor() below, so this
    // result (the row reported as contended) can only come from skipping it; waiting would end in the
    // lock_timeout error, never here. The duration above is recorded, not asserted (BR-02).
    expect(result.applied).toEqual([free]);
    expect(result.contended).toEqual([locked]);
    expect((await row(locked)).access_count).toBe(0);

    releaseAuthor();
    await author; // the author's transaction commits; it never waited on the flush
    expect(
      (await ctx.prisma.memory.findUniqueOrThrow({ where: { id: locked }, select: { content: true } })).content,
    ).toBe('merged');

    const again = await repo.applyAccessBatch(reader(), [{ id: locked, count: 2, lastAccessedAt: new Date() }]);
    expect(again.applied).toEqual([locked]);
    expect((await row(locked)).access_count).toBe(2);
  });

  it('(4) two concurrent flushes over overlapping id sets, in opposite input orders, never deadlock and lose no count (the ORDER BY itself is proven by the ratchet text test in mutation-guards.spec.ts, not here)', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      ids.push(await insertMemoryRow(ctx, { user_id: seed.users.owner, scope: 'team', team_id: seed.teams.t, content: `row ${i}` }));
    }
    const asc = ids.map((id) => ({ id, count: 1, lastAccessedAt: new Date() }));
    const desc = [...asc].reverse();
    const ROUNDS = 30;
    let totalApplied = 0;

    for (let i = 0; i < ROUNDS; i += 1) {
      const [a, b] = await Promise.all([repo.applyAccessBatch(reader(), asc), repoB.applyAccessBatch(reader(), desc)]);
      totalApplied += a.applied.length + b.applied.length;
      // Whatever one flush skipped because the other held the lock is simply carried: applied + contended covers every id.
      expect(a.applied.length + a.contended.length).toBe(ids.length);
      expect(b.applied.length + b.contended.length).toBe(ids.length);
    }

    const sum = (await ctx.prisma.memory.findMany({ where: { id: { in: ids } }, select: { access_count: true } })).reduce(
      (acc, r) => acc + r.access_count,
      0,
    );
    expect(sum).toBe(totalApplied);
  });

  it('(5) a teammate read refreshes last_accessed of a team row through the queue, and the retention sweep then excludes it', async () => {
    const original = process.env.MEMORY_RETENTION_MODE;
    process.env.MEMORY_RETENTION_MODE = 'archive';
    try {
      const old = { created_at: ago(400), last_accessed: ago(300) };
      const readByMate = await insertMemoryRow(ctx, { user_id: seed.users.owner, scope: 'team', team_id: seed.teams.t, content: 'read by a teammate', ...old });
      const untouched = await insertMemoryRow(ctx, { user_id: seed.users.owner, scope: 'team', team_id: seed.teams.t, content: 'nobody read it', ...old });

      const queue = new MemoryAccessQueueService(repo);
      queue.record(reader(), [readByMate]);
      await queue.flush();
      expect(queue.takeDropCount()).toBe(0);
      expect((await row(readByMate)).last_accessed!.getTime()).toBeGreaterThan(ago(1).getTime());

      const retention = new MemoryRetentionService(
        ctx.prisma as unknown as PrismaService,
        { get: () => undefined } as unknown as ConfigService,
        queue,
      );
      const report = await retention.archiveStaleMemories();
      expect(report.accessQueueDrops).toBe(0);
      const archivedAt = async (id: string) =>
        (await ctx.prisma.memory.findUniqueOrThrow({ where: { id }, select: { archived_at: true } })).archived_at;
      expect(await archivedAt(readByMate)).toBeNull();
      expect(await archivedAt(untouched)).not.toBeNull();
    } finally {
      if (original === undefined) delete process.env.MEMORY_RETENTION_MODE;
      else process.env.MEMORY_RETENTION_MODE = original;
    }
  });
});
