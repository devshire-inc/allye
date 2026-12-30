import { randomUUID } from 'node:crypto';
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PrismaService } from '../../../../database/prisma.service.js';
import { UpdateMemoryDto } from '../../../../modules/memories/dto/create-memory.dto.js';
import { SafeUpstreamError } from '../../../../modules/memories/domain/safe-error.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository.js';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service.js';
import { MemoriesService } from '../../../../modules/memories/memories.service.js';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { RelationClassifierService } from '../../../../modules/memories/relation-classifier.service.js';
import { SectorClassifierService } from '../../../../modules/memories/sector-classifier.service.js';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service.js';
import { RerankerService } from '../../../../modules/memories/retrieval/reranker.service.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import {
  EmbeddingsRepository,
  embeddedTextHash,
} from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import {
  MemoryDbContext,
  MemorySeed,
  createMemoryDbContext,
  describeMemoryDb,
  insertMemoryRow,
  seedMemoryTenant,
} from './harness.js';

/**
 * ALY-36.11 (AC-15, AC-16, AC-18, AC-34 vector part): the vector is written in the SAME transaction
 * as the row, by actor-guarded SQL. CI-only (skips without OAUTH_DATABASE_URL); pgvector is
 * available there (the harness asserts the extension). Providers (embedder, resolver, sector,
 * skills, classifier) are fakes; MemoriesRepository, EmbeddingsRepository.updateMemoryEmbedding,
 * SmartMemoryService, MemoriesService and Postgres are real. search_vector is a plain column under
 * db push, so nothing here depends on it.
 *
 *   1. the raw-SQL insert row EQUALS a row from Prisma `memory.create` (id format, timestamps,
 *      tenant, tags[], casts, defaults) and the vector round-trips at 768 dimensions;
 *   2. embedding failure: no row, and the call is the 503 EMBEDDING_UNAVAILABLE;
 *   3. repair: own NULL twin repaired; a changed hash is not (count 0); another user's NULL row is
 *      never repaired, not by the guarded write and not by a save;
 *   4. PATCH changes the content and embedding + embedding_model + embedded_at move with it;
 *   5. updateMemoryEmbedding with a wrong hash / actor / updated_at returns 0 and changes nothing;
 *   6. a 10000-character PATCH is accepted (DTO and row), 10001 is rejected by the DTO;
 *   7. UPDATE with a concurrent writer between the pre-lock read and the lock leaves embedding
 *      NULL (never stale) and the post-commit repair fills it with the vector of the FINAL text.
 */
