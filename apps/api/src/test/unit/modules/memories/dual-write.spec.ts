import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { I18nService } from 'nestjs-i18n';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service.js';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import {
  MemoriesRepository,
} from '../../../../modules/memories/infrastructure/memories.repository.js';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository.js';
import { RelationClassifierService } from '../../../../modules/memories/relation-classifier.service.js';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service.js';
import { SectorClassifierService } from '../../../../modules/memories/sector-classifier.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import {
  EmbeddingsRepository,
  embeddedTextHash,
} from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { MemoryAccessQueueService } from '../../../../modules/memories/memory-access-queue.service.js';
import { RerankerService } from '../../../../modules/memories/retrieval/reranker.service.js';
import {
  MemoriesService,
  embedDocumentDualOrUnavailable,
} from '../../../../modules/memories/memories.service.js';
import { MemoryRelationsRepository as RelationsRepo } from '../../../../modules/memories/infrastructure/memory-relations.repository.js';
import { RateLimitedHttpException } from '../../../../modules/llm/infrastructure/rate-limiter.js';
import { EMBEDDING_PORT, EmbeddingVersionUnavailableError } from '../../../../modules/llm/ports/embedding.port.js';
import { createFakeEmbeddingPort, createMockI18nService } from '../../../mocks.js';
import { TEST_USER_ID } from '../../../factories.js';

const V1 = 'gemini-embedding-001';
const V2 = 'openrouter:qwen/qwen3-embedding-8b@768';
const vec = (first: number) => Array.from({ length: 768 }, (_, i) => (i === 0 ? first : 0.5));
const R1 = { embedding: vec(1), model: V1, dimensions: 768 };
const R2 = { embedding: vec(2), model: V2, dimensions: 768 };
const SECRET = 'SECRET-MEMORY-TEXT-do-not-log';

const logger = () => {
  const l = new Logger('t');
  jest.spyOn(l, 'warn').mockImplementation();
  return l;
};

