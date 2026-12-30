import { PrismaService } from '../../../../database/prisma.service.js';
import { mergeDatedUpdate } from '../../../../modules/memories/conflict-merge.util.js';
import {
  LockedComputeOutcome,
  LockedMemoryRow,
  MemoriesRepository,
} from '../../../../modules/memories/infrastructure/memories.repository.js';
import {
  MemoryDbContext,
  MemorySeed,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
} from './harness.js';
import { recordMetric } from '../../../test-metrics.js';

/**
 * ALY-36.8 (AC-14, AC-36): UPDATE is one transaction with SELECT ... FOR UPDATE, a lock timeout
 * and a guarded write. CI-only (skips without OAUTH_DATABASE_URL).
 *
 * Why case 1 fails without the lock: both writers run the same compute on the row they read. The
 * barrier (afterLockedRead seam) releases only when BOTH writers have read, or BARRIER_WAIT_MS after the first
 * arrival (the timer starts in the hook, and both pools are warmed first, so a slow connect cannot fire it).
 * Cold-runner reasoning: a slow runner can only delay the second arrival; with the lock that is expected
 * (the second never arrives before the first commits), and without the lock the second arrives within
 * milliseconds of the first, far under 1200 ms. Case 3 asserts only a lower bound (>= 250 ms of 300 ms), and
 * the holder's 30 s and the writers' 15 s lock budgets dwarf every wait in the spec.
 * Without FOR UPDATE both reads happen on the original base, both reach the barrier together,
 * both write, and the last writer overwrites the first: the final content holds one addendum and
 * the assertion on the other fails. With FOR UPDATE the second writer blocks on the row lock until
 * the first commits, so it never reaches the barrier while the first waits (the first is released
 * by the timeout), then re-reads the MERGED row and appends to it: both addenda persist.
 */
