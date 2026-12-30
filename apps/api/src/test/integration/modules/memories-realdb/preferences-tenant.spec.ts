import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../../../database/prisma.service.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import {
  MemoryDbContext,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
} from './harness.js';

/**
 * ALY-193 (BR-07, AC-14, D-24): the preferences briefing query returns only the rows of the
 * requested tenant. One user holds pinned preferences in tenant A (the context tenant) and in
 * tenant B (rows retagged with a raw UPDATE); each tenant sees only its own rows, in the
 * priority-then-recency order, and an unknown tenant sees none.
 *
 * CI-only / HUMAN-GATED: skips without OAUTH_DATABASE_URL (fails when CI is set without it). A
 * skipped run proves nothing. MemoriesRepository is the seam: the service passes (userId, tenantId).
 */
describeMemoryDb('preferences briefing tenant filter (real DB)', () => {
  jest.setTimeout(60_000);

  const minute = (n: number) => new Date(Date.UTC(2026, 2, 1, 0, n, 0));

  let ctx: MemoryDbContext;
  let repo: MemoriesRepository;
  let userId: string;
  const tenantB = randomUUID();
  const ids: Record<string, string> = {};

  const labels = (rows: Array<{ id: string }>) =>
    rows.map((row) => Object.keys(ids).find((key) => ids[key] === row.id) ?? row.id);

  const addPreference = async (label: string, priority: number, updatedMinute: number) => {
    ids[label] = await insertMemoryRow(ctx, {
      user_id: userId,
      title: label,
      content: `preference ${label}`,
      sector: 'preferences',
      pinned: true,
      priority_score: priority,
      updated_at: minute(updatedMinute),
      created_at: minute(0),
    });
  };

  beforeAll(async () => {
    ctx = await createMemoryDbContext();
    const seed = await seedMemoryTenant(ctx, { users: ['me'], teams: [], memberships: [] });
    userId = seed.users.me;
    repo = new MemoriesRepository(ctx.prisma as unknown as PrismaService);

    // Tenant A (the context tenant): order by priority desc, then updated_at desc.
    await addPreference('a-high', 0.9, 1);
    await addPreference('a-low-new', 0.3, 5);
    await addPreference('a-low-old', 0.3, 2);

    // Tenant B: inserted in ctx's tenant, then retagged.
    await addPreference('b-high', 0.8, 1);
    await addPreference('b-low', 0.2, 1);
    for (const label of ['b-high', 'b-low']) {
      await ctx.prisma.$executeRaw`UPDATE memories SET tenant_id = ${tenantB} WHERE id = ${ids[label]}`;
    }
  });

  afterAll(async () => {
    await ctx?.cleanup();
  });

  it('returns only tenant A rows, in order, for (user, A)', async () => {
    const rows = await repo.findPinnedPreferences(userId, ctx.tenantId);
    expect(labels(rows)).toEqual(['a-high', 'a-low-new', 'a-low-old']);
  });

  it('returns only tenant B rows, in order, for (user, B)', async () => {
    const rows = await repo.findPinnedPreferences(userId, tenantB);
    expect(labels(rows)).toEqual(['b-high', 'b-low']);
  });

  it('returns nothing for a tenant the user has no preferences in', async () => {
    const rows = await repo.findPinnedPreferences(userId, randomUUID());
    expect(rows).toEqual([]);
  });
});
