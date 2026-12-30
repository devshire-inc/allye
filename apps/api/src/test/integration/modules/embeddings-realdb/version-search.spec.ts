import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import {
  MemoryDbContext,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
} from '../memories-realdb/harness.js';

/**
 * ALY-38.5 (AC-10, AC-13): version-column search against a real Postgres +
 * pgvector. CI-ONLY (skipped without OAUTH_DATABASE_URL, like its siblings).
 *   - v1 search reads `embedding`: both memories come back;
 *   - v2 search reads `embedding_v2` only: the row with NULL v2 is excluded and
 *     the row with a v2 vector is returned, ordered by the v2 distance.
 */
describeMemoryDb('embeddings version-column search (real DB)', () => {
  jest.setTimeout(60_000);

  let ctx: MemoryDbContext;
  let userId: string;
  const vec = (seed: number): number[] => Array.from({ length: 768 }, (_, i) => ((i + seed) % 16) / 16 + 0.01);
  const text = (v: number[]) => `[${v.join(',')}]`;
  const ids: Record<string, string> = {};

  const repo = (active: 'v1' | 'v2') =>
    new EmbeddingsRepository(ctx.prisma as never, { embeddingActiveVersion: active } as never);

  beforeAll(async () => {
    ctx = await createMemoryDbContext();
    const seed = await seedMemoryTenant(ctx, { users: ['owner'], teams: [], memberships: [] });
    userId = seed.users.owner;
    // Both rows have the same v1 vector; only `withV2` has a v2 vector.
    ids.onlyV1 = await insertMemoryRow(ctx, { user_id: userId, title: 'only v1', content: 'a', embedding: vec(1) });
    ids.withV2 = await insertMemoryRow(ctx, { user_id: userId, title: 'with v2', content: 'b', embedding: vec(1) });
    await ctx.prisma.$executeRaw`
      UPDATE memories
         SET embedding_v2 = ${text(vec(5))}::vector, embedding_model_v2 = 'fake-v2', embedded_at_v2 = now()
       WHERE id = ${ids.withV2}`;
  });

  afterAll(async () => {
    await ctx?.cleanup?.();
  });

  const idsOf = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();

  it('v1 search returns both rows from the v1 column', async () => {
    const rows = await repo('v1').searchSimilarMemories(userId, ctx.tenantId, [], text(vec(1)), 10, 0.0);
    expect(idsOf(rows)).toEqual([ids.onlyV1, ids.withV2].sort());
  });

  it('v2 search excludes the NULL-v2 row and returns the row with a v2 vector', async () => {
    const rows = await repo('v2').searchSimilarMemories(userId, ctx.tenantId, [], text(vec(5)), 10, 0.0);
    expect(idsOf(rows)).toEqual([ids.withV2]);
    expect(rows[0].similarity).toBeCloseTo(1, 5);
  });

  it('a v2 query vector never matches through the v1 column (no mixing)', async () => {
    // The v1 column of both rows holds vec(1): a v1 search with vec(5) must score
    // against vec(1), while the v2 search with vec(5) scores 1 against the v2 vector.
    const v1 = await repo('v1').searchSimilarMemories(userId, ctx.tenantId, [], text(vec(5)), 10, 0.0);
    const v2 = await repo('v2').searchSimilarMemories(userId, ctx.tenantId, [], text(vec(5)), 10, 0.0);
    expect(v1.find((r) => r.id === ids.withV2)!.similarity).toBeLessThan(0.9999);
    expect(v2[0].similarity).toBeGreaterThan(0.9999);
  });

  it('light search follows the same column rule', async () => {
    const tenantId = ctx.tenantId;
    const v2 = await repo('v2').searchMemoriesLight(userId, text(vec(5)), 10, 0.0, false, [], null, tenantId);
    expect(idsOf(v2)).toEqual([ids.withV2]);
  });
});
