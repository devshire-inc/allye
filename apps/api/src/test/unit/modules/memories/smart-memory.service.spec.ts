import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository';
import { RelationClassifierService } from '../../../../modules/memories/relation-classifier.service';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service';
import { SectorClassifierService } from '../../../../modules/memories/sector-classifier.service';
import { PrismaService } from '../../../../database/prisma.service';
import { inferSectorFromTags } from '../../../../modules/memories/sector-heuristics';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service';
import {
  EmbeddingsRepository,
  embeddedTextHash,
} from '../../../../modules/embeddings/infrastructure/embeddings.repository';
import { MemoryAccessQueueService } from '../../../../modules/memories/memory-access-queue.service.js';
import { RerankerService } from '../../../../modules/memories/retrieval/reranker.service';
import { ConfigService } from '@nestjs/config';

// ALY-37.3 (AC-20): every LLM/embedding collaborator is a test double; no provider SDK is
// mocked by path. The real services are exercised with port fakes in their own specs.

/**
 * ALY-36.8 test double of MemoriesRepository.updateAggregatedLocked: getOwned
 * plays the locked row, updateAggregated plays the guarded write, so the
 * existing UPDATE assertions keep their meaning. The real lock/transaction
 * behaviour is proven in memories.repository.spec.ts and update-concurrency.spec.ts.
 */
const lockedUpdateDouble =
  (repo: { getOwned: jest.Mock; updateAggregated: jest.Mock }) =>
  async (actor: string, tenantId: string, id: string, compute: (row: any) => any, opts: { vector?: { textHash: string } } = {}) => {
    const row = await repo.getOwned(actor, tenantId, id, { withContent: true });
    if (!row) return { kind: 'not_found' };
    const out = compute(row);
    if (out.kind === 'skip') return { kind: 'skipped', reason: out.reason, row };
    const updated = await repo.updateAggregated(actor, id, { content: out.content, tags: out.tags });
    if (!updated) return { kind: 'not_found' };
    // ALY-36.11: like the repository, the pre-lock vector is stored only for the exact merged text.
    const vectorWritten = opts.vector?.textHash === embeddedTextHash(row.title, out.content);
    return {
      kind: 'updated',
      row,
      updated: {
        title: updated.title,
        content: out.content,
        tags: updated.tags,
        updated_at: updated.updated_at,
        vectorWritten,
      },
    };
  };

const createMockMemoriesRepository = (prisma: () => { $transaction: jest.Mock }) => {
  const create = jest.fn();
  const repo = {
  create,
  getOwnedEmbeddingState: jest.fn().mockResolvedValue(null),
  // TEMA-2138: smart save writes through the dedup-guarded path. Delegating
  // to `create` keeps every assertion in this file meaningful; the dedup
  // behaviour itself is covered by memory-save-idempotency.spec.ts.
  createUnlessExactDuplicate: jest.fn(async (u: string, data: any, _vector?: unknown, _teams?: unknown, opts?: any): Promise<any> => {
    // ALY-342 AC-22, as the real one: a replacement is a step of the insert transaction, and undoes it when it fails.
    if (opts?.replace) {
      return prisma().$transaction(async (tx: unknown) => {
        const replaced = (await repo.invalidate(tx, u, data.tenant_id, opts.replace.targetId, 'mem-new')) === 1;
        const memory = await create(u, data);
        await opts.replace.afterInsert(tx, memory.id, replaced);
        return { memory, deduplicated: false };
      });
    }
    return { memory: await create(u, data), deduplicated: false };
  }),
  getOwned: jest.fn(),
  update: jest.fn(),
  updateAggregated: jest.fn(),
  updateAccessCount: jest.fn(),
  invalidate: jest.fn(),
  list: jest.fn().mockResolvedValue([]),
  findManyByIds: jest.fn().mockResolvedValue([]),
  // ALY-36.4: every search hit is re-checked through hydration, so the default
  // echoes the ids as visible rows authored by the caller.
  findManyByIdsScoped: jest
    .fn()
    .mockImplementation(async (ids: string[], userId: string) =>
      ids.map((id) => ({ id, user_id: userId })),
    ),
  updateAggregatedLocked: jest.fn(),
  };
  repo.updateAggregatedLocked.mockImplementation(lockedUpdateDouble(repo));
  return repo;
};

const createMockMemoryRelationsRepository = () => ({
  create: jest.fn(),
  createMany: jest.fn(),
  findOutgoing: jest.fn(),
  findIncoming: jest.fn(),
  findNeighborsForMemories: jest.fn().mockResolvedValue([]),
});

const createMockRelationClassifier = () => ({
  classifyAndLink: jest.fn().mockResolvedValue([]),
});

// Default ADD keeps the pre-resolver behavior for the existing save()
// scenarios; conflict-outcome tests override per test.
const createMockConflictResolver = () => ({
  resolve: jest
    .fn()
    .mockResolvedValue({ action: 'ADD', confidence: 1, source: 'fallback' }),
});

const createMockPrismaService = () => ({
  // Mimics Prisma's interactive-callback signature so we can observe
  // calls placed through the transaction path.
  $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
    cb({ __tx: true }),
  ),
});

// Default behavior mirrors the real service's no-LLM contract (tag
// heuristic fallback) so pre-existing placement tests keep their meaning;
// LLM scenarios override per test.
const createMockSectorClassifier = () => ({
  classifySector: jest
    .fn()
    .mockImplementation(({ tags }: { tags?: string[] }) =>
      Promise.resolve({
        sector: inferSectorFromTags(tags),
        confidence: 0,
        source: 'fallback',
      }),
    ),
});

const createMockEmbeddingsService = () => {
  const generateDocumentEmbedding = jest.fn();
  return {
    generateDocumentEmbedding,
    // AC-24: embedQuery is the search seam; today it embeds with the document
    // task type, so the double delegates to the document mock (same vector,
    // same failure) and tests can still stub one place.
    embedQuery: jest.fn((text: string) => generateDocumentEmbedding(text)),
    formatEmbeddingForPg: jest.fn(),
  };
};

const createMockEmbeddingsRepository = () => ({
  searchSimilarMemories: jest.fn(),
  updateMemoryEmbedding: jest.fn(),
  searchMemoriesLight: jest.fn(),
  searchMemoriesFts: jest.fn().mockResolvedValue([]),
});

// Default: HYBRID_SEARCH_ENABLED off, all other flags at their defaults —
// mirrors the real ConfigService.get contract (undefined for unset keys).
const createMockConfigService = () => ({
  get: jest.fn().mockReturnValue(undefined),
});

// Default: reranking never runs unless a test opts in via a "cohere" result —
// mirrors RerankerService's own default of degrading safely.
const createMockRerankerService = () => ({
  rerank: jest.fn().mockResolvedValue({ items: [], source: 'skipped' }),
});

const createMockMemorySkillLinkService = () => ({
  createLink: jest.fn(),
  getMemorySkillLinks: jest.fn().mockResolvedValue([]),
  getSkillMemoryLinks: jest.fn().mockResolvedValue([]),
  removeLink: jest.fn(),
  updateStrength: jest.fn(),
  autoLinkSkills: jest.fn().mockResolvedValue(0),
});