describe('memories dual write (ALY-38.9)', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('embedDocumentDualOrUnavailable', () => {
    it('returns v1 and v2 with the label each port returned and calls embedDocumentDual once with the same options (v2Required false)', async () => {
      const dual = jest.fn().mockResolvedValue({ v1: R1, v2: R2 });
      const opts = { timeoutMs: 8000, context: { tenantId: 't', userId: 'u' } };
      const r = await embedDocumentDualOrUnavailable(
        { embedDocumentDual: dual, generateDocumentEmbedding: jest.fn() } as any,
        'text',
        logger(),
        opts,
      );
      expect(dual).toHaveBeenCalledTimes(1);
      expect(dual).toHaveBeenCalledWith('text', opts);
      expect(dual.mock.calls[0][1]).not.toHaveProperty('v2Required', true);
      expect(r).toEqual({ vector: R1.embedding, model: V1, v2: { vector: R2.embedding, model: V2 } });
    });

    it('v2 null (failed or not configured) gives v1 only', async () => {
      const dual = jest.fn().mockResolvedValue({ v1: R1, v2: null });
      const r = await embedDocumentDualOrUnavailable({ embedDocumentDual: dual } as any, 't', logger());
      expect(r.v2).toBeNull();
      expect(r.model).toBe(V1);
    });

    it('an unusable v2 label is a v2 failure: null, counted in the log by class only (no label, text or vector)', async () => {
      const l = logger();
      for (const model of ['', '   ', 'x'.repeat(500), undefined as unknown as string]) {
        const dual = jest.fn().mockResolvedValue({ v1: R1, v2: { ...R2, model } });
        const r = await embedDocumentDualOrUnavailable({ embedDocumentDual: dual } as any, SECRET, l);
        expect(r.v2).toBeNull();
      }
      const logged = JSON.stringify((l.warn as jest.Mock).mock.calls);
      expect(logged).toContain('embedding.v2.write_failed');
      expect(logged).not.toContain(SECRET);
      expect(logged).not.toContain('xxxxx');
    });

    it('unusable v2 results are COUNTED through recordV2WriteFailure (class only, no duplicate log) (ALY-38.12)', async () => {
      const l = logger();
      const record = jest.fn();
      for (const model of ['', 'x'.repeat(500)]) {
        const dual = jest.fn().mockResolvedValue({ v1: R1, v2: { ...R2, model } });
        const r = await embedDocumentDualOrUnavailable(
          { embedDocumentDual: dual, recordV2WriteFailure: record } as any,
          SECRET,
          l,
        );
        expect(r.v2).toBeNull();
      }
      const wrongDim = jest.fn().mockResolvedValue({ v1: R1, v2: { ...R2, embedding: [0.1] } });
      await embedDocumentDualOrUnavailable(
        { embedDocumentDual: wrongDim, recordV2WriteFailure: record } as any,
        SECRET,
        l,
      );
      expect(record).toHaveBeenCalledTimes(3);
      expect(record).toHaveBeenCalledWith('UnusableResult');
      expect(l.warn).not.toHaveBeenCalled();
    });

    it('a v2 vector of the wrong dimension is a v2 failure (never reaches SQL)', async () => {
      const dual = jest.fn().mockResolvedValue({ v1: R1, v2: { ...R2, embedding: [0.1, 0.2] } });
      const r = await embedDocumentDualOrUnavailable({ embedDocumentDual: dual } as any, 't', logger());
      expect(r.v2).toBeNull();
    });

    it('a v1 failure is the same 503 as before; a 429 is rethrown as is', async () => {
      const boom = jest.fn().mockRejectedValue(new Error('upstream said ' + SECRET));
      await expect(
        embedDocumentDualOrUnavailable({ embedDocumentDual: boom } as any, 't', logger()),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      const limited = jest.fn().mockRejectedValue(new RateLimitedHttpException(1000));
      await expect(
        embedDocumentDualOrUnavailable({ embedDocumentDual: limited } as any, 't', logger()),
      ).rejects.toBeInstanceOf(RateLimitedHttpException);
    });

    it('v2Required + v2 not configured (EmbeddingVersionUnavailableError from the facade) maps to the 503 EMBEDDING_UNAVAILABLE like v1 (ALY-38.12)', async () => {
      const dual = jest.fn().mockRejectedValue(new EmbeddingVersionUnavailableError('v2'));
      const err = await embedDocumentDualOrUnavailable({ embedDocumentDual: dual } as any, 't', logger()).catch((e) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(JSON.stringify(err.getResponse())).toContain('EMBEDDING_UNAVAILABLE');
    });

    it('an unusable v1 label fails closed as the 503', async () => {
      const dual = jest.fn().mockResolvedValue({ v1: { ...R1, model: '' }, v2: R2 });
      await expect(
        embedDocumentDualOrUnavailable({ embedDocumentDual: dual } as any, 't', logger()),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('a facade without embedDocumentDual keeps the v1 path (v2 undefined)', async () => {
      const generateEmbedding = jest.fn().mockResolvedValue(R1);
      const r = await embedDocumentDualOrUnavailable({ generateEmbedding } as any, 't', logger(), { timeoutMs: 5 });
      expect(generateEmbedding).toHaveBeenCalledTimes(1);
      expect(r.v2).toBeUndefined();
      expect(r.model).toBe(V1);
    });

    it('AC-14: two 3s providers cost ~3s inside the one bound (max, not sum)', async () => {
      jest.useFakeTimers();
      const port = createFakeEmbeddingPort();
      port.embedDocument.mockImplementation(
        (_t: string, o?: { version?: string }) =>
          new Promise((resolve) =>
            setTimeout(() => resolve(o?.version === 'v2' ? { vector: vec(2), model: V2, dimensions: 768 } : { vector: vec(1), model: V1, dimensions: 768 }), 3000),
          ),
      );
      const module = await Test.createTestingModule({
        providers: [
          EmbeddingsService,
          { provide: EmbeddingsRepository, useValue: {} },
          { provide: EMBEDDING_PORT, useValue: port },
        ],
      }).compile();
      const service = module.get(EmbeddingsService);
      let done = false;
      const p = embedDocumentDualOrUnavailable(service, 'budget text', logger(), { timeoutMs: 8000 }).then((r) => {
        done = true;
        return r;
      });
      await jest.advanceTimersByTimeAsync(2999);
      expect(done).toBe(false);
      await jest.advanceTimersByTimeAsync(1);
      const r = await p;
      expect(done).toBe(true);
      expect(r.v2?.model).toBe(V2);
      expect(port.embedDocument).toHaveBeenCalledTimes(2);
    });
  });

  // ---------------------------------------------------------------- service level
  describe('SmartMemoryService', () => {
    let service: SmartMemoryService;
    let memoriesRepo: Record<string, jest.Mock>;
    let embeddingsService: Record<string, jest.Mock>;
    let embeddingsRepo: Record<string, jest.Mock>;
    let resolver: { resolve: jest.Mock };
    const ctx = { userId: 'user-1', activeTeamId: null as string | null, tenantId: 'tenant-1', teamIds: [] as string[] };
    const dto = { title: 'Title', content: 'Content body', tags: ['t'] };

    beforeEach(async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      jest.spyOn(Logger.prototype, 'log').mockImplementation();
      memoriesRepo = {
        createUnlessExactDuplicate: jest.fn().mockResolvedValue({
          memory: { id: 'new-1', title: dto.title, tags: dto.tags },
          deduplicated: false,
        }),
        getOwned: jest.fn(),
        getOwnedEmbeddingState: jest.fn().mockResolvedValue(null),
        updateAggregatedLocked: jest.fn(),
        updateAccessCount: jest.fn(),
        list: jest.fn().mockResolvedValue([]),
        findManyByIds: jest.fn().mockResolvedValue([]),
        findManyByIdsScoped: jest.fn().mockResolvedValue([]),
      };
      embeddingsService = {
        embedDocumentDual: jest.fn().mockResolvedValue({ v1: R1, v2: R2 }),
        generateDocumentEmbedding: jest.fn(),
        embedQuery: jest.fn(),
        formatEmbeddingForPg: jest.fn().mockReturnValue('[0.1]'),
      };
      embeddingsRepo = {
        searchSimilarMemories: jest.fn().mockResolvedValue([]),
        searchMemoriesLight: jest.fn().mockResolvedValue([]),
        searchMemoriesFts: jest.fn().mockResolvedValue([]),
        updateMemoryEmbedding: jest.fn().mockResolvedValue(1),
        updateMemoryEmbeddingV2: jest.fn().mockResolvedValue(1),
      };
      resolver = { resolve: jest.fn().mockResolvedValue({ action: 'ADD', confidence: 1, source: 'fallback' }) };
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          SmartMemoryService,
          { provide: MemoriesRepository, useValue: memoriesRepo },
          { provide: MemoryRelationsRepository, useValue: { create: jest.fn(), createMany: jest.fn(), findNeighborsForMemories: jest.fn().mockResolvedValue([]) } },
          { provide: RelationClassifierService, useValue: { classifyAndLink: jest.fn().mockResolvedValue([]) } },
          { provide: ConflictResolverService, useValue: resolver },
          { provide: PrismaService, useValue: { $transaction: jest.fn(async (cb: any) => cb({})) } },
          { provide: SectorClassifierService, useValue: { classifySector: jest.fn().mockResolvedValue({ sector: 'knowledge', confidence: 0, source: 'fallback' }) } },
          { provide: EmbeddingsService, useValue: embeddingsService },
          { provide: EmbeddingsRepository, useValue: embeddingsRepo },
          { provide: MemorySkillLinkService, useValue: { autoLinkSkills: jest.fn().mockResolvedValue(0) } },
          { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
          { provide: RerankerService, useValue: { rerank: jest.fn().mockResolvedValue({ items: [], source: 'skipped' }) } },
          { provide: MemoryAccessQueueService, useValue: { record: jest.fn() } },
        ],
      }).compile();
      service = module.get(SmartMemoryService);
    });

    const createdVector = () => memoriesRepo.createUnlessExactDuplicate.mock.calls[0][2];

    it('AC-03: a create passes v1 AND v2 (labels as returned) from ONE parallel dual embed', async () => {
      const res = await service.save(ctx as any, dto as any);

      expect(res.action).toBe('created');
      expect(embeddingsService.embedDocumentDual).toHaveBeenCalledTimes(1);
      expect(embeddingsService.embedDocumentDual).toHaveBeenCalledWith(
        'Title\n\nContent body',
        expect.objectContaining({ timeoutMs: 8000 }),
      );
      expect(embeddingsService.generateDocumentEmbedding).not.toHaveBeenCalled();
      expect(createdVector()).toEqual({
        embedding: R1.embedding,
        model: V1,
        v2: { embedding: R2.embedding, model: V2 },
      });
    });

    it('D-03: the save response shape is unchanged when v2 is present', async () => {
      const withV2 = await service.save(ctx as any, dto as any);
      embeddingsService.embedDocumentDual.mockResolvedValue({ v1: R1, v2: null });
      memoriesRepo.createUnlessExactDuplicate.mockClear();
      const v1Only = await service.save(ctx as any, dto as any);
      expect(Object.keys(withV2).sort()).toEqual(Object.keys(v1Only).sort());
    });

    it('v2 not configured / failed: the save succeeds with v1 only (no v2 key)', async () => {
      embeddingsService.embedDocumentDual.mockResolvedValue({ v1: R1, v2: null });
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('created');
      expect(createdVector()).toEqual({ embedding: R1.embedding, model: V1 });
      expect(createdVector()).not.toHaveProperty('v2');
    });

    it('an unusable v2 label stores NULL v2 and the save still succeeds', async () => {
      embeddingsService.embedDocumentDual.mockResolvedValue({ v1: R1, v2: { ...R2, model: '  ' } });
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('created');
      expect(createdVector()).not.toHaveProperty('v2');
    });

    it('a v1 failure is the 503 and nothing is written', async () => {
      embeddingsService.embedDocumentDual.mockRejectedValue(new Error('down'));
      await expect(service.save(ctx as any, dto as any)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(memoriesRepo.createUnlessExactDuplicate).not.toHaveBeenCalled();
    });

    it('twin dedup repair writes v1 (only if missing, hash-guarded) and v2 only if missing, hash-guarded, with the v2 label', async () => {
      memoriesRepo.createUnlessExactDuplicate.mockResolvedValue({
        memory: { id: 'twin-1', title: dto.title },
        deduplicated: true,
        twinEmbeddingMissing: true,
      });
      await service.save(ctx as any, dto as any);

      const hash = embeddedTextHash(dto.title, dto.content);
      expect(embeddingsRepo.updateMemoryEmbedding).toHaveBeenCalledWith(
        'user-1', 'tenant-1',
        'twin-1',
        expect.objectContaining({ model: V1, expectedContentHash: hash, onlyIfMissing: true }),
      );
      expect(embeddingsRepo.updateMemoryEmbeddingV2).toHaveBeenCalledWith(
        'user-1', 'tenant-1',
        'twin-1',
        expect.objectContaining({
          embedding: R2.embedding,
          model: V2,
          expectedContentHash: hash,
          onlyIfMissing: true,
        }),
      );
    });

    it('repair without a v2 vector never calls the v2 writer', async () => {
      embeddingsService.embedDocumentDual.mockResolvedValue({ v1: R1, v2: null });
      memoriesRepo.createUnlessExactDuplicate.mockResolvedValue({
        memory: { id: 'twin-1', title: dto.title },
        deduplicated: true,
        twinEmbeddingMissing: true,
      });
      await service.save(ctx as any, dto as any);
      expect(embeddingsRepo.updateMemoryEmbedding).toHaveBeenCalled();
      expect(embeddingsRepo.updateMemoryEmbeddingV2).not.toHaveBeenCalled();
    });

    it('a failing v2 repair write never fails the save', async () => {
      embeddingsRepo.updateMemoryEmbeddingV2.mockRejectedValue(new Error('db'));
      memoriesRepo.createUnlessExactDuplicate.mockResolvedValue({
        memory: { id: 'twin-1', title: dto.title },
        deduplicated: true,
        twinEmbeddingMissing: true,
      });
      await expect(service.save(ctx as any, dto as any)).resolves.toEqual(expect.objectContaining({ action: 'noop' }));
    });

    describe('UPDATE merge', () => {
      const base = { id: 'target-1', title: 'Base', content: 'Base content here with several words', tags: [], invalidated_at: null };
      beforeEach(() => {
        embeddingsRepo.searchSimilarMemories.mockResolvedValue([
          { id: 'target-1', title: 'Base', content: base.content, similarity: 0.9, owned: true },
        ]);
        resolver.resolve.mockResolvedValue({ action: 'UPDATE', targetMemoryId: 'target-1', confidence: 0.9, source: 'llm' });
        memoriesRepo.getOwned.mockResolvedValue(base);
        memoriesRepo.findManyByIdsScoped.mockResolvedValue([{ id: 'target-1', user_id: 'user-1' }]);
      });

      it('the pre-lock vector carries the v2 vector and label for the same text hash', async () => {
        memoriesRepo.updateAggregatedLocked.mockImplementation(async (_u: string, _t: string, _id: string, _c: unknown, opts: any) => {
          return {
            kind: 'updated',
            row: { id: 'target-1', title: 'Base', created_at: new Date(), sector: 'knowledge', scope: 'personal' },
            updated: { title: 'Base', content: 'merged', tags: [], updated_at: new Date(), vectorWritten: true },
          };
        });
        await service.save(ctx as any, { ...dto, content: 'Completely new addendum text appended' } as any);
        const opts = memoriesRepo.updateAggregatedLocked.mock.calls[0][4];
        expect(opts.vector).toEqual(
          expect.objectContaining({
            embedding: R1.embedding,
            model: V1,
            textHash: expect.any(String),
            v2: { embedding: R2.embedding, model: V2 },
          }),
        );
      });

      it('without v2 the precomputed vector has no v2 key (v1 only)', async () => {
        embeddingsService.embedDocumentDual.mockResolvedValue({ v1: R1, v2: null });
        memoriesRepo.updateAggregatedLocked.mockResolvedValue({
          kind: 'updated',
          row: { id: 'target-1', title: 'Base', created_at: new Date() },
          updated: { title: 'Base', content: 'merged', tags: [], updated_at: new Date(), vectorWritten: true },
        });
        await service.save(ctx as any, { ...dto, content: 'Completely new addendum text appended' } as any);
        const opts = memoriesRepo.updateAggregatedLocked.mock.calls[0][4];
        expect(opts.vector).not.toHaveProperty('v2');
      });

      it('when the pre-lock vector was not stored (concurrent writer) the repair writes v1 and v2 only-if-missing for the final text', async () => {
        memoriesRepo.updateAggregatedLocked.mockResolvedValue({
          kind: 'updated',
          row: { id: 'target-1', title: 'Base', created_at: new Date() },
          updated: { title: 'Base', content: 'final merged text', tags: [], updated_at: new Date(), vectorWritten: false },
        });
        await service.save(ctx as any, { ...dto, content: 'Completely new addendum text appended' } as any);
        const hash = embeddedTextHash('Base', 'final merged text');
        expect(embeddingsRepo.updateMemoryEmbedding).toHaveBeenCalledWith(
          'user-1', 'tenant-1',
          'target-1',
          expect.objectContaining({ expectedContentHash: hash, onlyIfMissing: true }),
        );
        expect(embeddingsRepo.updateMemoryEmbeddingV2).toHaveBeenCalledWith(
          'user-1', 'tenant-1',
          'target-1',
          expect.objectContaining({ model: V2, expectedContentHash: hash, onlyIfMissing: true }),
        );
      });
    });
  });

  // ---------------------------------------------------------------- PATCH
  describe('MemoriesService.update (PATCH)', () => {
    let service: MemoriesService;
    let repo: Record<string, jest.Mock>;
    let embeddings: Record<string, jest.Mock>;
    const scope = { userId: TEST_USER_ID, tenantId: 'ten-1', teamIds: [] as string[] };
    const current = { id: 'mem-1', title: 'Old', content: 'old body', updated_at: new Date() };

    beforeEach(async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      repo = {
        getOwned: jest.fn().mockResolvedValue(current),
        getVisible: jest.fn(),
        update: jest.fn().mockResolvedValue({ id: 'mem-1' }),
        updateWithEmbedding: jest.fn().mockResolvedValue({ id: 'mem-1' }),
      };
      embeddings = { embedDocumentDual: jest.fn().mockResolvedValue({ v1: R1, v2: R2 }), generateDocumentEmbedding: jest.fn() };
      const module = await Test.createTestingModule({
        providers: [
          MemoriesService,
          { provide: MemoriesRepository, useValue: repo },
          { provide: RelationsRepo, useValue: {} },
          { provide: I18nService, useValue: createMockI18nService() },
          { provide: EmbeddingsService, useValue: embeddings },
          { provide: MemoryAccessQueueService, useValue: { record: jest.fn() } },
        ],
      }).compile();
      service = module.get(MemoriesService);
    });

    it('a text change dual-embeds once and hands v1 and v2 to the single PATCH statement', async () => {
      await service.update(scope as any, 'mem-1', { content: 'new body' } as any);
      expect(embeddings.embedDocumentDual).toHaveBeenCalledTimes(1);
      expect(embeddings.embedDocumentDual).toHaveBeenCalledWith('Old\n\nnew body', {
        context: { tenantId: 'ten-1', userId: TEST_USER_ID },
      });
      expect(repo.updateWithEmbedding).toHaveBeenCalledWith(
        TEST_USER_ID, 'ten-1',
        'mem-1',
        expect.anything(),
        { embedding: R1.embedding, model: V1, v2: { embedding: R2.embedding, model: V2 } },
        { title: 'Old', content: 'old body' },
      );
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('v2 failure: the PATCH succeeds with v1 only', async () => {
      embeddings.embedDocumentDual.mockResolvedValue({ v1: R1, v2: null });
      await service.update(scope as any, 'mem-1', { title: 'New' } as any);
      expect(repo.updateWithEmbedding.mock.calls[0][4]).toEqual({ embedding: R1.embedding, model: V1 });
    });

    it('v1 failure: 503 and nothing written', async () => {
      embeddings.embedDocumentDual.mockRejectedValue(new Error('down'));
      await expect(service.update(scope as any, 'mem-1', { title: 'New' } as any)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(repo.updateWithEmbedding).not.toHaveBeenCalled();
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('a patch that leaves the text unchanged never embeds', async () => {
      await service.update(scope as any, 'mem-1', { tags: ['x'] } as any);
      expect(embeddings.embedDocumentDual).not.toHaveBeenCalled();
      expect(repo.update).toHaveBeenCalled();
    });
  });
});