describeMemoryDb('vector write (real DB)', () => {
  jest.setTimeout(60_000);

  let ctx: MemoryDbContext;
  let seed: MemorySeed;
  let memoriesRepo: MemoriesRepository;
  let embeddingsRepo: EmbeddingsRepository;

  const DIMS = 768;
  /** Binary fractions: they survive the float4 storage and print back exactly. */
  const vec = (offset: number) => Array.from({ length: DIMS }, (_, i) => ((i + offset) % 16) / 16);
  const literal = (v: number[]) => `[${v.join(',')}]`;

  interface VectorRow {
    embedding: string | null;
    embedding_model: string | null;
    embedded_at: Date | null;
    title: string | null;
    content: string;
    updated_at: Date;
    dims: number | null;
  }
  const rowOf = async (id: string): Promise<VectorRow> =>
    (
      await ctx.prisma.$queryRaw<VectorRow[]>`
        SELECT embedding::text AS embedding, embedding_model, embedded_at, title, content, updated_at,
               vector_dims(embedding) AS dims
          FROM memories WHERE id = ${id}`
    )[0];
  const countOf = async (userId: string, content: string) =>
    ctx.prisma.memory.count({ where: { user_id: userId, content } });

  const embedderFake = (impl?: (text: string) => Promise<number[]>) => ({
    generateDocumentEmbedding: jest.fn<Promise<number[]>, [string]>(impl ?? (async () => vec(1))),
    formatEmbeddingForPg: jest.fn((v: number[]) => literal(v)),
  });

  const buildSmart = async (
    embedder: ReturnType<typeof embedderFake>,
    opts: { candidates?: unknown[]; resolution?: Record<string, unknown> } = {},
  ) => {
    const moduleRef = await Test.createTestingModule({
      providers: [
        SmartMemoryService,
        MemoriesRepository,
        MemoryRelationsRepository,
        { provide: PrismaService, useValue: ctx.prisma },
        { provide: RelationClassifierService, useValue: { classifyAndLink: jest.fn().mockResolvedValue([]) } },
        {
          provide: ConflictResolverService,
          useValue: { resolve: jest.fn(async () => opts.resolution ?? { action: 'ADD', confidence: 1, source: 'llm' }) },
        },
        { provide: SectorClassifierService, useValue: { classifySector: jest.fn() } },
        { provide: MemorySkillLinkService, useValue: { autoLinkSkills: jest.fn().mockResolvedValue(0) } },
        { provide: EmbeddingsService, useValue: embedder },
        {
          provide: EmbeddingsRepository,
          useValue: {
            searchSimilarMemories: jest.fn().mockResolvedValue(opts.candidates ?? []),
            // The REAL guarded vector write.
            updateMemoryEmbedding: embeddingsRepo.updateMemoryEmbedding.bind(embeddingsRepo),
          },
        },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
        { provide: RerankerService, useValue: { rerank: jest.fn() } },
      ],
    }).compile();
    return moduleRef.get(SmartMemoryService);
  };

  const saveCtx = (user: string) => ({
    userId: seed.users[user],
    activeTeamId: null,
    tenantId: seed.tenantId,
    teamIds: [] as string[],
  });

  beforeAll(async () => {
    ctx = await createMemoryDbContext();
    seed = await seedMemoryTenant(ctx, {
      users: ['author', 'other'],
      teams: ['team'],
      memberships: [
        { user: 'author', team: 'team' },
        { user: 'other', team: 'team' },
      ],
    });
    memoriesRepo = new MemoriesRepository(ctx.prisma as unknown as PrismaService);
    embeddingsRepo = new EmbeddingsRepository(ctx.prisma as unknown as PrismaService);
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  it('1. the raw-SQL insert row equals the row Prisma memory.create produced, and the vector round-trips', async () => {
    const inputs = {
      title: 'Parity title',
      tags: ['alpha', 'beta'],
      priority_score: 0.7,
      sector: 'decisions',
      scope: 'team',
      team_id: seed.teams.team,
      pinned: false,
    };
    const viaPrisma = await ctx.prisma.memory.create({
      data: {
        user_id: seed.users.author,
        tenant_id: seed.tenantId,
        content: 'parity content A',
        access_count: 0,
        last_accessed: new Date(),
        ...inputs,
      },
    });

    const before = Date.now();
    const { memory, deduplicated } = await memoriesRepo.createUnlessExactDuplicate(
      seed.users.author,
      { ...inputs, content: 'parity content B', tenant_id: seed.tenantId },
      { embedding: vec(3), model: 'gemini-embedding-001' },
    );
    expect(deduplicated).toBe(false);

    const a = await ctx.prisma.memory.findUniqueOrThrow({ where: { id: viaPrisma.id } });
    const b = await ctx.prisma.memory.findUniqueOrThrow({ where: { id: memory.id } });
    const strip = ({ id: _i, content: _c, created_at: _ca, updated_at: _ua, last_accessed: _la, embedded_at: _ea, ...rest }: typeof a) => rest;
    expect(strip(b)).toEqual(strip(a));
    // ids: same uuid v4 text format
    expect(a.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(b.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // timestamps: present and "now" (UTC, not shifted by the session zone); the raw row is stamped
    // with ONE instant for created_at / updated_at like a fresh create
    for (const row of [a, b]) {
      expect(Math.abs(row.created_at.getTime() - before)).toBeLessThan(60_000);
      expect(Math.abs(row.updated_at.getTime() - before)).toBeLessThan(60_000);
      expect(row.last_accessed).toBeInstanceOf(Date);
    }
    expect(b.created_at.getTime()).toBe(b.updated_at.getTime());
    // the RETURNING row has the shape memory.create returned
    expect(memory.tenant_id).toBe(seed.tenantId);
    expect(memory.tags).toEqual(['alpha', 'beta']);
    expect(memory.created_at).toBeInstanceOf(Date);
    // vector: stored in the same statement, 768 dims, exact round trip
    const stored = await rowOf(memory.id);
    expect(stored.dims).toBe(DIMS);
    expect(stored.embedding).toBe(literal(vec(3)));
    expect(stored.embedding_model).toBe('gemini-embedding-001');
    expect(stored.embedded_at).toBeInstanceOf(Date);
  });

  it('1b. the optional placement columns fall back to the schema defaults, like memory.create without them', async () => {
    const { memory } = await memoriesRepo.createUnlessExactDuplicate(
      seed.users.author,
      { content: 'defaults content', tenant_id: seed.tenantId },
      { embedding: vec(0), model: 'gemini-embedding-001' },
    );
    const row = await ctx.prisma.memory.findUniqueOrThrow({ where: { id: memory.id } });
    expect(row).toMatchObject({ sector: 'knowledge', scope: 'personal', team_id: null, pinned: false, title: '', tags: [] });
    expect(row.priority_score).toBe(0.5);
    expect(row.access_count).toBe(0);
  });

  it('2. an embedding failure writes NO row and the call is the 503 EMBEDDING_UNAVAILABLE', async () => {
    const embedder = embedderFake(async () => {
      throw new SafeUpstreamError('Embedding generation', { status: 503 });
    });
    const smart = await buildSmart(embedder);

    const err = await smart
      .save(saveCtx('author'), { title: 'No vector', content: 'must not be stored', tags: ['t'], sector: 'knowledge' } as never)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).getStatus()).toBe(503);
    expect((err as ServiceUnavailableException).getResponse()).toEqual({
      code: 'EMBEDDING_UNAVAILABLE',
      message: 'memories.embedding_unavailable',
    });
    expect(await countOf(seed.users.author, 'must not be stored')).toBe(0);
  });

  describe('3. repair of NULL embeddings', () => {
    it('an identical save by the author repairs their own NULL twin (noop answer, vector now stored)', async () => {
      const id = await insertMemoryRow(ctx, { user_id: seed.users.author, title: 'Twin', content: 'twin content', tags: ['t'] });
      expect((await rowOf(id)).embedding).toBeNull();
      const embedder = embedderFake(async () => vec(5));
      const smart = await buildSmart(embedder);

      const result = await smart.save(saveCtx('author'), {
        title: 'Twin',
        content: 'twin content',
        tags: ['t'],
        sector: 'knowledge',
      } as never);

      expect(result).toEqual(expect.objectContaining({ action: 'noop', memoryId: id }));
      const stored = await rowOf(id);
      expect(stored.embedding).toBe(literal(vec(5)));
      expect(stored.embedded_at).toBeInstanceOf(Date);
      expect(await countOf(seed.users.author, 'twin content')).toBe(1);
    });

    it('a changed content hash is NOT repaired (count 0) and the row is unchanged', async () => {
      const id = await insertMemoryRow(ctx, { user_id: seed.users.author, title: 'Hash', content: 'text as stored' });

      const count = await embeddingsRepo.updateMemoryEmbedding(seed.users.author, ctx.tenantId, id, {
        embedding: vec(2),
        model: 'gemini-embedding-001',
        expectedContentHash: embeddedTextHash('Hash', 'text that was embedded earlier'),
        onlyIfMissing: true,
      });

      expect(count).toBe(0);
      expect((await rowOf(id)).embedding).toBeNull();
    });

    it("another user's NULL row is never repaired: not by the guarded write, not by a save of the same text", async () => {
      const id = await insertMemoryRow(ctx, { user_id: seed.users.other, title: 'Theirs', content: 'their content' });

      const count = await embeddingsRepo.updateMemoryEmbedding(seed.users.author, ctx.tenantId, id, {
        embedding: vec(2),
        model: 'gemini-embedding-001',
        expectedContentHash: embeddedTextHash('Theirs', 'their content'),
        onlyIfMissing: true,
      });
      expect(count).toBe(0);

      const smart = await buildSmart(embedderFake());
      const result = await smart.save(saveCtx('author'), {
        title: 'Theirs',
        content: 'their content',
        tags: [],
        sector: 'knowledge',
      } as never);

      expect(result.action).toBe('created');
      expect(result.memoryId).not.toBe(id);
      expect((await rowOf(id)).embedding).toBeNull();
      expect((await rowOf(result.memoryId!)).embedding).not.toBeNull();
    });

    it('onlyIfMissing never overwrites a vector that is already there', async () => {
      const id = await insertMemoryRow(ctx, { user_id: seed.users.author, title: 'Has', content: 'has vector', embedding: vec(4) });

      const count = await embeddingsRepo.updateMemoryEmbedding(seed.users.author, ctx.tenantId, id, {
        embedding: vec(9),
        model: 'gemini-embedding-001',
        expectedContentHash: embeddedTextHash('Has', 'has vector'),
        onlyIfMissing: true,
      });

      expect(count).toBe(0);
      expect((await rowOf(id)).embedding).toBe(literal(vec(4)));
    });
  });

  it('4. PATCH changes the content and the embedding, embedding_model and embedded_at change with it (one statement)', async () => {
    const oldEmbeddedAt = new Date('2026-01-01T00:00:00Z');
    const id = await insertMemoryRow(ctx, {
      user_id: seed.users.author,
      title: 'Patch me',
      content: 'old patch content',
      embedding: vec(0),
      embedding_model: 'old-model',
      embedded_at: oldEmbeddedAt,
    });
    const embedder = embedderFake(async () => vec(7));
    const service = new MemoriesService(memoriesRepo, {} as never, {} as never, embedder as unknown as EmbeddingsService);
    const scope = { userId: seed.users.author, tenantId: seed.tenantId, teamIds: [] as string[] };

    const updated = await service.update(scope, id, { content: 'new patch content' } as never);

    expect(embedder.generateDocumentEmbedding).toHaveBeenCalledWith('Patch me\n\nnew patch content', {
      context: { tenantId: seed.tenantId, userId: seed.users.author },
    });
    expect((updated as { content: string }).content).toBe('new patch content');
    const stored = await rowOf(id);
    expect(stored.content).toBe('new patch content');
    expect(stored.embedding).toBe(literal(vec(7)));
    expect(stored.embedding_model).toBe('gemini-embedding-001');
    expect(stored.embedded_at!.getTime()).toBeGreaterThan(oldEmbeddedAt.getTime());
  });

  it('4b. a PATCH whose embedding fails is the 503 and the row keeps its old text and vector', async () => {
    const id = await insertMemoryRow(ctx, { user_id: seed.users.author, title: 'Keep', content: 'keep content', embedding: vec(0) });
    const embedder = embedderFake(async () => {
      throw new SafeUpstreamError('Embedding generation', { status: 500 });
    });
    const service = new MemoriesService(memoriesRepo, {} as never, {} as never, embedder as unknown as EmbeddingsService);
    const scope = { userId: seed.users.author, tenantId: seed.tenantId, teamIds: [] as string[] };

    await expect(service.update(scope, id, { content: 'changed' } as never)).rejects.toBeInstanceOf(ServiceUnavailableException);

    const stored = await rowOf(id);
    expect(stored.content).toBe('keep content');
    expect(stored.embedding).toBe(literal(vec(0)));
  });

  it('4c. a title-only PATCH whose other field was edited meanwhile stores NULL, never a vector of the wrong text', async () => {
    const id = await insertMemoryRow(ctx, { user_id: seed.users.author, title: 'Race', content: 'content as observed', embedding: vec(0) });

    // The statement the service issues after observing content "content as observed", but the
    // content changed in between.
    await ctx.prisma.$executeRaw`UPDATE memories SET content = 'edited by someone else' WHERE id = ${id}`;
    await memoriesRepo.updateWithEmbedding(
      seed.users.author, ctx.tenantId,
      id,
      { title: 'Race renamed' },
      { embedding: vec(6), model: 'gemini-embedding-001' },
      { title: 'Race', content: 'content as observed' },
    );

    const stored = await rowOf(id);
    expect(stored.title).toBe('Race renamed');
    expect(stored.content).toBe('edited by someone else');
    expect(stored.embedding).toBeNull();
    expect(stored.embedding_model).toBeNull();
    expect(stored.embedded_at).toBeNull();
  });

  it('4d. updateWithEmbedding with a foreign actor rejects NotFound and leaves content, embedding, model and embedded_at unchanged', async () => {
    const embeddedAt = new Date('2026-01-01T00:00:00Z');
    const id = await insertMemoryRow(ctx, {
      user_id: seed.users.author,
      title: 'Mine',
      content: 'mine content',
      embedding: vec(0),
      embedding_model: 'keep-model',
      embedded_at: embeddedAt,
    });
    const before = await rowOf(id);

    await expect(
      memoriesRepo.updateWithEmbedding(
        seed.users.other, ctx.tenantId,
        id,
        { content: 'hijacked' },
        { embedding: vec(9), model: 'gemini-embedding-001' },
        { title: 'Mine', content: 'mine content' },
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(await rowOf(id)).toEqual(before);
  });

  describe('3b. a retry that lands on the author\'s own NULL row (contained noop) repairs it', () => {
    const containedSave = async (targetId: string, user: string, content: string, embedder = embedderFake(async () => vec(12))) => {
      const smart = await buildSmart(embedder, {
        candidates: [
          { id: targetId, table: 'memories', title: 'Held', content, similarity: 0.9, content_length: content.length, sector: 'knowledge', scope: 'personal' },
        ],
        resolution: { action: 'UPDATE', targetMemoryId: targetId, confidence: 0.9, source: 'llm' },
      });
      return { smart, embedder, run: () => smart.save(saveCtx(user), { title: 'Held', content: 'the held fact', tags: [], sector: 'knowledge' } as never) };
    };

    it('repairs the NULL vector from the row\'s exact text; the answer is noop', async () => {
      const content = 'Base text. the held fact';
      const id = await insertMemoryRow(ctx, { user_id: seed.users.author, title: 'Held', content });
      const { run } = await containedSave(id, 'author', content);

      const result = await run();

      expect(result.action).toBe('noop');
      expect((await rowOf(id)).embedding).toBe(literal(vec(12)));
    });

    it('does not touch a row that already has its vector', async () => {
      const content = 'Base text. the held fact';
      const id = await insertMemoryRow(ctx, { user_id: seed.users.author, title: 'Held', content, embedding: vec(4) });
      const { run } = await containedSave(id, 'author', content);

      await run();

      expect((await rowOf(id)).embedding).toBe(literal(vec(4)));
    });

    it('never repairs a teammate\'s NULL row', async () => {
      const content = 'Base text. the held fact';
      const id = await insertMemoryRow(ctx, { user_id: seed.users.other, title: 'Held', content });
      const { run } = await containedSave(id, 'author', content);

      await run();

      expect((await rowOf(id)).embedding).toBeNull();
    });
  });

  it('5. updateMemoryEmbedding with a wrong hash, a wrong actor or a wrong updated_at returns 0 and leaves the row unchanged', async () => {
    const id = await insertMemoryRow(ctx, {
      user_id: seed.users.author,
      title: 'Guarded',
      content: 'guarded content',
      embedding: vec(1),
      embedding_model: 'keep-model',
    });
    const before = await rowOf(id);
    const args = { embedding: vec(8), model: 'gemini-embedding-001' };

    const wrongHash = await embeddingsRepo.updateMemoryEmbedding(seed.users.author, ctx.tenantId, id, {
      ...args,
      expectedContentHash: embeddedTextHash('Guarded', 'other text'),
    });
    const wrongActor = await embeddingsRepo.updateMemoryEmbedding(seed.users.other, ctx.tenantId, id, {
      ...args,
      expectedContentHash: embeddedTextHash('Guarded', 'guarded content'),
    });
    const wrongUpdatedAt = await embeddingsRepo.updateMemoryEmbedding(seed.users.author, ctx.tenantId, id, {
      ...args,
      expectedUpdatedAt: new Date(before.updated_at.getTime() - 60_000),
    });

    expect([wrongHash, wrongActor, wrongUpdatedAt]).toEqual([0, 0, 0]);
    expect(await rowOf(id)).toEqual(before);

    // and the matching guards do write (count 1): the hash form, then the updated_at form
    expect(
      await embeddingsRepo.updateMemoryEmbedding(seed.users.author, ctx.tenantId, id, {
        ...args,
        expectedContentHash: embeddedTextHash('Guarded', 'guarded content'),
      }),
    ).toBe(1);
    expect((await rowOf(id)).embedding).toBe(literal(vec(8)));
    expect(
      await embeddingsRepo.updateMemoryEmbedding(seed.users.author, ctx.tenantId, id, {
        embedding: vec(10),
        model: 'gemini-embedding-001',
        expectedUpdatedAt: before.updated_at,
      }),
    ).toBe(1);
    expect((await rowOf(id)).embedding).toBe(literal(vec(10)));
  });

  it('6. a 10000-character PATCH is accepted by the DTO and stored with its vector; 10001 is rejected', async () => {
    const ok = plainToInstance(UpdateMemoryDto, { content: 'a'.repeat(10000) });
    expect(await validate(ok, { whitelist: true, forbidNonWhitelisted: true })).toHaveLength(0);
    const tooBig = plainToInstance(UpdateMemoryDto, { content: 'a'.repeat(10001) });
    expect((await validate(tooBig, { whitelist: true, forbidNonWhitelisted: true })).some((e) => e.property === 'content')).toBe(true);

    const id = await insertMemoryRow(ctx, { user_id: seed.users.author, title: 'Big', content: 'small', embedding: vec(0) });
    const service = new MemoriesService(memoriesRepo, {} as never, {} as never, embedderFake(async () => vec(11)) as unknown as EmbeddingsService);
    await service.update({ userId: seed.users.author, tenantId: seed.tenantId, teamIds: [] }, id, { content: 'b'.repeat(10000) } as never);

    const stored = await rowOf(id);
    expect(stored.content).toHaveLength(10000);
    expect(stored.embedding).toBe(literal(vec(11)));
  });

  it('7. UPDATE with a concurrent writer between the pre-lock read and the lock stores NULL (never stale), then the post-commit repair fills the FINAL text vector', async () => {
    const targetId = randomUUID();
    await insertMemoryRow(ctx, {
      id: targetId,
      user_id: seed.users.author,
      title: 'Target',
      content: 'Base content of the target',
      tags: ['old'],
      embedding: vec(0),
    });
    const calls: string[] = [];
    let embeddingDuringRepair: string | null | undefined;
    const embedder = embedderFake();
    embedder.generateDocumentEmbedding.mockImplementation(async (text: string) => {
      calls.push(text);
      if (calls.length === 1) return vec(1); // save(): the saver's own text
      if (calls.length === 2) {
        // pre-lock embedding of the merge: a concurrent writer commits a change to the base right after it
        await ctx.prisma.$executeRaw`UPDATE memories SET content = 'Base content of the target edited concurrently' WHERE id = ${targetId}`;
        return vec(2);
      }
      // post-commit: at this moment the row must hold NULL, not the stale vec(2) nor the old vec(0)
      embeddingDuringRepair = (await rowOf(targetId)).embedding;
      return vec(3);
    });
    const smart = await buildSmart(embedder, {
      candidates: [
        {
          id: targetId,
          table: 'memories',
          title: 'Target',
          content: 'Base content of the target',
          similarity: 0.9,
          content_length: 26,
          sector: 'knowledge',
          scope: 'personal',
        },
      ],
      resolution: { action: 'UPDATE', targetMemoryId: targetId, confidence: 0.9, source: 'llm' },
    });

    const result = await smart.save(saveCtx('author'), {
      title: 'Target',
      content: 'a fresh fact about the target',
      tags: ['new'],
      sector: 'knowledge',
    } as never);

    expect(result.action).toBe('updated');
    expect(calls).toHaveLength(3);
    const stored = await rowOf(targetId);
    expect(stored.content).toContain('edited concurrently');
    expect(stored.content).toContain('a fresh fact about the target');
    expect(calls[2]).toBe(`Target\n\n${stored.content}`);
    expect(embeddingDuringRepair).toBeNull();
    expect(stored.embedding).toBe(literal(vec(3)));
    expect(stored.embedding).not.toBe(literal(vec(2)));
  });

  it('7b. UPDATE without a concurrent writer stores content and vector in the locked statement (no repair call)', async () => {
    const targetId = randomUUID();
    await insertMemoryRow(ctx, {
      id: targetId,
      user_id: seed.users.author,
      title: 'Quiet',
      content: 'Quiet base content',
      embedding: vec(0),
    });
    const embedder = embedderFake();
    embedder.generateDocumentEmbedding.mockResolvedValueOnce(vec(1)).mockResolvedValueOnce(vec(4));
    const smart = await buildSmart(embedder, {
      candidates: [
        { id: targetId, table: 'memories', title: 'Quiet', content: 'Quiet base content', similarity: 0.9, content_length: 18, sector: 'knowledge', scope: 'personal' },
      ],
      resolution: { action: 'UPDATE', targetMemoryId: targetId, confidence: 0.9, source: 'llm' },
    });

    const result = await smart.save(saveCtx('author'), { title: 'Quiet', content: 'one more quiet fact', tags: [], sector: 'knowledge' } as never);

    expect(result.action).toBe('updated');
    expect(embedder.generateDocumentEmbedding).toHaveBeenCalledTimes(2);
    const stored = await rowOf(targetId);
    expect(stored.content).toContain('one more quiet fact');
    expect(stored.embedding).toBe(literal(vec(4)));
  });
});
