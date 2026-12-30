import { PrismaService } from '../../../../database/prisma.service.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { embeddedTextHash } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import {
  MemoryDbContext,
  MemorySeed,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
} from './harness.js';

/**
 * ALY-38.9 (AC-03, BR-03): memories writes dual-write v1 and v2 and NULL v2 in the SAME
 * statement as a text change. CI-only: skipped without the disposable database (the unit
 * proofs are in unit/modules/memories/dual-write*.spec.ts).
 */
describeMemoryDb('memories v2 dual write (real DB)', () => {
  jest.setTimeout(60_000);

  let ctx: MemoryDbContext;
  let seed: MemorySeed;
  let repo: MemoriesRepository;

  const DIMS = 768;
  const vec = (offset: number) => Array.from({ length: DIMS }, (_, i) => ((i + offset) % 16) / 16);
  const literal = (v: number[]) => `[${v.join(',')}]`;

  interface Row {
    content: string;
    embedding: string | null;
    embedding_model: string | null;
    embedding_v2: string | null;
    embedding_model_v2: string | null;
    embedded_at_v2: Date | null;
  }
  const rowOf = async (id: string): Promise<Row> =>
    (
      await ctx.prisma.$queryRaw<Row[]>`
        SELECT content, embedding::text AS embedding, embedding_model,
               embedding_v2::text AS embedding_v2, embedding_model_v2, embedded_at_v2
          FROM memories WHERE id = ${id}`
    )[0];
  const withV2 = async (id: string) =>
    ctx.prisma.$executeRaw`
      UPDATE memories SET embedding_v2 = ${literal(vec(9))}::vector, embedding_model_v2 = 'old-v2', embedded_at_v2 = NOW()
       WHERE id = ${id}`;

  beforeAll(async () => {
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, { users: ['author'], teams: [], memberships: [] });
    repo = new MemoriesRepository(ctx.prisma as unknown as PrismaService);
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it('create writes v1 and v2 together with the model labels', async () => {
    const out = await repo.createUnlessExactDuplicate(
      seed.users.author,
      { title: 'Dual', content: 'dual create', tenant_id: seed.tenantId } as any,
      { embedding: vec(1), model: 'v1-label', v2: { embedding: vec(2), model: 'v2-label' } },
    );
    const row = await rowOf(out.memory.id);
    expect(row.embedding).toBe(literal(vec(1)));
    expect(row.embedding_model).toBe('v1-label');
    expect(row.embedding_v2).toBe(literal(vec(2)));
    expect(row.embedding_model_v2).toBe('v2-label');
    expect(row.embedded_at_v2).not.toBeNull();
  });

  it('merge with a matching hash writes v1 and v2; with a mismatching hash both are NULL', async () => {
    const id = await insertMemoryRow(ctx, { user_id: seed.users.author, title: 'Merge', content: 'base', embedding: vec(0) });
    await withV2(id);
    const merged = 'base + addendum';
    await repo.updateAggregatedLocked(seed.users.author, ctx.tenantId, id, () => ({ kind: 'write', content: merged, tags: [] }), {
      vector: { embedding: vec(3), model: 'v1', textHash: embeddedTextHash('Merge', merged), v2: { embedding: vec(4), model: 'v2' } },
    });
    let row = await rowOf(id);
    expect(row.embedding_v2).toBe(literal(vec(4)));
    expect(row.embedding_model_v2).toBe('v2');

    await repo.updateAggregatedLocked(seed.users.author, ctx.tenantId, id, () => ({ kind: 'write', content: 'again', tags: [] }), {
      vector: { embedding: vec(3), model: 'v1', textHash: embeddedTextHash('Merge', 'not this'), v2: { embedding: vec(4), model: 'v2' } },
    });
    row = await rowOf(id);
    expect(row.embedding).toBeNull();
    expect(row.embedding_v2).toBeNull();
    expect(row.embedding_model_v2).toBeNull();
    expect(row.embedded_at_v2).toBeNull();
  });

  it('PATCH NULLs v2 in the same statement when the vector is not valid for the row, and writes it when valid', async () => {
    const id = await insertMemoryRow(ctx, { user_id: seed.users.author, title: 'Race', content: 'as observed', embedding: vec(0) });
    await repo.updateWithEmbedding(
      seed.users.author, ctx.tenantId,
      id,
      { title: 'Race 2' },
      { embedding: vec(5), model: 'v1', v2: { embedding: vec(6), model: 'v2' } },
      { title: 'Race', content: 'as observed' },
    );
    expect((await rowOf(id)).embedding_v2).toBe(literal(vec(6)));

    await ctx.prisma.$executeRaw`UPDATE memories SET content = 'edited elsewhere' WHERE id = ${id}`;
    await repo.updateWithEmbedding(
      seed.users.author, ctx.tenantId,
      id,
      { title: 'Race 3' },
      { embedding: vec(5), model: 'v1', v2: { embedding: vec(6), model: 'v2' } },
      { title: 'Race 2', content: 'as observed' },
    );
    const row = await rowOf(id);
    expect(row.embedding).toBeNull();
    expect(row.embedding_v2).toBeNull();
    expect(row.embedding_model_v2).toBeNull();
  });

  it('plain update() of a changed text NULLs v2; the same text and non-text fields keep it', async () => {
    const id = await insertMemoryRow(ctx, { user_id: seed.users.author, title: 'Plain', content: 'same', embedding: vec(0) });
    await withV2(id);
    await repo.update(seed.users.author, ctx.tenantId, id, { content: 'same', tags: ['x'] } as any);
    expect((await rowOf(id)).embedding_v2).not.toBeNull();
    await repo.update(seed.users.author, ctx.tenantId, id, { priority_score: 0.9 } as any);
    expect((await rowOf(id)).embedding_v2).not.toBeNull();
    await repo.update(seed.users.author, ctx.tenantId, id, { content: 'different' } as any);
    const row = await rowOf(id);
    expect(row.embedding_v2).toBeNull();
    expect(row.embedding_model_v2).toBeNull();
    expect(row.embedded_at_v2).toBeNull();
  });
  it('INSERT without v2 leaves the three v2 columns NULL (v1 only)', async () => {
    const out = await repo.createUnlessExactDuplicate(
      seed.users.author,
      { title: 'V1 only', content: 'v1 only create', tenant_id: seed.tenantId } as any,
      { embedding: vec(1), model: 'v1-label' },
    );
    const row = await rowOf(out.memory.id);
    expect(row.embedding).toBe(literal(vec(1)));
    expect(row.embedding_v2).toBeNull();
    expect(row.embedding_model_v2).toBeNull();
    expect(row.embedded_at_v2).toBeNull();
  });

  it('a merge without any vector (relocation path) leaves v1 and v2 NULL', async () => {
    const id = await insertMemoryRow(ctx, { user_id: seed.users.author, title: 'Reloc', content: 'base', embedding: vec(0) });
    await withV2(id);
    await repo.updateAggregatedLocked(seed.users.author, ctx.tenantId, id, () => ({ kind: 'write', content: 'base + more', tags: [] }));
    const row = await rowOf(id);
    expect(row.content).toBe('base + more');
    expect(row.embedding).toBeNull();
    expect(row.embedding_model).toBeNull();
    expect(row.embedding_v2).toBeNull();
    expect(row.embedding_model_v2).toBeNull();
    expect(row.embedded_at_v2).toBeNull();
  });
});