describeMemoryDb('UPDATE row lock (real DB)', () => {
  let ctx: MemoryDbContext;
  let seed: MemorySeed;
  let repoA: MemoriesRepository;
  let repoB: MemoriesRepository;

  const BARRIER_WAIT_MS = 1200;
  const LONG_LOCK_MS = 15000;

  const appendFact =
    (fact: string) =>
    (row: LockedMemoryRow): LockedComputeOutcome => {
      const merge = mergeDatedUpdate(row.content, fact);
      if (merge.kind === 'contained') return { kind: 'skip', reason: 'contained' };
      if (merge.kind === 'over_cap') return { kind: 'skip', reason: 'over_cap' };
      return { kind: 'write', content: merge.content, tags: row.tags };
    };

  const contentOf = async (id: string) =>
    (await ctx.prisma.memory.findUniqueOrThrow({ where: { id }, select: { content: true } })).content;

  /**
   * Releases every waiter once `parties` have arrived, or waitMs after the FIRST arrival (the
   * timer starts in the hook, so client connect time on a cold runner cannot fire it early).
   */
  const barrier = (parties: number, waitMs: number) => {
    let arrived = 0;
    let arrivedAtRelease = -1;
    let release!: () => void;
    let timer: NodeJS.Timeout | undefined;
    const open = new Promise<void>((resolve) => {
      release = () => {
        if (arrivedAtRelease < 0) arrivedAtRelease = arrived;
        resolve();
      };
    });
    return {
      hook: async () => {
        arrived += 1;
        if (arrived >= parties) release();
        else if (!timer) timer = setTimeout(release, waitMs);
        await open;
      },
      arrivedAtRelease: () => arrivedAtRelease,
      dispose: () => clearTimeout(timer),
    };
  };

  beforeAll(async () => {
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, { users: ['owner', 'other'], teams: [], memberships: [] });
    repoA = new MemoriesRepository(ctx.prisma as unknown as PrismaService);
    repoB = new MemoriesRepository(ctx.second() as unknown as PrismaService);
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it('AC-14: two concurrent UPDATE saves with different addenda both persist (the second re-reads the merged row)', async () => {
    const id = await insertMemoryRow(ctx, { user_id: seed.users.owner, title: 'Target', content: 'Base content of the target' });
    const gate = barrier(2, BARRIER_WAIT_MS);
    // Warm both pools so neither writer pays connect time inside the contended window.
    await Promise.all([ctx.prisma.$queryRaw`SELECT 1`, ctx.second().$queryRaw`SELECT 1`]);

    const [a, b] = await Promise.all([
      repoA.updateAggregatedLocked(seed.users.owner, ctx.tenantId, id, appendFact('first concurrent addendum about alpha'), {
        lockTimeoutMs: LONG_LOCK_MS,
        afterLockedRead: gate.hook,
      }),
      repoB.updateAggregatedLocked(seed.users.owner, ctx.tenantId, id, appendFact('second concurrent addendum about beta'), {
        lockTimeoutMs: LONG_LOCK_MS,
        afterLockedRead: gate.hook,
      }),
    ]);
    gate.dispose();

    expect(a.kind).toBe('updated');
    expect(b.kind).toBe('updated');
    const final = await contentOf(id);
    expect(final).toContain('Base content of the target');
    expect(final).toContain('first concurrent addendum about alpha');
    expect(final).toContain('second concurrent addendum about beta');
    // Serialized on the row lock: only one writer was inside the read-write window when the barrier timed out.
    expect(gate.arrivedAtRelease()).toBe(1);
  });

  it('AC-14: an identical concurrent addendum is appended once (the loser re-reads and is a no-op)', async () => {
    const id = await insertMemoryRow(ctx, { user_id: seed.users.owner, content: 'Base for the identical retry case' });
    const fact = 'the very same retried addendum text';

    const [a, b] = await Promise.all([
      repoA.updateAggregatedLocked(seed.users.owner, ctx.tenantId, id, appendFact(fact), { lockTimeoutMs: LONG_LOCK_MS }),
      repoB.updateAggregatedLocked(seed.users.owner, ctx.tenantId, id, appendFact(fact), { lockTimeoutMs: LONG_LOCK_MS }),
    ]);

    expect([a.kind, b.kind].sort()).toEqual(['skipped', 'updated']);
    expect((await contentOf(id)).split(fact)).toHaveLength(2);
  });

  it('AC-36: a lock wait beyond lock_timeout returns lock_timeout and leaves the target unchanged', async () => {
    const id = await insertMemoryRow(ctx, { user_id: seed.users.owner, content: 'Held by another connection' });
    let locked!: () => void;
    const lockAcquired = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let unlock!: () => void;
    const hold = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    const holder = ctx.second().$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM memories WHERE id = ${id} FOR UPDATE`;
        locked();
        await hold;
      },
      { timeout: 30000, maxWait: 10000 },
    );
    // A holder that rejects before locking fails the test now instead of hanging until the Jest timeout.
    // (never resolves on success; the catch below silences the derived promise when the holder fails later)
    const holderFailed = holder.then(() => new Promise<never>(() => undefined));
    holderFailed.catch(() => undefined);
    await Promise.race([lockAcquired, holderFailed]);

    const started = Date.now();
    let result;
    try {
      result = await repoA.updateAggregatedLocked(seed.users.owner, ctx.tenantId, id, appendFact('never written'), {
        lockTimeoutMs: 300,
      });
    } finally {
      unlock();
      await holder;
    }

    const waitedMs = Date.now() - started;
    recordMetric('memories.update-locked.lock-timeout-wait', waitedMs, 'ms', { context: { lockTimeoutMs: 300 } });
    expect(result).toEqual({ kind: 'lock_timeout' });
    // lower bound only: it waited for its lock_timeout (a slow runner only makes this easier to meet)
    expect(waitedMs).toBeGreaterThanOrEqual(250);
    expect(await contentOf(id)).toBe('Held by another connection');
  });

  it('AC-14: an archived row is not locked, not updated, and answers not_found (the service ADDs)', async () => {
    const id = await insertMemoryRow(ctx, {
      user_id: seed.users.owner,
      content: 'Archived content',
      archived_at: new Date('2026-01-01T00:00:00Z'),
    });

    const result = await repoA.updateAggregatedLocked(seed.users.owner, ctx.tenantId, id, appendFact('should not land'));

    expect(result).toEqual({ kind: 'not_found' });
    expect(await contentOf(id)).toBe('Archived content');
  });

  it('an invalidated row is not updated either', async () => {
    const id = await insertMemoryRow(ctx, {
      user_id: seed.users.owner,
      content: 'Invalidated content',
      invalidated_at: new Date('2026-01-01T00:00:00Z'),
    });

    expect(await repoA.updateAggregatedLocked(seed.users.owner, ctx.tenantId, id, appendFact('should not land'))).toEqual({
      kind: 'not_found',
    });
    expect(await contentOf(id)).toBe('Invalidated content');
  });

  it('the guarded write never touches a row owned by another user', async () => {
    const id = await insertMemoryRow(ctx, { user_id: seed.users.other, content: 'Owned by someone else' });

    const result = await repoA.updateAggregatedLocked(seed.users.owner, ctx.tenantId, id, appendFact('intruder addendum'));

    expect(result).toEqual({ kind: 'not_found' });
    expect(await contentOf(id)).toBe('Owned by someone else');
  });

  it('a contained addendum is a skip with no write (updated_at unchanged)', async () => {
    const fact = 'an addendum that is already inside the stored text';
    const id = await insertMemoryRow(ctx, {
      user_id: seed.users.owner,
      content: `Base\n\n---\n**Update (2026-01-01)**: ${fact}`,
      updated_at: new Date('2026-01-01T00:00:00Z'),
    });

    const result = await repoA.updateAggregatedLocked(seed.users.owner, ctx.tenantId, id, appendFact(fact));

    expect(result).toEqual(expect.objectContaining({ kind: 'skipped', reason: 'contained' }));
    const row = await ctx.prisma.memory.findUniqueOrThrow({ where: { id }, select: { updated_at: true } });
    expect(row.updated_at.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });
});