describe('SmartMemoryService (graph flow)', () => {
  let service: SmartMemoryService;
  let memoriesRepo: ReturnType<typeof createMockMemoriesRepository>;
  let memoryRelationsRepo: ReturnType<typeof createMockMemoryRelationsRepository>;
  let classifier: ReturnType<typeof createMockRelationClassifier>;
  let conflictResolver: ReturnType<typeof createMockConflictResolver>;
  let prisma: ReturnType<typeof createMockPrismaService>;
  let sectorClassifier: ReturnType<typeof createMockSectorClassifier>;
  let embeddingsService: ReturnType<typeof createMockEmbeddingsService>;
  let embeddingsRepo: ReturnType<typeof createMockEmbeddingsRepository>;
  let skillLinkService: ReturnType<typeof createMockMemorySkillLinkService>;
  let configService: ReturnType<typeof createMockConfigService>;
  let rerankerService: ReturnType<typeof createMockRerankerService>;

  const userId = 'user-1';
  /**
   * Stand-in for the shared visibility predicate (ALY-36): the search hits
   * resolve as caller-authored rows; `rows` adds peers (or overrides a hit).
   */
  const visibleHitsAnd =
    (hitIds: string[], rows: Array<Record<string, unknown>> = []) =>
    async (ids: string[]) =>
      ids.flatMap((id) => {
        const extra = rows.find((r) => r.id === id);
        if (extra) return [{ user_id: userId, ...extra }];
        return hitIds.includes(id) ? [{ id, user_id: userId }] : [];
      });
  const baseDto = {
    title: 'Memory Title',
    content: 'Memory content',
    tags: ['tag-1'],
  };
  // TEMA-2110: services receive the request context resolved by AuthGuard
  const baseCtx = {
    userId,
    activeTeamId: null as string | null,
    tenantId: 'tenant-1',
    teamIds: [] as string[],
  };
  const teamCtx = {
    userId,
    activeTeamId: 'team-1',
    tenantId: 'tenant-1',
    teamIds: ['team-1'],
  };
  // ALY-24: multi-team caller without X-Team-Id (no active team resolved)
  const multiTeamCtx = {
    userId,
    activeTeamId: null as string | null,
    tenantId: 'tenant-1',
    teamIds: ['team-a', 'team-b'],
  };

  beforeEach(() => {
    jest.clearAllMocks();
    memoriesRepo = createMockMemoriesRepository(() => prisma);
    memoryRelationsRepo = createMockMemoryRelationsRepository();
    classifier = createMockRelationClassifier();
    conflictResolver = createMockConflictResolver();
    prisma = createMockPrismaService();
    sectorClassifier = createMockSectorClassifier();
    embeddingsService = createMockEmbeddingsService();
    embeddingsRepo = createMockEmbeddingsRepository();
    configService = createMockConfigService();

    embeddingsService.generateDocumentEmbedding.mockResolvedValue([0.1, 0.2, 0.3]);
    embeddingsService.formatEmbeddingForPg.mockReturnValue('[0.1,0.2,0.3]');
    embeddingsRepo.updateMemoryEmbedding.mockResolvedValue(1);
    memoriesRepo.updateAccessCount.mockResolvedValue(undefined);
    skillLinkService = createMockMemorySkillLinkService();
    rerankerService = createMockRerankerService();
  });

  let accessQueue: { record: jest.Mock };

  // ALY-37.7: a frozen clock makes the deadline step budgets exact (20000 ms at entry).
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  async function createService() {
    accessQueue = { record: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SmartMemoryService,
        { provide: MemoriesRepository, useValue: memoriesRepo },
        { provide: MemoryRelationsRepository, useValue: memoryRelationsRepo },
        { provide: RelationClassifierService, useValue: classifier },
        { provide: ConflictResolverService, useValue: conflictResolver },
        { provide: PrismaService, useValue: prisma },
        { provide: SectorClassifierService, useValue: sectorClassifier },
        { provide: EmbeddingsService, useValue: embeddingsService },
        { provide: EmbeddingsRepository, useValue: embeddingsRepo },
        { provide: MemorySkillLinkService, useValue: skillLinkService },
        { provide: ConfigService, useValue: configService },
        { provide: RerankerService, useValue: rerankerService },
        { provide: MemoryAccessQueueService, useValue: accessQueue },
      ],
    }).compile();

    service = module.get<SmartMemoryService>(SmartMemoryService);
  }

  describe('save()', () => {
    it('[AC-24] save-time embedding (dedupe input) stays on the document path, never embedQuery', async () => {
      await createService();
      memoriesRepo.createUnlessExactDuplicate?.mockResolvedValue?.({ memory: { id: 'm1' }, deduplicated: false });

      await service
        .save({ userId: 'u1', tenantId: 't1', teamIds: [] } as any, { title: 'T', content: 'C' } as any)
        .catch(() => undefined);

      expect(embeddingsService.generateDocumentEmbedding).toHaveBeenCalledWith('T\n\nC', expect.objectContaining({ timeoutMs: 8000 }));
      expect(embeddingsService.embedQuery).not.toHaveBeenCalled();
    });

    it('creates a new memory with empty links when no similar memories are found', async () => {
      await createService();
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([]);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-1',
        title: baseDto.title,
        tags: baseDto.tags,
      });

      const result = await service.save(baseCtx, baseDto as any);

      expect(result).toEqual(
        expect.objectContaining({
          action: 'created',
          memoryId: 'mem-1',
          title: baseDto.title,
          tags: baseDto.tags,
          links: [],
          reason: 'No similar memories found',
        }),
      );
      expect(memoriesRepo.create).toHaveBeenCalledWith(
        userId,
        expect.objectContaining({ title: baseDto.title, content: baseDto.content }),
      );
      expect(classifier.classifyAndLink).not.toHaveBeenCalled();
    });

    it('routes a >=0.95 near-duplicate through the resolver instead of rejecting (NOOP)', async () => {
      await createService();
      // ALY-36.9 (AC-07): a NOOP is only valid toward a memory the saver authored.
      memoriesRepo.getOwned.mockResolvedValue({ id: 'owned-target' });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { id: 'mem-dup', title: 'Existing', content: 'Existing content', similarity: 0.97 },
      ]);
      conflictResolver.resolve.mockResolvedValue({
        action: 'NOOP',
        targetMemoryId: 'mem-dup',
        confidence: 0.97,
        source: 'llm',
      });

      const result = await service.save(baseCtx, baseDto as any);

      expect(conflictResolver.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          similar: expect.arrayContaining([expect.objectContaining({ id: 'mem-dup' })]),
        }),
      expect.objectContaining({ signal: expect.any(AbortSignal), timeoutMs: 20000 }));
      expect(result.action).toBe('noop');
      expect(result.memoryId).toBe('mem-dup');
      expect(result.title).toBe('Existing');
      expect(result.similarity).toBeCloseTo(0.97, 5);
      expect(memoriesRepo.create).not.toHaveBeenCalled();
      expect(classifier.classifyAndLink).not.toHaveBeenCalled();
    });

    it('creates a memory and persists classifier-returned links (LLM path)', async () => {
      await createService();
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { id: 'mem-a', title: 'A', content: 'A', similarity: 0.8 },
        { id: 'mem-b', title: 'B', content: 'B', similarity: 0.72 },
      ]);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: baseDto.title,
        tags: baseDto.tags,
      });
      classifier.classifyAndLink.mockResolvedValue([
        {
          targetMemoryId: 'mem-a',
          targetTitle: 'A',
          relationType: 'extends',
          strength: 0.85,
          reason: 'Adds detail',
        },
      ]);

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.action).toBe('created');
      expect(result.memoryId).toBe('mem-new');
      expect(result.links).toHaveLength(1);
      expect(result.links?.[0]).toEqual(
        expect.objectContaining({ targetMemoryId: 'mem-a', relationType: 'extends' }),
      );
      expect(classifier.classifyAndLink).toHaveBeenCalledWith(
        expect.objectContaining({
          userId, tenantId: 'tenant-1',
          newMemoryId: 'mem-new',
          similar: expect.arrayContaining([
            expect.objectContaining({ id: 'mem-a' }),
            expect.objectContaining({ id: 'mem-b' }),
          ]),
        }),
      expect.objectContaining({ signal: expect.any(AbortSignal), timeoutMs: 20000 }));
    });

    it('creates a memory with "similar" fallback link when classifier returns embedding fallback', async () => {
      await createService();
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { id: 'mem-x', title: 'X', content: 'X', similarity: 0.74 },
      ]);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: baseDto.title,
        tags: baseDto.tags,
      });
      classifier.classifyAndLink.mockResolvedValue([
        {
          targetMemoryId: 'mem-x',
          targetTitle: 'X',
          relationType: 'similar',
          strength: 0.74,
          reason: 'embedding fallback',
        },
      ]);

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.action).toBe('created');
      expect(result.links?.[0].relationType).toBe('similar');
      expect(result.links?.[0].strength).toBeCloseTo(0.74, 5);
    });

    it('passes both a near-duplicate and a linkable candidate to the resolver', async () => {
      await createService();
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { id: 'mem-dup', title: 'Dup', content: 'Dup', similarity: 0.97, owned: true },
        { id: 'mem-link', title: 'Link', content: 'Link', similarity: 0.72, owned: true },
      ]);
      conflictResolver.resolve.mockResolvedValue({
        action: 'UPDATE',
        targetMemoryId: 'mem-dup',
        mergedContent: 'Dup\n\n---\n**Update**: Memory content',
        confidence: 0.95,
        source: 'llm',
      });
      memoriesRepo.getOwned.mockResolvedValue({
        id: 'mem-dup',
        user_id: userId,
        title: 'Dup',
        content: 'Dup',
        tags: [],
        sector: 'knowledge',
        scope: 'personal',
        created_at: new Date('2026-01-01T00:00:00Z'),
        updated_at: new Date('2026-01-01T00:00:00Z'),
      });
      memoriesRepo.updateAggregated.mockResolvedValue({
        id: 'mem-dup',
        title: 'Dup',
        content: 'Dup\n\n---\n**Update**: Memory content',
        tags: ['tag-1'],
        updated_at: new Date('2026-07-02T12:00:00Z'),
      });

      const result = await service.save(baseCtx, baseDto as any);

      expect(conflictResolver.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          similar: [
            { id: 'mem-dup', title: 'Dup', content: 'Dup', similarity: 0.97, owned: true },
            { id: 'mem-link', title: 'Link', content: 'Link', similarity: 0.72, owned: true },
          ],
        }),
      expect.objectContaining({ signal: expect.any(AbortSignal), timeoutMs: 20000 }));
      expect(result.action).toBe('updated');
      expect(result.memoryId).toBe('mem-dup');
      expect(memoriesRepo.create).not.toHaveBeenCalled();
      expect(classifier.classifyAndLink).not.toHaveBeenCalled();
    });

    it('persists the memory even when the classifier throws (failure is isolated)', async () => {
      await createService();
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { id: 'mem-a', title: 'A', content: 'A', similarity: 0.75 },
      ]);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: baseDto.title,
        tags: baseDto.tags,
      });
      classifier.classifyAndLink.mockRejectedValue(new Error('LLM boom'));

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.action).toBe('created');
      expect(result.memoryId).toBe('mem-new');
      expect(result.links).toEqual([]);
    });

    it('AC-15: an embedding generation error is a 503 EMBEDDING_UNAVAILABLE - save fails early and writes nothing', async () => {
      await createService();
      embeddingsService.generateDocumentEmbedding.mockRejectedValue(new Error('embed down'));

      const err = await service.save(baseCtx, baseDto as any).catch((e) => e);

      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(err.getResponse()).toEqual({ code: 'EMBEDDING_UNAVAILABLE', message: 'memories.embedding_unavailable' });
      expect(memoriesRepo.create).not.toHaveBeenCalled();
      expect(memoriesRepo.createUnlessExactDuplicate).not.toHaveBeenCalled();
    });

    it('routes the exact 0.95 boundary through the resolver rather than special-casing it', async () => {
      await createService();
      // ALY-36.9 (AC-07): a NOOP is only valid toward a memory the saver authored.
      memoriesRepo.getOwned.mockResolvedValue({ id: 'owned-target' });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { id: 'mem-edge', title: 'Edge', content: 'Edge', similarity: 0.95 },
      ]);
      conflictResolver.resolve.mockResolvedValue({
        action: 'NOOP',
        targetMemoryId: 'mem-edge',
        confidence: 0.95,
        source: 'llm',
      });

      const result = await service.save(baseCtx, baseDto as any);

      expect(conflictResolver.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          similar: [{ id: 'mem-edge', title: 'Edge', content: 'Edge', similarity: 0.95, owned: true }],
        }),
      expect.objectContaining({ signal: expect.any(AbortSignal), timeoutMs: 20000 }));
      expect(result.action).toBe('noop');
      expect(result.memoryId).toBe('mem-edge');
    });

    it('respects the exact 0.60 boundary — boundary is inclusive (link)', async () => {
      await createService();
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { id: 'mem-low', title: 'Low', content: 'Low', similarity: 0.6 },
      ]);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: baseDto.title,
        tags: baseDto.tags,
      });
      classifier.classifyAndLink.mockResolvedValue([
        {
          targetMemoryId: 'mem-low',
          targetTitle: 'Low',
          relationType: 'similar',
          strength: 0.6,
        },
      ]);

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.action).toBe('created');
      expect(classifier.classifyAndLink).toHaveBeenCalled();
      expect(result.links).toHaveLength(1);
    });

    it('mentions multiple memory links and skill links in the reason summary', async () => {
      await createService();
      skillLinkService.autoLinkSkills.mockResolvedValue(2);
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { id: 'mem-a', title: 'A', content: 'A', similarity: 0.75 },
      ]);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: baseDto.title,
        tags: baseDto.tags,
      });
      classifier.classifyAndLink.mockResolvedValue([
        {
          targetMemoryId: 'mem-a',
          targetTitle: 'A',
          relationType: 'similar',
          strength: 0.75,
        },
        {
          targetMemoryId: 'mem-b',
          targetTitle: 'B',
          relationType: 'similar',
          strength: 0.7,
        },
      ]);

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.reason).toContain('memory links');
      expect(result.reason).toContain('skill links');
    });

    it('uses "No classifier-approved relations" when similar exist but classifier returns none', async () => {
      await createService();
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { id: 'mem-a', title: 'A', content: 'A', similarity: 0.75 },
      ]);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: baseDto.title,
        tags: baseDto.tags,
      });
      classifier.classifyAndLink.mockResolvedValue([]);

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.reason).toBe('No classifier-approved relations');
    });

    it('isolates autoLinkSkills failures (save still succeeds)', async () => {
      await createService();
      skillLinkService.autoLinkSkills.mockRejectedValue(new Error('skill link down'));
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([]);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: baseDto.title,
        tags: baseDto.tags,
      });

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.action).toBe('created');
      expect(result.memoryId).toBe('mem-new');
    });

    it('uses singular wording when only one memory link and one skill link', async () => {
      await createService();
      skillLinkService.autoLinkSkills.mockResolvedValue(1);
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { id: 'mem-a', title: 'A', content: 'A', similarity: 0.75 },
      ]);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: baseDto.title,
        tags: baseDto.tags,
      });
      classifier.classifyAndLink.mockResolvedValue([
        {
          targetMemoryId: 'mem-a',
          targetTitle: 'A',
          relationType: 'similar',
          strength: 0.75,
        },
      ]);

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.reason).toContain('1 memory link');
      expect(result.reason).toContain('1 skill link');
    });

    it('passes activeTeamId through to the dedup search so team memories are visible', async () => {
      await createService();
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([]);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: baseDto.title,
        tags: baseDto.tags,
      });

      await service.save(teamCtx, baseDto as any);

      const call = embeddingsRepo.searchSimilarMemories.mock.calls[0];
      expect(call[0]).toBe(userId);
      expect(call[7]).toBe('team-1');
      // ALY-223.2: the real tenant and the caller's authorized teams travel with it.
      expect(call[1]).toBe(teamCtx.tenantId);
      expect(call[2]).toEqual(teamCtx.teamIds);
    });

    it('passes null team to the dedup search when no active team', async () => {
      await createService();
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([]);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: baseDto.title,
        tags: baseDto.tags,
      });

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.action).toBe('created');
      expect(embeddingsRepo.searchSimilarMemories.mock.calls[0][7]).toBeNull();
    });

    // TEMA-2111 — placement derivation (scope/pinned/team_id/tenant_id)
    describe('placement derivation', () => {
      beforeEach(() => {
        embeddingsRepo.searchSimilarMemories.mockResolvedValue([]);
        memoriesRepo.create.mockResolvedValue({
          id: 'mem-new',
          title: baseDto.title,
          tags: baseDto.tags,
        });
      });

      it('team sector with an active team persists scope=team, team_id and tenant_id', async () => {
        await createService();

        await service.save(teamCtx, { ...baseDto, sector: 'decisions' } as any);

        expect(memoriesRepo.create).toHaveBeenCalledWith(
          userId,
          expect.objectContaining({
            sector: 'decisions',
            scope: 'team',
            team_id: 'team-1',
            tenant_id: 'tenant-1',
            pinned: false,
          }),
        );
      });

      it('preferences stays personal and pinned even with an active team', async () => {
        await createService();

        await service.save(teamCtx, { ...baseDto, sector: 'preferences' } as any);

        expect(memoriesRepo.create).toHaveBeenCalledWith(
          userId,
          expect.objectContaining({
            sector: 'preferences',
            scope: 'personal',
            team_id: null,
            pinned: true,
          }),
        );
      });

      it('GRACEFUL FALLBACK: team sector without active team saves as personal — never 422', async () => {
        await createService();

        const result = await service.save(baseCtx, {
          ...baseDto,
          tags: ['decision'],
        } as any);

        expect(result.action).toBe('created');
        expect(memoriesRepo.create).toHaveBeenCalledWith(
          userId,
          expect.objectContaining({
            sector: 'decisions',
            scope: 'personal',
            team_id: null,
          }),
        );
      });

      it('defaults to knowledge when sector absent and tags unmapped', async () => {
        await createService();

        await service.save(teamCtx, baseDto as any);

        expect(memoriesRepo.create).toHaveBeenCalledWith(
          userId,
          expect.objectContaining({ sector: 'knowledge', scope: 'team' }),
        );
      });

      it('treats an activeTeamId outside teamIds as no team (defensive)', async () => {
        await createService();
        const spoofedCtx = {
          userId,
          activeTeamId: 'team-x',
          tenantId: 'tenant-1',
          teamIds: ['team-y'],
        };

        await service.save(spoofedCtx, { ...baseDto, sector: 'decisions' } as any);

        expect(memoriesRepo.create).toHaveBeenCalledWith(
          userId,
          expect.objectContaining({ scope: 'personal', team_id: null }),
        );
      });

      it('exposes the derived sector and scope on the created response', async () => {
        await createService();

        const result = await service.save(teamCtx, {
          ...baseDto,
          sector: 'incidents',
        } as any);

        expect(result.action).toBe('created');
        expect(result.sector).toBe('incidents');
        expect(result.scope).toBe('team');
      });
    });

    // TEMA-2054 — LLM sector classification when no explicit override
    describe('LLM sector classification', () => {
      beforeEach(() => {
        embeddingsRepo.searchSimilarMemories.mockResolvedValue([]);
        memoriesRepo.create.mockResolvedValue({
          id: 'mem-new',
          title: baseDto.title,
          tags: baseDto.tags,
        });
      });

      it('never calls the sector classifier when an explicit override is present', async () => {
        await createService();

        await service.save(teamCtx, { ...baseDto, sector: 'plans' } as any);

        expect(sectorClassifier.classifySector).not.toHaveBeenCalled();
        expect(memoriesRepo.create).toHaveBeenCalledWith(
          userId,
          expect.objectContaining({ sector: 'plans' }),
        );
      });

      it('classifies via LLM when sector is absent and persists the classified sector', async () => {
        await createService();
        sectorClassifier.classifySector.mockResolvedValue({
          sector: 'patterns',
          confidence: 0.9,
          source: 'llm',
        });

        const result = await service.save(teamCtx, baseDto as any);

        expect(sectorClassifier.classifySector).toHaveBeenCalledWith({
          title: baseDto.title,
          content: baseDto.content,
          tags: baseDto.tags,
        }, expect.objectContaining({ signal: expect.any(AbortSignal), timeoutMs: 10000 }));
        expect(memoriesRepo.create).toHaveBeenCalledWith(
          userId,
          expect.objectContaining({ sector: 'patterns', scope: 'team' }),
        );
        expect(result.sector).toBe('patterns');
      });

      it('derives scope and pinned from the LLM sector (preferences → personal + pinned)', async () => {
        await createService();
        sectorClassifier.classifySector.mockResolvedValue({
          sector: 'preferences',
          confidence: 0.8,
          source: 'llm',
        });

        await service.save(teamCtx, baseDto as any);

        expect(memoriesRepo.create).toHaveBeenCalledWith(
          userId,
          expect.objectContaining({
            sector: 'preferences',
            scope: 'personal',
            team_id: null,
            pinned: true,
          }),
        );
      });

      it('falls back to the tag heuristic when the classifier throws (defensive — save never fails)', async () => {
        await createService();
        sectorClassifier.classifySector.mockRejectedValue(new Error('classifier boom'));

        const result = await service.save(teamCtx, {
          ...baseDto,
          tags: ['decision'],
        } as any);

        expect(result.action).toBe('created');
        expect(memoriesRepo.create).toHaveBeenCalledWith(
          userId,
          expect.objectContaining({ sector: 'decisions' }),
        );
      });
    });

    it('falls back to dto title and tags when create returns nulls', async () => {
      await createService();
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([]);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: null,
        tags: null,
      });

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.title).toBe(baseDto.title);
      expect(result.tags).toEqual(baseDto.tags);
    });
  });

  describe('search()', () => {
    it('[AC-24] embeds the query through embedQuery, not the document path, exactly once', async () => {
      await createService();
      embeddingsService.embedQuery.mockResolvedValueOnce([0.9, 0.8, 0.7]);
      embeddingsService.generateDocumentEmbedding.mockClear();
      embeddingsService.formatEmbeddingForPg.mockReturnValue('[0.9,0.8,0.7]');

      await service.search(baseCtx, { query: 'where is the deploy doc' } as any);

      expect(embeddingsService.embedQuery).toHaveBeenCalledTimes(1);
      expect(embeddingsService.embedQuery).toHaveBeenCalledWith('where is the deploy doc', { context: { tenantId: 'tenant-1', userId } });
      expect(embeddingsService.generateDocumentEmbedding).not.toHaveBeenCalled();
      expect(embeddingsService.formatEmbeddingForPg).toHaveBeenCalledWith([0.9, 0.8, 0.7]);
    });

    it('[AC-24] a query embedding failure still degrades to the text fallback (search differs from save)', async () => {
      await createService();
      embeddingsService.embedQuery.mockRejectedValueOnce(new Error('down'));
      memoriesRepo.list.mockResolvedValue([
        { id: 'mem-t', title: 'T', tags: [], created_at: new Date(), updated_at: new Date(), priority_score: 0.4 },
      ]);

      const result = await service.search(baseCtx, { query: 'x' } as any);

      expect(result.map((r: any) => r.id)).toEqual(['mem-t']);
    });

    const lightHit = (id: string, priority = 0.5, similarity = 0.8) => ({
      id,
      title: `T-${id}`,
      tags: ['t'],
      priority_score: priority,
      similarity,
      created_at: new Date(),
      updated_at: new Date(),
    });

    it('uses searchMemoriesLight (no content) by default and retries on empty with fallback threshold', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([lightHit('mem-f', 0.6, 0.6)]);

      const result = await service.search(baseCtx, { query: 'anything', limit: 5 } as any);

      expect(embeddingsRepo.searchMemoriesLight).toHaveBeenCalledTimes(2);
      const [, , , primaryThreshold] = embeddingsRepo.searchMemoriesLight.mock.calls[0];
      const [, , , fallbackThreshold] = embeddingsRepo.searchMemoriesLight.mock.calls[1];
      expect(primaryThreshold).toBeCloseTo(0.75, 5);
      expect(fallbackThreshold).toBeCloseTo(0.55, 5);
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual(
        expect.objectContaining({ id: 'mem-f', priorityScore: 0.6 }),
      );
      expect(result[0].content).toBeUndefined();
    });

    it('hydrates content via findManyByIdsScoped when return_content=true', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        { id: 'mem-1', user_id: userId, content: 'FULL' },
      ]);

      const result = await service.search(baseCtx, {
        query: 'q',
        limit: 5,
        return_content: true,
      } as any);

      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenCalledWith(
        ['mem-1'],
        userId,
        [],
        { includeContent: true, tenantId: 'tenant-1' },
      );
      expect(memoriesRepo.list).not.toHaveBeenCalled();
      expect(result[0].content).toBe('FULL');
    });

    it('applies content hydration and graph enrichment together', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        { id: 'mem-1', content: 'BODY' },
        { id: 'peer-1', scope: 'personal' },
      ]);
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        {
          hit_id: 'mem-1',
          relation_id: 'rel-1',
          relation_type: 'extends',
          strength: 1,
          direction: 'outgoing',
          peer_id: 'peer-1',
          peer_title: 'P',
        },
      ]);

      const result = await service.search(baseCtx, {
        query: 'q',
        return_content: true,
        enrich_with_graph: true,
      } as any);

      expect(result[0].content).toBe('BODY');
      expect(result[0].relatedMemories).toHaveLength(1);
    });

    it('attaches relatedMemories only when enrich_with_graph=true, via a single batch call', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        lightHit('mem-1'),
        lightHit('mem-2'),
      ]);
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        {
          hit_id: 'mem-1',
          relation_id: 'rel-1',
          relation_type: 'extends',
          strength: 0.85,
          direction: 'outgoing',
          peer_id: 'peer-1',
          peer_title: 'Peer 1',
        },
      ]);
      // ALY-24 D-16: peers are re-checked against BR-02 before titles surface
      memoriesRepo.findManyByIdsScoped.mockImplementation(
        visibleHitsAnd(['mem-1', 'mem-2'], [{ id: 'peer-1', scope: 'personal' }]),
      );

      const result = await service.search(baseCtx, {
        query: 'q',
        limit: 5,
        enrich_with_graph: true,
      } as any);

      expect(memoryRelationsRepo.findNeighborsForMemories).toHaveBeenCalledTimes(1);
      expect(memoryRelationsRepo.findNeighborsForMemories).toHaveBeenCalledWith(
        ['mem-1', 'mem-2'],
        expect.objectContaining({ userId, tenantId: 'tenant-1' }),
      );
      expect(result[0].relatedMemories).toEqual([
        expect.objectContaining({ id: 'peer-1', relationType: 'extends', direction: 'outgoing' }),
      ]);
      expect(result[1].relatedMemories).toEqual([]);
    });

    it('omits relatedMemories entirely when enrich_with_graph is false', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);

      const result = await service.search(baseCtx, { query: 'q' } as any);

      expect(memoryRelationsRepo.findNeighborsForMemories).not.toHaveBeenCalled();
      expect(result[0].relatedMemories).toBeUndefined();
    });

    it('refuses a context without a tenant instead of searching without the tenant clause (AC-04)', async () => {
      await createService();

      await expect(
        service.search({ ...baseCtx, tenantId: undefined } as any, { query: 'q' } as any),
      ).rejects.toThrow('memories.forbidden');
      expect(embeddingsRepo.searchMemoriesLight).not.toHaveBeenCalled();
      expect(memoriesRepo.list).not.toHaveBeenCalled();
    });

    it('passes the requested tags (and the tenant) to the candidate SQL; the defence-in-depth pass is case-insensitive (AC-25)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        { ...lightHit('a'), tags: ['x'] },
        { ...lightHit('b'), tags: ['KEEP'] },
      ]);

      const result = await service.search(baseCtx, { query: 'q', tags: ['keep'] } as any);

      const args = embeddingsRepo.searchMemoriesLight.mock.calls[0];
      expect(args[7]).toBe('tenant-1');
      expect(args[8]).toEqual(['keep']);
      expect(result.map((r) => r.id)).toEqual(['b']);
    });

    it('filters vector hits by requested tags (in-memory)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        { ...lightHit('a'), tags: ['x'] },
        { ...lightHit('b'), tags: ['keep'] },
      ]);

      const result = await service.search(baseCtx, {
        query: 'q',
        tags: ['keep'],
      } as any);

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('b');
    });

    it('treats null tags on a hit as empty for tag filtering', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        { ...lightHit('a'), tags: null as any },
        { ...lightHit('b'), tags: ['keep'] },
      ]);

      const result = await service.search(baseCtx, {
        query: 'q',
        tags: ['keep'],
      } as any);

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('b');
    });

    it('does not retry light search when first pass returns hits', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('hit-1')]);

      await service.search(baseCtx, { query: 'q', limit: 3 } as any);

      expect(embeddingsRepo.searchMemoriesLight).toHaveBeenCalledTimes(1);
    });

    it('drops a hit the shared visibility predicate does not return (ALY-36 AC-04)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([]);

      const result = await service.search(baseCtx, {
        query: 'q',
        return_content: true,
      } as any);

      expect(result).toEqual([]);
      expect(accessQueue.record).not.toHaveBeenCalled();
    });

    it('uses empty content when the hydrated row carries none', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([{ id: 'mem-1', user_id: userId }]);

      const result = await service.search(baseCtx, {
        query: 'q',
        return_content: true,
      } as any);

      expect(result[0].content).toBe('');
    });

    it('hydrates metadata even without return_content and adds owned per hit (AC-37)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        lightHit('mine'),
        lightHit('theirs'),
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        { id: 'mine', user_id: userId },
        { id: 'theirs', user_id: 'teammate' },
      ]);

      const result = await service.search(baseCtx, { query: 'q' } as any);

      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenCalledWith(
        ['mine', 'theirs'],
        userId,
        [],
        { includeContent: false, tenantId: 'tenant-1' },
      );
      expect(result.map((r) => [r.id, r.owned])).toEqual([
        ['mine', true],
        ['theirs', false],
      ]);
      expect(result[0].content).toBeUndefined();
    });

    it('text fallback items carry owned from the row author, now that the fallback lists the visible union (AC-28)', async () => {
      await createService();
      embeddingsService.generateDocumentEmbedding.mockRejectedValue(new Error('down'));
      memoriesRepo.list.mockResolvedValue([
        { id: 't1', user_id: userId, title: 'T', tags: [], scope: 'personal', sector: 'knowledge' },
        { id: 't2', user_id: 'mate', title: 'T', tags: [], scope: 'team', sector: 'knowledge' },
      ]);

      const result = await service.search(baseCtx, { query: 'q' } as any);

      expect(result.map((r) => [r.id, r.owned])).toEqual([['t1', true], ['t2', false]]);
    });

    it('attaches empty relatedMemories array when graph fetch returns no row for a hit', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('solo')]);
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([]);

      const result = await service.search(baseCtx, {
        query: 'q',
        enrich_with_graph: true,
      } as any);

      expect(result[0].relatedMemories).toEqual([]);
    });

    it('skips tag filter when tags absent or empty', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('a')]);

      await service.search(baseCtx, { query: 'q', tags: [] } as any);
      await service.search(baseCtx, { query: 'q' } as any);

      expect(embeddingsRepo.searchMemoriesLight).toHaveBeenCalled();
    });

    it('passes the active team as the visible team set and sector through to searchMemoriesLight (AC-02)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);

      await service.search(teamCtx, { query: 'q', sector: 'decisions' } as any);

      const call = embeddingsRepo.searchMemoriesLight.mock.calls[0];
      expect(call[0]).toBe(userId);
      expect(call[5]).toEqual(['team-1']);
      expect(call[6]).toBe('decisions');
    });

    it('passes activeTeamId and sector on the fallback-threshold retry too', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([lightHit('mem-f')]);

      await service.search(teamCtx, { query: 'q', sector: 'decisions' } as any);

      expect(embeddingsRepo.searchMemoriesLight).toHaveBeenCalledTimes(2);
      const retry = embeddingsRepo.searchMemoriesLight.mock.calls[1];
      expect(retry[5]).toEqual(['team-1']);
      expect(retry[6]).toBe('decisions');
    });

    it('a caller with no teams searches personal-only (empty team set, null sector) without error (AC-04)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);

      const result = await service.search(baseCtx, { query: 'q' } as any);

      expect(result).toHaveLength(1);
      const call = embeddingsRepo.searchMemoriesLight.mock.calls[0];
      expect(call[5]).toEqual([]);
      expect(call[6]).toBeNull();
    });

    it('multi-team caller without a header searches personal plus all their teams (AC-01)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([lightHit('mem-1')]);

      await service.search(multiTeamCtx, { query: 'q' } as any);

      expect(embeddingsRepo.searchMemoriesLight).toHaveBeenCalledTimes(2);
      expect(embeddingsRepo.searchMemoriesLight.mock.calls[0][5]).toEqual([
        'team-a',
        'team-b',
      ]);
      expect(embeddingsRepo.searchMemoriesLight.mock.calls[1][5]).toEqual([
        'team-a',
        'team-b',
      ]);
    });

    it('an explicit active team narrows a multi-team caller to that team only (AC-02)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);

      await service.search(
        { ...multiTeamCtx, activeTeamId: 'team-a' },
        { query: 'q' } as any,
      );

      expect(embeddingsRepo.searchMemoriesLight.mock.calls[0][5]).toEqual([
        'team-a',
      ]);
    });

    // TEMA-2110 — scope filter (personal | team; absent = union)
    it('scope=personal queries with an empty team set even when a team is active', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);

      await service.search(teamCtx, { query: 'q', scope: 'personal' } as any);

      expect(embeddingsRepo.searchMemoriesLight.mock.calls[0][5]).toEqual([]);
    });

    it('scope=personal queries with an empty team set for a multi-team caller without a header (AC-03)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);

      await service.search(multiTeamCtx, { query: 'q', scope: 'personal' } as any);

      expect(embeddingsRepo.searchMemoriesLight.mock.calls[0][5]).toEqual([]);
    });

    it('scope=team filters personal hits out of the union result', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        { ...lightHit('mine'), sector: 'knowledge', scope: 'personal' },
        { ...lightHit('ours'), sector: 'decisions', scope: 'team' },
      ]);

      const result = await service.search(teamCtx, {
        query: 'q',
        scope: 'team',
      } as any);

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('ours');
    });

    it('scope=team without a header searches all the caller teams and drops personal hits (AC-03)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        { ...lightHit('mine'), scope: 'personal' },
        { ...lightHit('ours-a'), scope: 'team' },
        { ...lightHit('ours-b'), scope: 'team' },
      ]);

      const result = await service.search(multiTeamCtx, {
        query: 'q',
        scope: 'team',
      } as any);

      expect(embeddingsRepo.searchMemoriesLight.mock.calls[0][5]).toEqual([
        'team-a',
        'team-b',
      ]);
      expect(result.map((r) => r.id)).toEqual(['ours-a', 'ours-b']);
    });

    it('scope=team for a caller with no teams returns [] without hitting the vector search', async () => {
      await createService();

      const result = await service.search(baseCtx, {
        query: 'q',
        scope: 'team',
      } as any);

      expect(result).toEqual([]);
      expect(embeddingsRepo.searchMemoriesLight).not.toHaveBeenCalled();
    });

    it('exposes sector and scope on search results', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        { ...lightHit('mem-1'), sector: 'incidents', scope: 'team' },
      ]);

      const result = await service.search(teamCtx, { query: 'q' } as any);

      expect(result[0].sector).toBe('incidents');
      expect(result[0].scope).toBe('team');
    });

    it('text fallback stays user-scoped even with an active team (known F1 limitation)', async () => {
      await createService();
      embeddingsService.generateDocumentEmbedding.mockRejectedValue(new Error('down'));
      memoriesRepo.list.mockResolvedValue([]);

      await service.search(teamCtx, { query: 'q' } as any);

      expect(memoriesRepo.list).toHaveBeenCalledWith(
        userId,
        expect.objectContaining({ query: 'q' }),
      );
    });

    it('[ALY-126 AC-08] the text fallback is pinned to sort "priority" whatever the list default is', async () => {
      await createService();
      embeddingsService.generateDocumentEmbedding.mockRejectedValue(new Error('down'));
      memoriesRepo.list.mockResolvedValue([]);

      await service.search(teamCtx, { query: 'q' } as any);

      expect(memoriesRepo.list).toHaveBeenCalledWith(
        userId,
        expect.objectContaining({ sort: 'priority' }),
      );
    });

    it('falls back to text search when verify throws non-Error', async () => {
      await createService();
      embeddingsService.generateDocumentEmbedding.mockRejectedValue('boom');
      memoriesRepo.list.mockResolvedValue([]);

      await service.search(baseCtx, { query: 'x' } as any);

      expect(memoriesRepo.list).toHaveBeenCalled();
    });

    it('text fallback passes return_content and tag filters to list', async () => {
      await createService();
      embeddingsService.generateDocumentEmbedding.mockRejectedValue(new Error('embed fail'));
      memoriesRepo.list.mockResolvedValue([
        {
          id: 'mem-t',
          title: 'T',
          content: 'full',
          tags: ['keep'],
          created_at: new Date(),
          updated_at: new Date(),
          priority_score: 0.4,
        },
      ]);

      const result = await service.search(baseCtx, {
        query: 'needle',
        return_content: true,
        tags: ['keep'],
      } as any);

      expect(memoriesRepo.list).toHaveBeenCalledWith(
        userId,
        expect.objectContaining({
          query: 'needle',
          includeContent: true,
          tags: ['keep'],
        }),
      );
      expect(result[0].content).toBe('full');
    });

    it('text fallback maps null title to empty string', async () => {
      await createService();
      embeddingsService.generateDocumentEmbedding.mockRejectedValue(new Error('down'));
      memoriesRepo.list.mockResolvedValue([
        {
          id: 'mem-null-title',
          title: null as any,
          content: 'c',
          tags: [],
          created_at: new Date(),
          updated_at: new Date(),
        },
      ]);

      const result = await service.search(baseCtx, { query: 'x' } as any);

      expect(result[0].title).toBe('');
    });

    // AC-27 (was TEMA-2103): every hit actually returned to the client is
    // recorded in the access queue (fire-and-forget), with the reader snapshot.
    it('records access for exactly the final returned hit ids with the reader snapshot', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        lightHit('mem-1'),
        lightHit('mem-2'),
      ]);

      const result = await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      expect(result.map((r) => r.id)).toEqual(['mem-1', 'mem-2']);
      expect(accessQueue.record).toHaveBeenCalledTimes(1);
      expect(accessQueue.record).toHaveBeenCalledWith(
        { userId, tenantId: 'tenant-1', teamIds: [] },
        ['mem-1', 'mem-2'],
      );
    });

    it('does not record when search returns zero hits', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([]);

      await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      expect(accessQueue.record).not.toHaveBeenCalled();
    });

    it('does not fail or alter results when the queue throws', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);
      accessQueue.record.mockImplementation(() => {
        throw new Error('queue broke');
      });

      const result = await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('mem-1');
    });

    it('does not fail the text fallback when the queue throws', async () => {
      await createService();
      embeddingsService.generateDocumentEmbedding.mockRejectedValue(new Error('down'));
      memoriesRepo.list.mockResolvedValue([
        { id: 'mem-t', title: 'T', tags: [], created_at: new Date(), updated_at: new Date(), priority_score: 0.4 },
      ]);
      accessQueue.record.mockImplementation(() => {
        throw new Error('queue broke');
      });

      const result = await service.search(baseCtx, { query: 'x' } as any);

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('mem-t');
    });

    it('records access for the text-fallback results too', async () => {
      await createService();
      embeddingsService.generateDocumentEmbedding.mockRejectedValue(new Error('down'));
      memoriesRepo.list.mockResolvedValue([
        {
          id: 'mem-t',
          title: 'T',
          tags: [],
          created_at: new Date(),
          updated_at: new Date(),
          priority_score: 0.4,
        },
      ]);

      const result = await service.search(baseCtx, { query: 'x' } as any);

      expect(result).toHaveLength(1);
      expect(accessQueue.record).toHaveBeenCalledWith(
        { userId, tenantId: 'tenant-1', teamIds: [] },
        ['mem-t'],
      );
    });
  });

  // ALY-24.2 — hydration and related-neighbour titles follow BR-02
  // (personal of the caller OR team memory whose team is in the visible
  // set), with the same effective team set as the candidate query.
  describe('search() BR-02 hydration and related neighbours (ALY-24.2)', () => {
    const lightHit = (id: string, scope = 'team', similarity = 0.8) => ({
      id,
      title: `T-${id}`,
      tags: ['t'],
      priority_score: 0.5,
      similarity,
      sector: 'knowledge',
      scope,
      created_at: new Date(),
      updated_at: new Date(),
    });
    const neighbour = (hitId: string, peerId: string) => ({
      hit_id: hitId,
      relation_id: `rel-${peerId}`,
      relation_type: 'extends',
      strength: 0.9,
      direction: 'outgoing',
      peer_id: peerId,
      peer_title: `P-${peerId}`,
    });
    // Stands in for the DB evaluating findManyByIdsScoped's BR-02 where.
    const scopedTable = (
      rows: Array<{ id: string; scope: string; user_id: string; team_id: string | null; content?: string }>,
    ) =>
      memoriesRepo.findManyByIdsScoped.mockImplementation(
        async (ids: string[], uid: string, teams: readonly string[], opts?: { includeContent?: boolean }) =>
          rows
            .filter(
              (r) =>
                ids.includes(r.id) &&
                ((r.scope === 'personal' && r.user_id === uid) ||
                  (r.scope === 'team' && r.team_id !== null && teams.includes(r.team_id))),
            )
            .map(({ content, ...rest }) => (opts?.includeContent ? { ...rest, content } : rest)),
      );
    const table = [
      { id: 'own', scope: 'personal', user_id: userId, team_id: null, content: 'OWN' },
      { id: 'mate-a', scope: 'team', user_id: 'user-2', team_id: 'team-a', content: 'MATE-A' },
      { id: 'other-personal', scope: 'personal', user_id: 'user-2', team_id: null, content: 'X' },
      { id: 'other-team', scope: 'team', user_id: userId, team_id: 'team-z', content: 'X' },
      { id: 'orphan', scope: 'team', user_id: userId, team_id: null, content: 'X' },
    ];

    it('return_content hydrates a teammate team memory through the scoped query with the visible set (AC-05, D-02)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        lightHit('mate-a'),
        lightHit('own', 'personal'),
      ]);
      scopedTable(table);

      const result = await service.search(multiTeamCtx, {
        query: 'q',
        return_content: true,
      } as any);

      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenCalledTimes(1);
      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenCalledWith(
        ['mate-a', 'own'],
        userId,
        ['team-a', 'team-b'],
        { includeContent: true, tenantId: 'tenant-1' },
      );
      expect(memoriesRepo.findManyByIds).not.toHaveBeenCalled();
      expect(result.map((r) => [r.id, r.content, r.owned])).toEqual([
        ['mate-a', 'MATE-A', false],
        ['own', 'OWN', true],
      ]);
    });

    it('never returns ids outside BR-02, nor their content (other user personal, team outside the set, orphan team)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        lightHit('other-personal', 'personal'),
        lightHit('other-team'),
        lightHit('orphan'),
      ]);
      scopedTable(table);

      const result = await service.search(multiTeamCtx, {
        query: 'q',
        return_content: true,
      } as any);

      expect(result).toEqual([]);
    });

    it('scope=personal hydrates with an empty team set', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('own', 'personal')]);
      scopedTable(table);

      await service.search(multiTeamCtx, {
        query: 'q',
        scope: 'personal',
        return_content: true,
      } as any);

      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenCalledWith(
        ['own'],
        userId,
        [],
        { includeContent: true, tenantId: 'tenant-1' },
      );
    });

    it('rerank hydration uses the scoped query with the visible set, once (NFR-01)', async () => {
      configService.get.mockImplementation((key: string) =>
        key === 'RERANK_ENABLED' ? 'true' : undefined,
      );
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mate-a')]);
      scopedTable(table);
      rerankerService.rerank.mockResolvedValue({
        items: [{ id: 'mate-a', score: 0.9 }],
        source: 'cohere',
      });

      const result = await service.search(multiTeamCtx, {
        query: 'q',
        return_content: true,
      } as any);

      expect(rerankerService.rerank).toHaveBeenCalledWith(
        'q',
        [{ id: 'mate-a', text: 'T-mate-a\n\nMATE-A' }],
        5,
      );
      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenCalledTimes(1);
      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenCalledWith(
        ['mate-a'],
        userId,
        ['team-a', 'team-b'],
        { includeContent: true, tenantId: 'tenant-1' },
      );
      expect(memoriesRepo.findManyByIds).not.toHaveBeenCalled();
      expect(result[0].content).toBe('MATE-A');
    });

    it('enrich_with_graph keeps only related neighbours allowed by BR-02, with one scoped peer query (D-16)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mate-a')]);
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        neighbour('mate-a', 'own'),
        neighbour('mate-a', 'other-team'),
        neighbour('mate-a', 'orphan'),
        neighbour('mate-a', 'other-personal'),
      ]);
      scopedTable(table);

      const result = await service.search(multiTeamCtx, {
        query: 'q',
        enrich_with_graph: true,
      } as any);

      // one query for the hit (shared predicate), one for the peers (D-16)
      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenCalledTimes(2);
      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenLastCalledWith(
        ['own', 'other-team', 'orphan', 'other-personal'],
        userId,
        ['team-a', 'team-b'],
        { tenantId: 'tenant-1' },
      );
      expect(result[0].relatedMemories).toEqual([
        expect.objectContaining({ id: 'own', title: 'P-own' }),
      ]);
    });

    it('enrich_with_graph under scope=team drops personal neighbours (team part of BR-02 only)', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mate-a')]);
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        neighbour('mate-a', 'own'),
        neighbour('mate-a', 'mate-a'),
      ]);
      scopedTable(table);

      const result = await service.search(multiTeamCtx, {
        query: 'q',
        scope: 'team',
        enrich_with_graph: true,
      } as any);

      expect(result[0].relatedMemories).toEqual([
        expect.objectContaining({ id: 'mate-a' }),
      ]);
    });

    it('enrich_with_graph under scope=personal checks peers with an empty team set', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('own', 'personal')]);
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        neighbour('own', 'mate-a'),
        neighbour('own', 'own'),
      ]);
      scopedTable(table);

      const result = await service.search(multiTeamCtx, {
        query: 'q',
        scope: 'personal',
        enrich_with_graph: true,
      } as any);

      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenLastCalledWith(
        ['mate-a', 'own'],
        userId,
        [],
        { tenantId: 'tenant-1' },
      );
      expect(result[0].relatedMemories).toEqual([
        expect.objectContaining({ id: 'own' }),
      ]);
    });

    it('enrich_with_graph skips the peer query when there are no neighbours', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mate-a')]);
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([]);

      const result = await service.search(multiTeamCtx, {
        query: 'q',
        enrich_with_graph: true,
      } as any);

      // only the hit hydration ran; no peer query without neighbours
      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenCalledTimes(1);
      expect(result[0].relatedMemories).toEqual([]);
    });
  });

  // TEMA-2098: 3-stream RRF integration behind HYBRID_SEARCH_ENABLED
  describe('search() hybrid RRF (TEMA-2098)', () => {
    const lightHit = (id: string, priority = 0.5, similarity = 0.8) => ({
      id,
      title: `T-${id}`,
      tags: ['t'],
      priority_score: priority,
      similarity,
      sector: 'knowledge',
      scope: 'personal',
      created_at: new Date(),
      updated_at: new Date(),
    });

    const ftsHit = (id: string, similarity = 0.5) => ({
      id,
      title: `FTS-${id}`,
      tags: ['t'],
      priority_score: 0.5,
      similarity,
      sector: 'knowledge',
      scope: 'personal',
      created_at: new Date(),
      updated_at: new Date(),
    });

    const enableHybridSearch = () => {
      configService.get.mockImplementation((key: string) => {
        if (key === 'HYBRID_SEARCH_ENABLED') return 'true';
        return undefined;
      });
    };

    it('flag off (default): behaves exactly like the pre-RRF vector-only search', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);

      const result = await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      expect(embeddingsRepo.searchMemoriesFts).not.toHaveBeenCalled();
      expect(memoryRelationsRepo.findNeighborsForMemories).not.toHaveBeenCalled();
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual(expect.objectContaining({ id: 'mem-1', similarity: 0.8 }));
    });

    it('hybrid: the FTS stream gets the same tenant and tags as the vector stream (AC-25)', async () => {
      enableHybridSearch();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([]);
      embeddingsRepo.searchMemoriesFts.mockResolvedValue([]);

      await service.search(baseCtx, { query: 'q', limit: 5, tags: ['t1', 't2'] } as any);

      expect(embeddingsRepo.searchMemoriesFts.mock.calls[0].slice(6)).toEqual(['tenant-1', ['t1', 't2']]);
      // ALY-38.5: the version used for the query vector is passed explicitly (last arg).
      expect(embeddingsRepo.searchMemoriesLight.mock.calls[0].slice(7)).toEqual(['tenant-1', ['t1', 't2'], 'v1']);
    });

    it('flag on, happy path: fuses vector+FTS+graph and calls the graph stream with seed ids from both', async () => {
      enableHybridSearch();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        lightHit('vec-1', 0.5, 0.9),
      ]);
      embeddingsRepo.searchMemoriesFts.mockResolvedValue([
        ftsHit('fts-1', 0.7),
      ]);
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([]);

      const result = await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      expect(embeddingsRepo.searchMemoriesFts).toHaveBeenCalledWith(
        userId,
        'q',
        5,
        false,
        [],
        null,
        'tenant-1',
        [],
      );
      expect(memoryRelationsRepo.findNeighborsForMemories).toHaveBeenCalledWith(
        expect.arrayContaining(['vec-1', 'fts-1']),
        expect.objectContaining({ userId, tenantId: 'tenant-1' }),
      );
      const ids = result.map((r) => r.id);
      expect(ids).toEqual(expect.arrayContaining(['vec-1', 'fts-1']));
      // RRF-fused similarity replaces the raw cosine/ts_rank_cd value.
      for (const r of result) {
        expect(typeof r.similarity).toBe('number');
      }
    });

    it('flag on, graph-only hit: hydrates its metadata via the scope-union query (findManyByIdsScoped), not a bare user_id filter', async () => {
      enableHybridSearch();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('vec-1')]);
      embeddingsRepo.searchMemoriesFts.mockResolvedValue([]);
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        {
          hit_id: 'vec-1',
          relation_id: 'rel-1',
          relation_type: 'extends',
          strength: 0.95,
          direction: 'outgoing',
          peer_id: 'graph-only-peer',
          peer_title: 'Graph-only peer',
        },
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        {
          id: 'graph-only-peer',
          title: 'Graph-only peer',
          tags: [],
          priority_score: 0.5,
          sector: 'knowledge',
          scope: 'team',
          pinned: false,
          team_id: 'team-1',
          created_at: new Date(),
          updated_at: new Date(),
        },
      ]);

      const result = await service.search(teamCtx, { query: 'q', limit: 5 } as any);

      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenCalledWith(
        expect.arrayContaining(['graph-only-peer']),
        userId,
        ['team-1'],
        { tenantId: 'tenant-1' },
      );
      expect(memoriesRepo.findManyByIds).not.toHaveBeenCalled();
      expect(result.map((r) => r.id)).toEqual(
        expect.arrayContaining(['graph-only-peer']),
      );
    });

    it('flag on, FTS stream rejects: degrades to vector+graph, no throw, no textual fallback', async () => {
      enableHybridSearch();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('vec-1')]);
      embeddingsRepo.searchMemoriesFts.mockRejectedValue(new Error('fts down'));
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([]);

      const result = await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      expect(memoriesRepo.list).not.toHaveBeenCalled();
      expect(result.map((r) => r.id)).toEqual(['vec-1']);
    });

    it('flag on, graph stream rejects: degrades to vector+FTS', async () => {
      enableHybridSearch();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('vec-1')]);
      embeddingsRepo.searchMemoriesFts.mockResolvedValue([ftsHit('fts-1')]);
      memoryRelationsRepo.findNeighborsForMemories.mockRejectedValue(
        new Error('graph down'),
      );

      const result = await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      expect(memoriesRepo.list).not.toHaveBeenCalled();
      expect(result.map((r) => r.id).sort()).toEqual(['fts-1', 'vec-1']);
    });

    it('flag on, vector stream rejects entirely: falls back to the existing textual search', async () => {
      enableHybridSearch();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockRejectedValue(new Error('vector down'));
      embeddingsRepo.searchMemoriesFts.mockResolvedValue([ftsHit('fts-1')]);
      memoriesRepo.list.mockResolvedValue([]);

      await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      expect(memoriesRepo.list).toHaveBeenCalledWith(
        userId,
        expect.objectContaining({ query: 'q' }),
      );
    });

    it('flag on, all three streams empty: returns [] without error', async () => {
      enableHybridSearch();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([]);
      embeddingsRepo.searchMemoriesFts.mockResolvedValue([]);
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([]);

      const result = await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      expect(result).toEqual([]);
    });

    it('flag on: post-fusion hydration and graph enrichment still apply', async () => {
      enableHybridSearch();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('vec-1')]);
      embeddingsRepo.searchMemoriesFts.mockResolvedValue([]);
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([{ id: 'vec-1', content: 'FULL' }]);

      const result = await service.search(baseCtx, {
        query: 'q',
        limit: 5,
        return_content: true,
      } as any);

      expect(result[0].content).toBe('FULL');
    });

    it('reads HYBRID_SEARCH_ENABLED via ConfigService.get', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([]);

      await service.search(baseCtx, { query: 'q' } as any);

      expect(configService.get).toHaveBeenCalledWith('HYBRID_SEARCH_ENABLED');
    });
  });

  // TEMA-2101: phase-2 cross-encoder reranking behind RERANK_ENABLED
  describe('search() reranking (TEMA-2101)', () => {
    const lightHit = (id: string, similarity = 0.8) => ({
      id,
      title: `T-${id}`,
      tags: ['t'],
      priority_score: 0.5,
      similarity,
      sector: 'knowledge',
      scope: 'personal',
      created_at: new Date(),
      updated_at: new Date(),
    });

    const enableReranking = () => {
      configService.get.mockImplementation((key: string) => {
        if (key === 'RERANK_ENABLED') return 'true';
        return undefined;
      });
    };

    it('flag off (default): never calls the reranker or expands the retrieval pool', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);

      const result = await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      expect(rerankerService.rerank).not.toHaveBeenCalled();
      expect(embeddingsRepo.searchMemoriesLight.mock.calls[0][2]).toBe(5);
      expect(result[0]).toEqual(expect.objectContaining({ id: 'mem-1', similarity: 0.8 }));
    });

    it('flag on: expands the retrieval pool beyond the client limit', async () => {
      enableReranking();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([{ id: 'mem-1', content: 'BODY' }]);

      await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      // pool size defaults to 50, well beyond the client's limit=5
      expect(embeddingsRepo.searchMemoriesLight.mock.calls[0][2]).toBe(50);
    });

    it('flag on: hydrates content for the pool and calls the reranker with topN=limit', async () => {
      enableReranking();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        lightHit('mem-1'),
        lightHit('mem-2'),
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        { id: 'mem-1', content: 'BODY-1' },
        { id: 'mem-2', content: 'BODY-2' },
      ]);
      rerankerService.rerank.mockResolvedValue({
        items: [
          { id: 'mem-2', score: 0.9 },
          { id: 'mem-1', score: 0.3 },
        ],
        source: 'cohere',
      });

      const result = await service.search(baseCtx, { query: 'q', limit: 2 } as any);

      expect(rerankerService.rerank).toHaveBeenCalledWith(
        'q',
        [
          { id: 'mem-1', text: expect.stringContaining('BODY-1') },
          { id: 'mem-2', text: expect.stringContaining('BODY-2') },
        ],
        2,
      );
      // reordered by the reranker, similarity replaced with the relevance score
      expect(result.map((r) => r.id)).toEqual(['mem-2', 'mem-1']);
      expect(result[0].similarity).toBe(0.9);
      expect(result[1].similarity).toBe(0.3);
    });

    it('flag on, reranker degrades (fallback/skipped): keeps the original RRF/vector order and similarity', async () => {
      enableReranking();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        lightHit('mem-1', 0.7),
        lightHit('mem-2', 0.6),
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        { id: 'mem-1', content: 'BODY-1' },
        { id: 'mem-2', content: 'BODY-2' },
      ]);
      rerankerService.rerank.mockResolvedValue({
        items: [
          { id: 'mem-1', score: 0 },
          { id: 'mem-2', score: 0 },
        ],
        source: 'fallback',
      });

      const result = await service.search(baseCtx, { query: 'q', limit: 2 } as any);

      expect(result.map((r) => r.id)).toEqual(['mem-1', 'mem-2']);
      expect(result[0].similarity).toBe(0.7);
      expect(result[1].similarity).toBe(0.6);
    });

    it('flag on: enriches only the reranked top set with graph neighbors, not the full pool', async () => {
      enableReranking();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        lightHit('mem-1'),
        lightHit('mem-2'),
        lightHit('mem-3'),
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        { id: 'mem-1', content: 'BODY-1' },
        { id: 'mem-2', content: 'BODY-2' },
        { id: 'mem-3', content: 'BODY-3' },
      ]);
      rerankerService.rerank.mockResolvedValue({
        items: [{ id: 'mem-3', score: 0.9 }],
        source: 'cohere',
      });
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([]);

      await service.search(baseCtx, {
        query: 'q',
        limit: 1,
        enrich_with_graph: true,
      } as any);

      expect(memoryRelationsRepo.findNeighborsForMemories).toHaveBeenCalledWith(
        ['mem-3'],
        expect.objectContaining({ userId, tenantId: 'tenant-1' }),
      );
    });

    it('flag on: reuses the hydrated content for return_content instead of a second hydrate call', async () => {
      enableReranking();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        { id: 'mem-1', content: 'BODY-1' },
      ]);
      rerankerService.rerank.mockResolvedValue({
        items: [{ id: 'mem-1', score: 0.5 }],
        source: 'cohere',
      });

      const result = await service.search(baseCtx, {
        query: 'q',
        limit: 1,
        return_content: true,
      } as any);

      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenCalledTimes(1);
      expect(result[0].content).toBe('BODY-1');
    });

    it('flag on, empty pool: does not call the reranker', async () => {
      enableReranking();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([]);

      const result = await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      expect(rerankerService.rerank).not.toHaveBeenCalled();
      expect(result).toEqual([]);
    });

    it('reads RERANK_ENABLED via ConfigService.get', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([]);

      await service.search(baseCtx, { query: 'q' } as any);

      expect(configService.get).toHaveBeenCalledWith('RERANK_ENABLED');
    });
  });

  // TEMA-2102: phase-2 latency + fallback telemetry
  describe('search() rerank telemetry (TEMA-2102)', () => {
    const lightHit = (id: string, similarity = 0.8) => ({
      id,
      title: `T-${id}`,
      tags: ['t'],
      priority_score: 0.5,
      similarity,
      sector: 'knowledge',
      scope: 'personal',
      created_at: new Date(),
      updated_at: new Date(),
    });

    const enableReranking = () => {
      configService.get.mockImplementation((key: string) => {
        if (key === 'RERANK_ENABLED') return 'true';
        return undefined;
      });
    };

    let logSpy: jest.SpyInstance;

    beforeEach(() => {
      logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    });

    afterEach(() => {
      logSpy.mockRestore();
    });

    function telemetryEvents(): any[] {
      return logSpy.mock.calls
        .map((c) => c[0])
        .filter(
          (m): m is string =>
            typeof m === 'string' && m.includes('memory_search_rerank_resolution'),
        )
        .map((m) => JSON.parse(m));
    }

    it('emits a structured event with latency and source when the reranker succeeds', async () => {
      enableReranking();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        lightHit('mem-1'),
        lightHit('mem-2'),
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        { id: 'mem-1', content: 'BODY-1' },
        { id: 'mem-2', content: 'BODY-2' },
      ]);
      rerankerService.rerank.mockResolvedValue({
        items: [{ id: 'mem-2', score: 0.9 }],
        source: 'cohere',
      });

      await service.search(baseCtx, { query: 'secret query text', limit: 1 } as any);

      const events = telemetryEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual(
        expect.objectContaining({
          event: 'memory_search_rerank_resolution',
          source: 'cohere',
          poolSize: 2,
          topN: 1,
          latencyMs: expect.any(Number),
        }),
      );
      expect(events[0].latencyMs).toBeGreaterThanOrEqual(0);
    });

    it('emits source=fallback when the reranker degrades', async () => {
      enableReranking();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([
        lightHit('mem-1'),
        lightHit('mem-2'),
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        { id: 'mem-1', content: 'BODY-1' },
        { id: 'mem-2', content: 'BODY-2' },
      ]);
      rerankerService.rerank.mockResolvedValue({
        items: [
          { id: 'mem-1', score: 0 },
          { id: 'mem-2', score: 0 },
        ],
        source: 'fallback',
      });

      await service.search(baseCtx, { query: 'q', limit: 2 } as any);

      const events = telemetryEvents();
      expect(events[0].source).toBe('fallback');
    });

    it('does not emit the event when RERANK_ENABLED is off', async () => {
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);

      await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      expect(telemetryEvents()).toHaveLength(0);
    });

    it('does not emit the event when the pool is empty (reranker never called)', async () => {
      enableReranking();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([]);

      await service.search(baseCtx, { query: 'q', limit: 5 } as any);

      expect(telemetryEvents()).toHaveLength(0);
    });

    it('never breaks the search when the telemetry sink throws', async () => {
      enableReranking();
      await createService();
      logSpy.mockImplementation((message: unknown) => {
        if (typeof message === 'string' && message.includes('memory_search_rerank_resolution')) {
          throw new Error('sink down');
        }
      });
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([{ id: 'mem-1', content: 'B' }]);
      rerankerService.rerank.mockResolvedValue({
        items: [{ id: 'mem-1', score: 0.5 }],
        source: 'cohere',
      });

      const result = await service.search(baseCtx, { query: 'q', limit: 1 } as any);

      expect(result).toHaveLength(1);
    });

    it('never logs the query text or memory titles/content (no PII)', async () => {
      enableReranking();
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('mem-1')]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        { id: 'mem-1', content: 'super secret content' },
      ]);
      rerankerService.rerank.mockResolvedValue({
        items: [{ id: 'mem-1', score: 0.5 }],
        source: 'cohere',
      });

      await service.search(baseCtx, { query: 'secret query text', limit: 1 } as any);

      const raw = logSpy.mock.calls
        .map((c) => c[0])
        .filter((m) => typeof m === 'string' && m.includes('memory_search_rerank_resolution'))[0];
      expect(raw).not.toContain('secret query text');
      expect(raw).not.toContain('super secret content');
      expect(raw).not.toContain('T-mem-1');
    });
  });

  // TEMA-2097: graph-expansion RRF stream
  describe('buildGraphExpansionStream()', () => {
    const peerRow = (
      peerId: string,
      strength: number,
      hitId = 'seed-1',
    ) => ({
      hit_id: hitId,
      relation_id: `rel-${peerId}`,
      relation_type: 'extends',
      strength,
      direction: 'outgoing' as const,
      peer_id: peerId,
      peer_title: `Title ${peerId}`,
    });

    const peerMeta = (id: string, scope = 'personal', sector = 'knowledge', teamId: string | null = null) => ({
      id,
      title: `Title ${id}`,
      tags: [],
      priority_score: 0.5,
      sector,
      scope,
      pinned: false,
      team_id: teamId,
      created_at: new Date(),
      updated_at: new Date(),
    });

    it('returns [] without calling findNeighborsForMemories when seedIds is empty', async () => {
      await createService();

      const result = await (service as any).buildGraphExpansionStream(
        userId,
        [],
        null,
        [],
        null,
      );

      expect(result).toEqual([]);
      expect(memoryRelationsRepo.findNeighborsForMemories).not.toHaveBeenCalled();
    });

    it('calls findNeighborsForMemories with the seed ids and userId', async () => {
      await createService();
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([]);

      await (service as any).buildGraphExpansionStream(
        userId,
        ['seed-1', 'seed-2'],
        null,
        [],
        null,
        'tenant-1',
      );

      expect(memoryRelationsRepo.findNeighborsForMemories).toHaveBeenCalledWith(
        ['seed-1', 'seed-2'],
        { userId, tenantId: 'tenant-1', teamIds: [] },
      );
    });

    it('maps neighbor rows to RankedStreamItem sorted by strength descending', async () => {
      await createService();
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        peerRow('low', 0.2),
        peerRow('high', 0.9),
        peerRow('mid', 0.5),
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        peerMeta('low'),
        peerMeta('high'),
        peerMeta('mid'),
      ]);

      const result = await (service as any).buildGraphExpansionStream(
        userId,
        ['seed-1'],
        null,
        [],
        null,
      );

      expect(result.map((r: any) => r.id)).toEqual(['high', 'mid', 'low']);
      expect(result[0].score).toBe(0.9);
    });

    it('dedupes a peer reached via multiple seeds/edges, keeping max strength', async () => {
      await createService();
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        peerRow('dup', 0.3, 'seed-1'),
        peerRow('dup', 0.7, 'seed-2'),
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([peerMeta('dup')]);

      const result = await (service as any).buildGraphExpansionStream(
        userId,
        ['seed-1', 'seed-2'],
        null,
        [],
        null,
      );

      expect(result).toHaveLength(1);
      expect(result[0]).toEqual(expect.objectContaining({ id: 'dup', score: 0.7 }));
    });

    it('filters out a peer outside the requested team scope (scope leak guard)', async () => {
      await createService();
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        peerRow('personal-peer', 0.9),
        peerRow('team-peer', 0.8),
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        peerMeta('personal-peer', 'personal'),
        peerMeta('team-peer', 'team', 'knowledge', 'team-1'),
      ]);

      const result = await (service as any).buildGraphExpansionStream(
        userId,
        ['seed-1'],
        'team',
        ['team-1'],
        null,
      );

      expect(result.map((r: any) => r.id)).toEqual(['team-peer']);
    });

    it('filters out a peer outside the requested sector', async () => {
      await createService();
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        peerRow('match', 0.9),
        peerRow('other-sector', 0.8),
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        peerMeta('match', 'personal', 'decisions'),
        peerMeta('other-sector', 'personal', 'knowledge'),
      ]);

      const result = await (service as any).buildGraphExpansionStream(
        userId,
        ['seed-1'],
        null,
        [],
        'decisions',
      );

      expect(result.map((r: any) => r.id)).toEqual(['match']);
    });

    it('looks up peer metadata via the scope-union query (findManyByIdsScoped), not a bare user_id filter', async () => {
      await createService();
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        peerRow('teammate-peer', 0.9),
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        peerMeta('teammate-peer', 'team', 'knowledge', 'team-1'),
      ]);

      const result = await (service as any).buildGraphExpansionStream(
        userId,
        ['seed-1'],
        null,
        ['team-1'],
        null,
        'tenant-1',
      );

      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenCalledWith(
        ['teammate-peer'],
        userId,
        ['team-1'],
        { tenantId: 'tenant-1' },
      );
      expect(memoriesRepo.findManyByIds).not.toHaveBeenCalled();
      expect(result.map((r: any) => r.id)).toEqual(['teammate-peer']);
    });
  });

  describe('buildGraphExpansionStream() — visible team set (ALY-24)', () => {
    const lightHit = (id: string) => ({
      id,
      title: id,
      tags: [],
      priority_score: 0.5,
      similarity: 0.8,
      sector: 'knowledge',
      scope: 'personal',
      created_at: new Date(),
      updated_at: new Date(),
    });
    const peerRow = (peerId: string, strength: number) => ({
      hit_id: 'seed-1',
      relation_id: `rel-${peerId}`,
      relation_type: 'extends',
      strength,
      direction: 'outgoing',
      peer_id: peerId,
      peer_title: peerId,
    });
    const peerMeta = (id: string, scope: string, teamId: string | null) => ({
      id,
      title: id,
      tags: [],
      priority_score: 0.5,
      sector: 'knowledge',
      scope,
      pinned: false,
      team_id: teamId,
      created_at: new Date(),
      updated_at: new Date(),
    });

    it('keeps peers of every visible team and drops peers of other teams (AC-05)', async () => {
      await createService();
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        peerRow('peer-a', 0.9),
        peerRow('peer-b', 0.8),
        peerRow('peer-c', 0.7),
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        peerMeta('peer-a', 'team', 'team-a'),
        peerMeta('peer-b', 'team', 'team-b'),
        peerMeta('peer-c', 'team', 'team-c'),
      ]);

      const result = await (service as any).buildGraphExpansionStream(
        userId,
        ['seed-1'],
        null,
        ['team-a', 'team-b'],
        null,
        'tenant-1',
      );

      expect(memoriesRepo.findManyByIdsScoped).toHaveBeenCalledWith(
        ['peer-a', 'peer-b', 'peer-c'],
        userId,
        ['team-a', 'team-b'],
        { tenantId: 'tenant-1' },
      );
      expect(result.map((r: any) => r.id)).toEqual(['peer-a', 'peer-b']);
    });

    it('drops an orphaned team peer (team_id null) when the visible set is empty', async () => {
      await createService();
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        peerRow('orphan', 0.9),
        peerRow('mine', 0.8),
      ]);
      memoriesRepo.findManyByIdsScoped.mockResolvedValue([
        peerMeta('orphan', 'team', null),
        peerMeta('mine', 'personal', null),
      ]);

      const result = await (service as any).buildGraphExpansionStream(
        userId,
        ['seed-1'],
        null,
        [],
        null,
      );

      expect(result.map((r: any) => r.id)).toEqual(['mine']);
    });

    it('search() without a header threads all the caller teams into graph-only hydration and FTS (AC-01, AC-05)', async () => {
      configService.get.mockImplementation((key: string) =>
        key === 'HYBRID_SEARCH_ENABLED' ? 'true' : undefined,
      );
      await createService();
      embeddingsRepo.searchMemoriesLight.mockResolvedValue([lightHit('vec-1')]);
      embeddingsRepo.searchMemoriesFts.mockResolvedValue([]);
      memoryRelationsRepo.findNeighborsForMemories.mockResolvedValue([
        { ...peerRow('peer-b', 0.95), hit_id: 'vec-1' },
      ]);
      memoriesRepo.findManyByIdsScoped.mockImplementation(
        visibleHitsAnd(['vec-1'], [peerMeta('peer-b', 'team', 'team-b')]),
      );

      const result = await service.search(multiTeamCtx, {
        query: 'q',
        limit: 5,
      } as any);

      expect(embeddingsRepo.searchMemoriesFts.mock.calls[0][4]).toEqual([
        'team-a',
        'team-b',
      ]);
      for (const call of memoriesRepo.findManyByIdsScoped.mock.calls) {
        expect(call[2]).toEqual(['team-a', 'team-b']);
      }
      expect(result.map((r) => r.id)).toEqual(
        expect.arrayContaining(['vec-1', 'peer-b']),
      );
    });
  });

  describe('calculatePriorityScore()', () => {
    it('returns the baseline 0.5 for short, sparsely tagged memories', async () => {
      await createService();

      const score = (service as any).calculatePriorityScore({
        title: 'Short',
        content: 'short',
        tags: ['one'],
      });

      expect(score).toBe(0.5);
    });

    it('returns mid-tier priority score for longish content (500–1000 chars)', async () => {
      await createService();

      const score = (service as any).calculatePriorityScore({
        title: 'T',
        content: 'x'.repeat(750),
        tags: ['a'],
      });

      expect(score).toBeCloseTo(0.6, 5);
    });

    it('caps at 0.8 for long content with >=3 tags', async () => {
      await createService();

      const score = (service as any).calculatePriorityScore({
        title: 'Priority title',
        content: 'x'.repeat(1200),
        tags: ['a', 'b', 'c'],
      });

      expect(score).toBeCloseTo(0.8, 10);
    });

    it('adds content boosts without tag bonus when fewer than 3 tags', async () => {
      await createService();

      const score = (service as any).calculatePriorityScore({
        title: 'T',
        content: 'y'.repeat(1001),
        tags: ['a', 'b'],
      });

      expect(score).toBeCloseTo(0.7, 10);
    });
  });

  // ============ conflict resolution switch (TEMA-2059) ============
  describe('save() conflict resolution switch', () => {
    const similar = [
      { id: 'mem-a', title: 'A', content: 'Alpha content', similarity: 0.85 },
      { id: 'mem-b', title: 'B', content: 'Beta content', similarity: 0.7 },
    ];

    beforeEach(() => {
      embeddingsRepo.searchSimilarMemories.mockResolvedValue(similar);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: baseDto.title,
        tags: baseDto.tags,
      });
    });

    it('does not consult the resolver when there are no similar memories', async () => {
      await createService();
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([]);

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.action).toBe('created');
      expect(conflictResolver.resolve).not.toHaveBeenCalled();
    });

    it('consults the resolver on the >=0.95 band too (TEMA-2062: no more blind reject)', async () => {
      await createService();
      // ALY-36.9 (AC-07): a NOOP is only valid toward a memory the saver authored.
      memoriesRepo.getOwned.mockResolvedValue({ id: 'owned-target' });
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { id: 'mem-dup', title: 'Existing', content: 'Existing', similarity: 0.97 },
      ]);
      conflictResolver.resolve.mockResolvedValue({
        action: 'NOOP',
        targetMemoryId: 'mem-dup',
        confidence: 0.97,
        source: 'llm',
      });

      const result = await service.save(baseCtx, baseDto as any);

      expect(conflictResolver.resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          similar: [{ id: 'mem-dup', title: 'Existing', content: 'Existing', similarity: 0.97, owned: true }],
        }),
      expect.objectContaining({ signal: expect.any(AbortSignal), timeoutMs: 20000 }));
      expect(result.action).toBe('noop');
      expect(result.memoryId).toBe('mem-dup');
    });

    it('a >=0.95 candidate that the resolver judges ADD still creates normally (TEMA-2065)', async () => {
      await createService();
      embeddingsRepo.searchSimilarMemories.mockResolvedValue([
        { id: 'mem-dup', title: 'Existing', content: 'Existing', similarity: 0.99 },
      ]);
      conflictResolver.resolve.mockResolvedValue({
        action: 'ADD',
        confidence: 0.9,
        source: 'llm',
      });
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: baseDto.title,
        tags: baseDto.tags,
      });

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.action).toBe('created');
      expect(result.memoryId).toBe('mem-new');
      expect(memoriesRepo.create).toHaveBeenCalledTimes(1);
    });

    it('passes the new memory and candidates to the resolver on the linking band', async () => {
      await createService();

      await service.save(baseCtx, baseDto as any);

      expect(conflictResolver.resolve).toHaveBeenCalledWith({
        newTitle: baseDto.title,
        newContent: baseDto.content,
        newTags: baseDto.tags,
        // ALY-36.10 (AC-09): each candidate carries `owned` for the prompt.
        similar: similar.map((c: any) => ({ ...c, owned: true })),
      }, expect.objectContaining({ signal: expect.any(AbortSignal), timeoutMs: 20000 }));
    });

    it('ADD keeps the current create flow untouched', async () => {
      await createService();
      conflictResolver.resolve.mockResolvedValue({
        action: 'ADD',
        confidence: 0.9,
        source: 'llm',
      });

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.action).toBe('created');
      expect(memoriesRepo.create).toHaveBeenCalledTimes(1);
      expect(classifier.classifyAndLink).toHaveBeenCalledWith(
        expect.objectContaining({ similar: similar.map((c: any) => ({ ...c, owned: true })) }),
      expect.objectContaining({ signal: expect.any(AbortSignal), timeoutMs: 20000 }));
    });

    it('NOOP writes nothing and points at the existing memory', async () => {
      await createService();
      // ALY-36.9 (AC-07): a NOOP is only valid toward a memory the saver authored.
      memoriesRepo.getOwned.mockResolvedValue({ id: 'owned-target' });
      conflictResolver.resolve.mockResolvedValue({
        action: 'NOOP',
        targetMemoryId: 'mem-a',
        confidence: 0.95,
        source: 'llm',
        reason: 'already known',
      });

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.action).toBe('noop');
      expect(result.memoryId).toBe('mem-a');
      expect(result.title).toBe('A');
      expect(result.similarity).toBeCloseTo(0.85, 5);
      expect(memoriesRepo.create).not.toHaveBeenCalled();
      expect(memoriesRepo.updateAggregated).not.toHaveBeenCalled();
      expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
      // ALY-37.7 (AC-11): the sector classification starts concurrently with the embedding; a NOOP
      // never joins it, so it is aborted at the early exit and nothing is written from it.
      expect(sectorClassifier.classifySector.mock.calls[0][1].signal.aborted).toBe(true);
      expect(classifier.classifyAndLink).not.toHaveBeenCalled();
    });

    it('AC-07: a NOOP toward a memory the saver did not author creates the new memory instead (reason target_not_owned)', async () => {
      await createService();
      memoriesRepo.getOwned.mockResolvedValue(null);
      conflictResolver.resolve.mockResolvedValue({
        action: 'NOOP',
        targetMemoryId: 'mem-a',
        confidence: 0.95,
        source: 'llm',
      });

      const result = await service.save(baseCtx, baseDto as any);

      expect(memoriesRepo.getOwned).toHaveBeenCalledWith(baseCtx.userId, 'tenant-1', 'mem-a');
      expect(result.action).toBe('created');
      expect(result.memoryId).toBe('mem-new');
      expect(memoriesRepo.create).toHaveBeenCalledTimes(1);
      expect(memoriesRepo.invalidate).not.toHaveBeenCalled();
      expect(memoriesRepo.updateAggregatedLocked).not.toHaveBeenCalled();
    });

    it('AC-08: a resolver degrade reason (invalid_output) reaches the telemetry', async () => {
      await createService();
      conflictResolver.resolve.mockResolvedValue({
        action: 'ADD',
        confidence: 1,
        source: 'llm',
        degradeReason: 'invalid_output',
      });
      const logSpy = jest.spyOn((service as any).logger, 'log');

      await service.save(baseCtx, baseDto as any);

      expect(logSpy.mock.calls.map((c) => String(c[0])).join('\n')).toContain('"reason":"invalid_output"');
    });

    describe('UPDATE', () => {
      const existingRow = {
        id: 'mem-a',
        user_id: userId,
        title: 'A',
        content: 'Alpha content full version',
        tags: ['old-tag'],
        sector: 'decisions',
        scope: 'personal',
        created_at: new Date('2026-01-01T00:00:00Z'),
        updated_at: new Date('2026-01-01T00:00:00Z'),
      };

      beforeEach(() => {
        memoriesRepo.getOwned.mockResolvedValue(existingRow);
        memoriesRepo.updateAggregated.mockImplementation(
          async (_userId: string, id: string, data: any) => ({
            ...existingRow,
            id,
            title: data.title ?? existingRow.title,
            content: data.content,
            tags: data.tags ?? existingRow.tags,
            updated_at: new Date('2026-07-02T12:00:00Z'),
          }),
        );
      });

      it('aggregates non-destructively with the server dated merge (LLM mergedContent ignored) and embeds it into the locked write', async () => {
        await createService();
        conflictResolver.resolve.mockResolvedValue({
          action: 'UPDATE',
          targetMemoryId: 'mem-a',
          mergedContent: 'Alpha content full version\n\n---\n**Update**: Memory content',
          confidence: 0.9,
          source: 'llm',
        });

        const result = await service.save(baseCtx, baseDto as any);

        expect(result.action).toBe('updated');
        expect(result.memoryId).toBe('mem-a');
        expect(memoriesRepo.updateAggregated).toHaveBeenCalledWith(
          userId,
          'mem-a',
          expect.objectContaining({
            content: expect.stringMatching(
              /^Alpha content full version\n\n---\n\*\*Update \(\d{4}-\d{2}-\d{2}\)\*\*: Memory content$/,
            ),
            tags: ['old-tag', 'tag-1'],
          }),
        );
        expect(memoriesRepo.updateAggregated.mock.calls[0][2]).not.toHaveProperty('title');
        // ALY-36.11: embedded with the merged text BEFORE the lock; the vector rides in the locked
        // UPDATE itself, so there is no separate vector write.
        expect(embeddingsService.generateDocumentEmbedding).toHaveBeenCalledWith(
          expect.stringContaining('Alpha content full version'),
        expect.objectContaining({ timeoutMs: 8000 }));
        expect(memoriesRepo.updateAggregatedLocked.mock.calls[0][4]).toEqual({
          vector: expect.objectContaining({ model: 'gemini-embedding-001' }),
          // ALY-37.7: the row-lock wait is clamped below the remaining save deadline.
          lockTimeoutMs: expect.any(Number),
        });
        expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
        // no new node: no create, no relation classification; the sector call started concurrently
        // (ALY-37.7, AC-11) is never joined and is aborted at the early exit
        expect(memoriesRepo.create).not.toHaveBeenCalled();
        expect(sectorClassifier.classifySector.mock.calls[0][1].signal.aborted).toBe(true);
        expect(classifier.classifyAndLink).not.toHaveBeenCalled();
      });

      it('uses the dated-append merge also when the target was truncated in the prompt', async () => {
        await createService();
        conflictResolver.resolve.mockResolvedValue({
          action: 'UPDATE',
          targetMemoryId: 'mem-a',
          mergedContent: 'merged from truncated view',
          targetContentTruncated: true,
          confidence: 0.9,
          source: 'llm',
        });

        const result = await service.save(baseCtx, baseDto as any);

        expect(result.action).toBe('updated');
        const written = memoriesRepo.updateAggregated.mock.calls[0][2].content;
        expect(written).toContain('Alpha content full version');
        expect(written).toContain('Memory content');
        expect(written).not.toBe('merged from truncated view');
      });

      it('degrades to the create flow when the target is invalidated or not owned', async () => {
        await createService();
        memoriesRepo.updateAggregated.mockResolvedValue(null);
        conflictResolver.resolve.mockResolvedValue({
          action: 'UPDATE',
          targetMemoryId: 'mem-a',
          mergedContent: 'merged',
          confidence: 0.9,
          source: 'llm',
        });

        const result = await service.save(baseCtx, baseDto as any);

        expect(result.action).toBe('created');
        expect(memoriesRepo.create).toHaveBeenCalledTimes(1);
      });

      it('degrades to the create flow when the merge would overflow the content cap', async () => {
        await createService();
        memoriesRepo.getOwned.mockResolvedValue({
          ...existingRow,
          content: 'x'.repeat(9990),
        });
        conflictResolver.resolve.mockResolvedValue({
          action: 'UPDATE',
          targetMemoryId: 'mem-a',
          confidence: 0.9,
          source: 'llm',
        });

        const result = await service.save(baseCtx, baseDto as any);

        expect(result.action).toBe('created');
        expect(memoriesRepo.updateAggregated).not.toHaveBeenCalled();
      });

      describe('ALY-36.8: locked UPDATE transaction', () => {
        let logSpy: jest.SpyInstance;
        const updateResolution = { action: 'UPDATE', targetMemoryId: 'mem-a', confidence: 0.9, source: 'llm' };
        const events = () =>
          logSpy.mock.calls
            .map((c) => c[0])
            .filter((m): m is string => typeof m === 'string' && m.includes('memory_save_resolution'))
            .map((m) => JSON.parse(m));

        beforeEach(() => {
          logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
          conflictResolver.resolve.mockResolvedValue(updateResolution);
        });
        afterEach(() => logSpy.mockRestore());

        it('AC-14: the merge is computed by a pure callback handed to updateAggregatedLocked(actor, id, compute)', async () => {
          await createService();

          await service.save(baseCtx, baseDto as any);

          expect(memoriesRepo.updateAggregatedLocked).toHaveBeenCalledTimes(1);
          expect(memoriesRepo.updateAggregatedLocked).toHaveBeenCalledWith(userId, 'tenant-1', 'mem-a', expect.any(Function), expect.any(Object));
          const compute = memoriesRepo.updateAggregatedLocked.mock.calls[0][3];
          // The callback sees the row the lock returned, not a stale read.
          const out = compute({ ...existingRow, content: 'freshly locked base' });
          expect(out.kind).toBe('write');
          expect(out.content).toMatch(/^freshly locked base\n\n---\n\*\*Update/);
          expect(out.tags).toEqual(['old-tag', 'tag-1']);
        });

        it('AC-14: the callback answers contained / over_cap on the locked row (idempotency inside the lock)', async () => {
          await createService();
          const fact = 'the deployment window moves to friday after the freeze';
          await service.save(baseCtx, { ...baseDto, content: fact } as any);
          const compute = memoriesRepo.updateAggregatedLocked.mock.calls[0][3];

          expect(compute({ ...existingRow, content: `base\n\n---\n**Update (2026-01-01)**: ${fact}` })).toEqual({
            kind: 'skip',
            reason: 'contained',
          });
          expect(compute({ ...existingRow, content: 'x'.repeat(9990) })).toEqual({ kind: 'skip', reason: 'over_cap' });
        });

        it('no embedding, resolver or classifier call runs while the lock is open; they all precede it (ALY-36.11: the merge is embedded before the lock, no write follows the commit)', async () => {
          await createService();
          let insideLock = false;
          const providers = {
            resolve: conflictResolver.resolve,
            embed: embeddingsService.generateDocumentEmbedding,
            search: embeddingsRepo.searchSimilarMemories,
            sector: sectorClassifier.classifySector,
            link: classifier.classifyAndLink,
            vectorWrite: embeddingsRepo.updateMemoryEmbedding,
          };
          const insideCalls: string[] = [];
          for (const [name, fn] of Object.entries(providers)) {
            const original = fn.getMockImplementation();
            fn.mockImplementation((...args: unknown[]) => {
              if (insideLock) insideCalls.push(name);
              return original ? original(...args) : undefined;
            });
          }
          embeddingsService.generateDocumentEmbedding.mockImplementation(async () => {
            if (insideLock) insideCalls.push('embed');
            return [0.1];
          });
          const base = lockedUpdateDouble(memoriesRepo);
          memoriesRepo.updateAggregatedLocked.mockImplementation(async (...args: any[]) => {
            insideLock = true;
            try {
              // The callback runs inside the lock; it must be pure and make no provider call.
              return await (base as any)(...args);
            } finally {
              insideLock = false;
            }
          });

          const result = await service.save(baseCtx, baseDto as any);

          expect(result.action).toBe('updated');
          expect(insideCalls).toEqual([]);
          const lockOrder = memoriesRepo.updateAggregatedLocked.mock.invocationCallOrder[0];
          for (const name of ['resolve', 'search'] as const) {
            expect(providers[name].mock.invocationCallOrder[0]).toBeLessThan(lockOrder);
          }
          // ALY-36.11: every embed call (the saver's text and the merge) precedes the lock; the vector
          // was stored by the locked write itself, so nothing is written after the commit.
          const embedOrders = embeddingsService.generateDocumentEmbedding.mock.invocationCallOrder;
          expect(embedOrders).toHaveLength(2);
          for (const order of embedOrders) expect(order).toBeLessThan(lockOrder);
          expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
          // UPDATE never joins the sector classification (ALY-37.7: started concurrently, aborted at the
          // early exit, nothing written from it) and never classifies relations
          expect(sectorClassifier.classifySector.mock.calls[0][1].signal.aborted).toBe(true);
          expect(classifier.classifyAndLink).not.toHaveBeenCalled();
        });

        it('an error thrown inside the locked transaction (rolled back by the repository) is not swallowed into a degrade', async () => {
          await createService();
          const boom = new Error('compute exploded');
          memoriesRepo.updateAggregatedLocked.mockRejectedValue(boom);

          await expect(service.save(baseCtx, baseDto as any)).rejects.toBe(boom);
          expect(memoriesRepo.create).not.toHaveBeenCalled();
          expect(memoriesRepo.createUnlessExactDuplicate).not.toHaveBeenCalled();
          expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
        });

        it('AC-36: a lock timeout turns the UPDATE into an ADD after the twin check, reason lock_timeout, target untouched', async () => {
          await createService();
          memoriesRepo.updateAggregatedLocked.mockResolvedValue({ kind: 'lock_timeout' });

          const result = await service.save(baseCtx, baseDto as any);

          expect(result.action).toBe('created');
          expect(memoriesRepo.createUnlessExactDuplicate).toHaveBeenCalledTimes(1);
          expect(memoriesRepo.updateAggregatedLocked).toHaveBeenCalledTimes(1); // never retried
          expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
          expect(events()).toEqual([expect.objectContaining({ action: 'created', reason: 'lock_timeout' })]);
        });

        it('AC-36: after a lock timeout a byte-identical twin still wins (noop), not a duplicate row', async () => {
          await createService();
          memoriesRepo.updateAggregatedLocked.mockResolvedValue({ kind: 'lock_timeout' });
          memoriesRepo.createUnlessExactDuplicate.mockResolvedValueOnce({
            memory: { id: 'mem-twin', title: 'T' },
            deduplicated: true,
          });

          const result = await service.save(baseCtx, baseDto as any);

          expect(result.action).toBe('noop');
          expect(result.memoryId).toBe('mem-twin');
        });

        it('AC-14: an archived, invalidated or vanished target (not_found) degrades to ADD', async () => {
          await createService();
          memoriesRepo.updateAggregatedLocked.mockResolvedValue({ kind: 'not_found' });

          const result = await service.save(baseCtx, baseDto as any);

          expect(result.action).toBe('created');
          expect(events()).toEqual([expect.objectContaining({ action: 'created', reason: 'target_not_owned' })]);
        });
      });

      describe('ALY-36.7: containment, cap order and idempotency', () => {
        let logSpy: jest.SpyInstance;
        const updateResolution = {
          action: 'UPDATE',
          targetMemoryId: 'mem-a',
          confidence: 0.9,
          source: 'llm',
        };
        const events = () =>
          logSpy.mock.calls
            .map((c) => c[0])
            .filter((m): m is string => typeof m === 'string' && m.includes('memory_save_resolution'))
            .map((m) => JSON.parse(m));
        const saveText = (content: string) => service.save(baseCtx, { ...baseDto, content } as any);

        beforeEach(() => {
          logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
          conflictResolver.resolve.mockResolvedValue(updateResolution);
        });
        afterEach(() => logSpy.mockRestore());

        it('AC-12: a normalized addendum already in the target is a NOOP with no write', async () => {
          await createService();
          memoriesRepo.getOwned.mockResolvedValue({ ...existingRow, content: 'Alpha  content\r\nfull version' });

          const result = await saveText('content full   version');

          expect(result.action).toBe('noop');
          expect(result.memoryId).toBe('mem-a');
          expect(memoriesRepo.updateAggregated).not.toHaveBeenCalled();
          expect(memoriesRepo.create).not.toHaveBeenCalled();
          expect(embeddingsRepo.updateMemoryEmbedding).not.toHaveBeenCalled();
          expect(events()).toEqual([
            expect.objectContaining({ action: 'noop', reason: 'contained_noop', targetMemoryId: 'mem-a' }),
          ]);
        });

        it('AC-12: containment is checked before the cap (a full row still answers NOOP)', async () => {
          await createService();
          memoriesRepo.getOwned.mockResolvedValue({ ...existingRow, content: 'x'.repeat(9980) + ' the marker is here' });

          const result = await saveText('the marker is');

          expect(result.action).toBe('noop');
        });

        it('a short addendum found inside a long base is stored as a new section, not NOOPed', async () => {
          await createService();
          memoriesRepo.getOwned.mockResolvedValue({ ...existingRow, content: 'Alpha content full version, no exceptions' });

          const result = await saveText('no');

          expect(result.action).toBe('updated');
          expect(memoriesRepo.updateAggregated.mock.calls[0][2].content).toMatch(/\*\*Update \(\d{4}-\d{2}-\d{2}\)\*\*: no$/);
        });

        it('AC-12: over the cap degrades to ADD with reason merged_over_cap in telemetry (ids/enums only)', async () => {
          await createService();
          memoriesRepo.getOwned.mockResolvedValue({ ...existingRow, content: 'x'.repeat(9990) });

          const result = await saveText('a new and different fact');

          expect(result.action).toBe('created');
          expect(memoriesRepo.updateAggregated).not.toHaveBeenCalled();
          const ev = events();
          expect(ev).toHaveLength(1);
          expect(ev[0]).toEqual(expect.objectContaining({ action: 'created', reason: 'merged_over_cap' }));
          const raw = logSpy.mock.calls.map((c) => c[0]).find((m) => String(m).includes('memory_save_resolution'));
          expect(raw).not.toContain('a new and different fact');
        });

        it('AC-13: a retried save (A, A) does not append a second section; A, B, A appends a new one', async () => {
          await createService();
          let stored = 'Alpha content full version';
          memoriesRepo.getOwned.mockImplementation(async () => ({ ...existingRow, content: stored }));
          memoriesRepo.updateAggregated.mockImplementation(async (_u: string, id: string, data: any) => {
            stored = data.content;
            return { ...existingRow, id, content: data.content, tags: data.tags, updated_at: new Date() };
          });

          expect((await saveText('fact A')).action).toBe('updated');
          expect((await saveText('fact A')).action).toBe('noop');
          expect(memoriesRepo.updateAggregated).toHaveBeenCalledTimes(1);

          expect((await saveText('fact B')).action).toBe('updated');
          expect((await saveText('fact A')).action).toBe('updated');
          expect(memoriesRepo.updateAggregated).toHaveBeenCalledTimes(3);
          expect(stored.match(/\*\*Update \(/g)).toHaveLength(3);
          expect(stored.endsWith('fact A')).toBe(true);
        });

        it('AC-11: candidates reach the resolver with the real content_length', async () => {
          await createService();
          embeddingsRepo.searchSimilarMemories.mockResolvedValue([
            { id: 'mem-a', title: 'A', content: 'snippet', content_length: 6000, similarity: 0.85 },
          ]);
          memoriesRepo.getOwned.mockResolvedValue(existingRow);

          await saveText('fact A');

          expect(conflictResolver.resolve).toHaveBeenCalledWith(
            expect.objectContaining({
              similar: [expect.objectContaining({ id: 'mem-a', content_length: 6000 })],
            }),
          expect.objectContaining({ signal: expect.any(AbortSignal), timeoutMs: 20000 }));
        });
      });
    });

    describe('SUPERSEDE', () => {
      it('creates the new memory, invalidates the old one atomically, and excludes it from linking', async () => {
        await createService();
        memoryRelationsRepo.createMany.mockResolvedValue(1);
        memoriesRepo.invalidate.mockResolvedValue(1);
        conflictResolver.resolve.mockResolvedValue({
          action: 'SUPERSEDE',
          targetMemoryId: 'mem-a',
          confidence: 0.92,
          source: 'llm',
        });

        const result = await service.save(baseCtx, baseDto as any);

        expect(result.action).toBe('superseded');
        expect(result.memoryId).toBe('mem-new');
        expect(result.supersededMemoryId).toBe('mem-a');
        expect(result.supersededTitle).toBe('A');
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(memoriesRepo.invalidate).toHaveBeenCalledWith(
          { __tx: true },
          baseCtx.userId, 'tenant-1',
          'mem-a',
          'mem-new',
        );
        expect(
          result.links?.some(
            (l) => l.relationType === 'supersedes' && l.targetMemoryId === 'mem-a',
          ),
        ).toBe(true);
        // the superseded target is not offered to the relation classifier
        expect(classifier.classifyAndLink).toHaveBeenCalledWith(
          expect.objectContaining({
            similar: [expect.objectContaining({ id: 'mem-b' })],
          }),
        expect.objectContaining({ signal: expect.any(AbortSignal), timeoutMs: 20000 }));
      });

      it('fails the save when the supersede transaction fails: nothing is stored (ALY-342 AC-22)', async () => {
        await createService();
        prisma.$transaction.mockRejectedValue(new Error('tx boom'));
        conflictResolver.resolve.mockResolvedValue({
          action: 'SUPERSEDE',
          targetMemoryId: 'mem-a',
          confidence: 0.92,
          source: 'llm',
        });

        await expect(service.save(baseCtx, baseDto as any)).rejects.toMatchObject({ status: 503, response: { code: 'SAVE_BUSY' } });

        expect(memoriesRepo.create).not.toHaveBeenCalled();
        expect(memoryRelationsRepo.createMany).not.toHaveBeenCalled();
        expect(skillLinkService.autoLinkSkills).not.toHaveBeenCalled();
      });
    });

    it('degrades to ADD when the resolver itself rejects — save never throws', async () => {
      await createService();
      conflictResolver.resolve.mockRejectedValue(new Error('resolver boom'));

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.action).toBe('created');
      expect(memoriesRepo.create).toHaveBeenCalledTimes(1);
    });
  });

  // ==================== telemetry (TEMA-2128) ====================
  describe('save() telemetry', () => {
    const similar = [
      { id: 'mem-a', title: 'A', content: 'Alpha content', similarity: 0.85 },
    ];
    let logSpy: jest.SpyInstance;

    beforeEach(() => {
      logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      embeddingsRepo.searchSimilarMemories.mockResolvedValue(similar);
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: baseDto.title,
        tags: baseDto.tags,
      });
    });

    afterEach(() => {
      logSpy.mockRestore();
    });

    function telemetryEvents(): any[] {
      return logSpy.mock.calls
        .map((c) => c[0])
        .filter(
          (m): m is string =>
            typeof m === 'string' && m.includes('memory_save_resolution'),
        )
        .map((m) => JSON.parse(m));
    }

    it('emits a structured resolution event on the created branch, without raw content', async () => {
      await createService();
      conflictResolver.resolve.mockResolvedValue({
        action: 'ADD',
        confidence: 0.9,
        source: 'llm',
      });

      await service.save(baseCtx, baseDto as any);

      const events = telemetryEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual(
        expect.objectContaining({
          event: 'memory_save_resolution',
          action: 'created',
          topSimilarity: 0.85,
          memoryId: 'mem-new',
          resolver: expect.objectContaining({
            action: 'ADD',
            source: 'llm',
            confidence: 0.9,
          }),
          sector: expect.objectContaining({ value: expect.any(String) }),
        }),
      );
      // no PII: neither the title nor the content ever reach the log line
      const raw = logSpy.mock.calls
        .map((c) => c[0])
        .filter((m) => typeof m === 'string' && m.includes('memory_save_resolution'))[0];
      expect(raw).not.toContain(baseDto.content);
      expect(raw).not.toContain(baseDto.title);
    });

    it('emits the event on the noop branch pointing at the existing target', async () => {
      await createService();
      // ALY-36.9 (AC-07): a NOOP is only valid toward a memory the saver authored.
      memoriesRepo.getOwned.mockResolvedValue({ id: 'owned-target' });
      conflictResolver.resolve.mockResolvedValue({
        action: 'NOOP',
        targetMemoryId: 'mem-a',
        confidence: 0.95,
        source: 'llm',
      });

      await service.save(baseCtx, baseDto as any);

      const events = telemetryEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual(
        expect.objectContaining({
          action: 'noop',
          targetMemoryId: 'mem-a',
          resolver: expect.objectContaining({ action: 'NOOP' }),
        }),
      );
    });

    it('emits the event on the updated branch', async () => {
      await createService();
      memoriesRepo.getOwned.mockResolvedValue({
        id: 'mem-a',
        title: 'A',
        content: 'Alpha content',
        tags: [],
        sector: 'decisions',
        scope: 'personal',
        created_at: new Date(),
        updated_at: new Date(),
      });
      memoriesRepo.updateAggregated.mockResolvedValue({
        id: 'mem-a',
        title: 'A',
        content: 'merged',
        tags: ['tag-1'],
        updated_at: new Date(),
      });
      conflictResolver.resolve.mockResolvedValue({
        action: 'UPDATE',
        targetMemoryId: 'mem-a',
        mergedContent: 'merged',
        confidence: 0.9,
        source: 'llm',
      });

      await service.save(baseCtx, baseDto as any);

      const events = telemetryEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual(
        expect.objectContaining({
          action: 'updated',
          memoryId: 'mem-a',
          targetMemoryId: 'mem-a',
        }),
      );
    });

    it('never breaks the save when the telemetry sink throws', async () => {
      await createService();
      logSpy.mockImplementation((msg: unknown) => {
        if (typeof msg === 'string' && msg.includes('memory_save_resolution')) {
          throw new Error('sink boom');
        }
      });

      const result = await service.save(baseCtx, baseDto as any);

      expect(result.action).toBe('created');
    });
  });

  // ==================== persistSupersede() (TEMA-2058, ALY-36.9) ====================
  describe('persistSupersede()', () => {
    const target = { id: 'mem-old', title: 'Old', content: 'Old content', similarity: 0.85 };

    it('invalidates through the actor-guarded write and writes the supersedes edge inside one transaction', async () => {
      await createService();
      memoryRelationsRepo.createMany.mockResolvedValue(1);
      memoriesRepo.invalidate.mockResolvedValue(1);

      const out = await (service as any).apply.persistSupersede('user-actor', 'tenant-1', 'mem-new', target, 0.91);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(memoriesRepo.invalidate).toHaveBeenCalledWith(
        { __tx: true },
        'user-actor', 'tenant-1',
        'mem-old',
        'mem-new',
      );
      expect(memoryRelationsRepo.createMany).toHaveBeenCalledWith(
        'user-actor', 'tenant-1',
        [
          expect.objectContaining({
            source_id: 'mem-new',
            target_id: 'mem-old',
            relation_type: 'supersedes',
            strength: 0.91,
            created_by: 'system:conflict-resolver',
          }),
        ],
        { __tx: true },
      );
      expect(out.invalidated).toBe(true);
      expect(out.link).toEqual(
        expect.objectContaining({
          targetMemoryId: 'mem-old',
          targetTitle: 'Old',
          relationType: 'supersedes',
          strength: 0.91,
        }),
      );
    });

    it('AC-07/D-13: rowCount 0 (not the saver\'s target) writes only a contradicts edge and reports not invalidated', async () => {
      await createService();
      memoryRelationsRepo.createMany.mockResolvedValue(1);
      memoriesRepo.invalidate.mockResolvedValue(0);

      const out = await (service as any).apply.persistSupersede('user-actor', 'tenant-1', 'mem-new', target, 0.91);

      const inputs = memoryRelationsRepo.createMany.mock.calls[0][2];
      expect(inputs.map((i: any) => i.relation_type)).toEqual(['contradicts']);
      expect(out.invalidated).toBe(false);
      expect(out.link.relationType).toBe('contradicts');
    });

    it('propagates the error when the invalidate fails inside the transaction (atomic rollback)', async () => {
      await createService();
      memoriesRepo.invalidate.mockRejectedValue(new Error('db boom'));

      await expect(
        (service as any).apply.persistSupersede('user-actor', 'tenant-1', 'mem-new', target, 0.9),
      ).rejects.toThrow('db boom');
      // Nothing was written after the failed invalidation.
      expect(memoryRelationsRepo.createMany).not.toHaveBeenCalled();
    });
  });
});
