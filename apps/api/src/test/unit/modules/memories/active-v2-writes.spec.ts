import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { I18nService } from 'nestjs-i18n';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service.js';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository.js';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository.js';
import { RelationClassifierService } from '../../../../modules/memories/relation-classifier.service.js';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service.js';
import { SectorClassifierService } from '../../../../modules/memories/sector-classifier.service.js';
import { PrismaService } from '../../../../database/prisma.service.js';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service.js';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository.js';
import { MemoryAccessQueueService } from '../../../../modules/memories/memory-access-queue.service.js';
import { RerankerService } from '../../../../modules/memories/retrieval/reranker.service.js';
import { MemoriesService } from '../../../../modules/memories/memories.service.js';
import { MemoryRelationsRepository as RelationsRepo } from '../../../../modules/memories/infrastructure/memory-relations.repository.js';
import {
  EMBEDDING_PORT,
  EmbeddingError,
} from '../../../../modules/llm/ports/embedding.port.js';
import { LLM_CONFIG } from '../../../../modules/llm/llm.config.js';
import { EMBEDDING_THRESHOLDS } from '../../../../modules/embeddings/embedding-thresholds.js';
import { MemoryApplyPath } from '../../../../modules/memories/smart-memory.service.js';
import { createFakeEmbeddingPort, createMockI18nService } from '../../../mocks.js';
import { TEST_USER_ID } from '../../../factories.js';

/**
 * ALY-38.5 / AC-09: with v2 active a v2 write failure fails the save exactly
 * like v1 (503 EMBEDDING_UNAVAILABLE); before the flip it only counts. A REAL
 * EmbeddingsService sits under the memory services, so the v2Required flag is
 * proved end to end (not only that an option was passed).
 */
const V1 = 'gemini-embedding-001';
const V2 = 'openrouter:qwen/qwen3-embedding-8b@768';
const vec = (first: number) => Array.from({ length: 768 }, (_, i) => (i === 0 ? first : 0.5));

type Version = 'v1' | 'v2';

function makePort(opts: { failV2?: (text: string) => boolean } = {}) {
  const port = createFakeEmbeddingPort();
  const impl = async (text: string, o?: { version?: string }) => {
    if (o?.version === 'v2') {
      if (opts.failV2?.(text)) throw new EmbeddingError('Unavailable', { reason: 'provider_error' } as any);
      return { vector: vec(2), model: V2, dimensions: 768 };
    }
    return { vector: vec(1), model: V1, dimensions: 768 };
  };
  port.embedDocument.mockImplementation(impl);
  port.embedQuery.mockImplementation(impl);
  port.embedDocuments.mockImplementation(async (texts: string[], o?: { version?: string }) =>
    Promise.all(texts.map((t) => impl(t, o))),
  );
  return port;
}

async function realEmbeddings(active: Version, port: ReturnType<typeof makePort>) {
  const m = await Test.createTestingModule({
    providers: [
      EmbeddingsService,
      { provide: EmbeddingsRepository, useValue: {} },
      { provide: EMBEDDING_PORT, useValue: port },
      { provide: LLM_CONFIG, useValue: { embeddingActiveVersion: active } },
    ],
  }).compile();
  return m.get(EmbeddingsService);
}

describe('mandatory v2 writes after the flip (ALY-38.5, AC-09)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  describe('SmartMemoryService.save', () => {
    const ctx = { userId: 'user-1', activeTeamId: null as string | null, tenantId: 'tenant-1', teamIds: [] as string[] };
    const dto = { title: 'Title', content: 'Content body', tags: ['t'] };
    let memoriesRepo: Record<string, jest.Mock>;
    let embeddingsRepo: Record<string, jest.Mock>;
    let resolver: { resolve: jest.Mock };

    async function build(active: Version, failV2: (t: string) => boolean = () => false) {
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
      embeddingsRepo = {
        searchSimilarMemories: jest.fn().mockResolvedValue([]),
        searchMemoriesLight: jest.fn().mockResolvedValue([]),
        searchMemoriesFts: jest.fn().mockResolvedValue([]),
        updateMemoryEmbedding: jest.fn().mockResolvedValue(1),
        updateMemoryEmbeddingV2: jest.fn().mockResolvedValue(1),
      };
      resolver = { resolve: jest.fn().mockResolvedValue({ action: 'ADD', confidence: 1, source: 'fallback' }) };
      const port = makePort({ failV2 });
      const embeddings = await realEmbeddings(active, port);
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          SmartMemoryService,
          { provide: MemoriesRepository, useValue: memoriesRepo },
          { provide: MemoryRelationsRepository, useValue: { create: jest.fn(), createMany: jest.fn(), findNeighborsForMemories: jest.fn().mockResolvedValue([]) } },
          { provide: RelationClassifierService, useValue: { classifyAndLink: jest.fn().mockResolvedValue([]) } },
          { provide: ConflictResolverService, useValue: resolver },
          { provide: PrismaService, useValue: { $transaction: jest.fn(async (cb: any) => cb({})) } },
          { provide: SectorClassifierService, useValue: { classifySector: jest.fn().mockResolvedValue({ sector: 'knowledge', confidence: 0, source: 'fallback' }) } },
          { provide: EmbeddingsService, useValue: embeddings },
          { provide: EmbeddingsRepository, useValue: embeddingsRepo },
          { provide: MemorySkillLinkService, useValue: { autoLinkSkills: jest.fn().mockResolvedValue(0) } },
          { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
          { provide: RerankerService, useValue: { rerank: jest.fn().mockResolvedValue({ items: [], source: 'skipped' }) } },
          { provide: MemoryAccessQueueService, useValue: { record: jest.fn() } },
        ],
      }).compile();
      return { service: module.get(SmartMemoryService), embeddings, port };
    }

    it('active v1: a v2 failure only counts, the save succeeds with v1 only', async () => {
      const { service, embeddings } = await build('v1', () => true);
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('created');
      expect(memoriesRepo.createUnlessExactDuplicate.mock.calls[0][2]).not.toHaveProperty('v2');
      expect(embeddings.getV2WriteFailureCount()).toBe(1);
    });

    it('active v2: a v2 failure fails the save as 503 EMBEDDING_UNAVAILABLE and nothing is written', async () => {
      const { service } = await build('v2', () => true);
      const err = await service.save(ctx as any, dto as any).catch((e) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect(JSON.stringify(err.getResponse())).toContain('EMBEDDING_UNAVAILABLE');
      expect(memoriesRepo.createUnlessExactDuplicate).not.toHaveBeenCalled();
    });

    it('active v2: v2 success writes both vectors, and the dedupe search runs on the v2 vector', async () => {
      const { service } = await build('v2');
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('created');
      const vector = memoriesRepo.createUnlessExactDuplicate.mock.calls[0][2];
      expect(vector.model).toBe(V1);
      expect(vector.v2).toEqual({ embedding: vec(2), model: V2 });
      // AC-10 / D-04: the candidate search reads embedding_v2, so its query
      // vector is the v2 one (first component 2), never the v1 vector.
      const searchVector = embeddingsRepo.searchSimilarMemories.mock.calls[0][3] as string;
      expect(searchVector.startsWith('[2,')).toBe(true);
    });

    it('the version of the query vector is passed explicitly to the repository searches (A3)', async () => {
      for (const active of ['v1', 'v2'] as const) {
        const { service } = await build(active);
        await service.save(ctx as any, dto as any);
        expect(embeddingsRepo.searchSimilarMemories.mock.calls[0][9]).toBe(active);
        await service.search({ userId: 'user-1', tenantId: 'tenant-1', teamIds: [], activeTeamId: null } as any, { query: 'x' } as any);
        expect(embeddingsRepo.searchMemoriesLight.mock.calls[0][9]).toBe(active);
      }
    });

    it('active v2 and no v2 vector from the facade: 503, never the v1 vector against the v2 column (A4)', async () => {
      const { service, embeddings } = await build('v2');
      jest.spyOn(embeddings, 'embedDocumentDual').mockResolvedValue({ v1: { embedding: vec(1), model: V1, dimensions: 768 }, v2: null } as any);
      await expect(service.save(ctx as any, dto as any)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(embeddingsRepo.searchSimilarMemories).not.toHaveBeenCalled();
      expect(memoriesRepo.createUnlessExactDuplicate).not.toHaveBeenCalled();
    });

    it('active v1: the dedupe search runs on the v1 vector', async () => {
      const { service } = await build('v1');
      await service.save(ctx as any, dto as any);
      const searchVector = embeddingsRepo.searchSimilarMemories.mock.calls[0][3] as string;
      expect(searchVector.startsWith('[1,')).toBe(true);
    });

    describe('thresholds are read per active version (AC-07)', () => {
      beforeEach(() => {
        jest.replaceProperty(EMBEDDING_THRESHOLDS, 'v2', {
          ...EMBEDDING_THRESHOLDS.v2,
          'smartMemory.link': 0.93,
          'smartMemory.search': 0.91,
          'smartMemory.fallback': 0.92,
        });
      });
      const sctx = { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] as string[], activeTeamId: null };

      it('v2: save links with the v2 band, search uses the v2 primary and fallback', async () => {
        const { service } = await build('v2');
        await service.save(ctx as any, dto as any);
        expect(embeddingsRepo.searchSimilarMemories.mock.calls[0][5]).toBe(0.93);
        await service.search(sctx as any, { query: 'x' } as any);
        const lights = embeddingsRepo.searchMemoriesLight.mock.calls.map((c) => c[3]);
        expect(lights).toEqual([0.91, 0.92]);
      });

      it('v1: the same calls carry the v1 values (0.6 / 0.75 / 0.55)', async () => {
        const { service } = await build('v1');
        await service.save(ctx as any, dto as any);
        expect(embeddingsRepo.searchSimilarMemories.mock.calls[0][5]).toBe(0.6);
        await service.search(sctx as any, { query: 'x' } as any);
        expect(embeddingsRepo.searchMemoriesLight.mock.calls.map((c) => c[3])).toEqual([0.75, 0.55]);
      });
    });

    describe('the search query vector and column use the same version', () => {
      const sctx = { userId: 'user-1', tenantId: 'tenant-1', teamIds: [] as string[], activeTeamId: null };
      it.each([
        ['v1', '[1,'],
        ['v2', '[2,'],
      ] as const)('active %s: the light search receives a %s... vector from the same version', async (active, first) => {
        const { service, port } = await build(active);
        await service.search(sctx as any, { query: 'x' } as any);
        const v = embeddingsRepo.searchMemoriesLight.mock.calls[0][1] as string;
        expect(v.startsWith(first)).toBe(true);
        const call = port.embedQuery.mock.calls[0];
        expect(call[1].version).toBe(active === 'v2' ? 'v2' : undefined);
        expect(call[1].intent).toBe(active === 'v2' ? 'search_query' : 'document');
      });
    });

    describe('UPDATE merge embedding', () => {
      const base = { id: 'target-1', title: 'Base', content: 'Base content here with several words', tags: [], invalidated_at: null };
      const setup = () => {
        embeddingsRepo.searchSimilarMemories.mockResolvedValue([
          { id: 'target-1', title: 'Base', content: base.content, similarity: 0.9, owned: true },
        ]);
        resolver.resolve.mockResolvedValue({ action: 'UPDATE', targetMemoryId: 'target-1', confidence: 0.9, source: 'llm' });
        memoriesRepo.getOwned.mockResolvedValue(base);
        memoriesRepo.findManyByIdsScoped.mockResolvedValue([{ id: 'target-1', user_id: 'user-1' }]);
        memoriesRepo.updateAggregatedLocked.mockResolvedValue({
          kind: 'updated',
          row: { id: 'target-1', title: 'Base', created_at: new Date(), sector: 'knowledge', scope: 'personal' },
          updated: { title: 'Base', content: 'merged', tags: [], updated_at: new Date(), vectorWritten: true },
        });
      };
      const addendum = { ...dto, content: 'Completely new addendum text appended' };
      // Only the merged text (it starts with the base title) fails on v2.
      const failMerge = (t: string) => t.startsWith('Base');

      it('active v1: a v2 failure on the merge embedding only counts; the UPDATE applies with v1 only', async () => {
        const { service } = await build('v1', failMerge);
        setup();
        await service.save(ctx as any, addendum as any);
        const opts = memoriesRepo.updateAggregatedLocked.mock.calls[0][4];
        expect(opts.vector).not.toHaveProperty('v2');
      });

      it('active v2: a v2 failure on the merge embedding fails the save (503), nothing is updated', async () => {
        const { service } = await build('v2', failMerge);
        setup();
        await expect(service.save(ctx as any, addendum as any)).rejects.toBeInstanceOf(ServiceUnavailableException);
        expect(memoriesRepo.updateAggregatedLocked).not.toHaveBeenCalled();
      });

      it('active v2: v2 success hands both vectors to the locked UPDATE', async () => {
        const { service } = await build('v2', () => false);
        setup();
        await service.save(ctx as any, addendum as any);
        const opts = memoriesRepo.updateAggregatedLocked.mock.calls[0][4];
        expect(opts.vector.v2).toEqual({ embedding: vec(2), model: V2 });
      });
    });

    describe('twin repair', () => {
      const twin = () =>
        memoriesRepo.createUnlessExactDuplicate.mockResolvedValue({
          memory: { id: 'twin-1', title: dto.title },
          deduplicated: true,
          twinEmbeddingMissing: true,
        });

      it('active v2: the repair writes v1 and v2 (the dual embed is v2-required)', async () => {
        const { service } = await build('v2');
        twin();
        await service.save(ctx as any, dto as any);
        expect(embeddingsRepo.updateMemoryEmbedding).toHaveBeenCalled();
        expect(embeddingsRepo.updateMemoryEmbeddingV2).toHaveBeenCalled();
      });
    });
  });

  describe('MemoriesService.update (PATCH)', () => {
    const scope = { userId: TEST_USER_ID, tenantId: 'ten-1', teamIds: [] as string[] };
    const current = { id: 'mem-1', title: 'Old', content: 'old body', updated_at: new Date() };
    let repo: Record<string, jest.Mock>;

    async function build(active: Version, failV2: boolean) {
      repo = {
        getOwned: jest.fn().mockResolvedValue(current),
        getVisible: jest.fn(),
        update: jest.fn().mockResolvedValue({ id: 'mem-1' }),
        updateWithEmbedding: jest.fn().mockResolvedValue({ id: 'mem-1' }),
      };
      const embeddings = await realEmbeddings(active, makePort({ failV2: () => failV2 }));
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
      return { service: module.get(MemoriesService), embeddings };
    }

    it('active v1: a v2 failure only counts, the PATCH writes v1 only', async () => {
      const { service, embeddings } = await build('v1', true);
      await service.update(scope as any, 'mem-1', { title: 'New' } as any);
      expect(repo.updateWithEmbedding.mock.calls[0][4]).toEqual({ embedding: vec(1), model: V1 });
      expect(embeddings.getV2WriteFailureCount()).toBe(1);
    });

    it('active v2: a v2 failure fails the PATCH as 503 and nothing is written', async () => {
      const { service } = await build('v2', true);
      await expect(service.update(scope as any, 'mem-1', { title: 'New' } as any)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(repo.updateWithEmbedding).not.toHaveBeenCalled();
      expect(repo.update).not.toHaveBeenCalled();
    });

    it('active v2: v2 success writes both in the single statement', async () => {
      const { service } = await build('v2', false);
      await service.update(scope as any, 'mem-1', { title: 'New' } as any);
      expect(repo.updateWithEmbedding.mock.calls[0][4]).toEqual({
        embedding: vec(1),
        model: V1,
        v2: { embedding: vec(2), model: V2 },
      });
    });
  });

  describe('facade without embedDocumentDual', () => {
    const facade = (active?: string) => ({
      activeVersion: active,
      generateDocumentEmbedding: jest.fn().mockResolvedValue(vec(1)),
    });
    it('active v2: fails with the 503 instead of storing v1 only', async () => {
      const { embedDocumentDualOrUnavailable } = await import('../../../../modules/memories/memories.service.js');
      await expect(
        embedDocumentDualOrUnavailable(facade('v2') as any, 't', new Logger('t')),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
    it('active v1 keeps the legacy v1 helper', async () => {
      const { embedDocumentDualOrUnavailable } = await import('../../../../modules/memories/memories.service.js');
      const r = await embedDocumentDualOrUnavailable(facade('v1') as any, 't', new Logger('t'));
      expect(r.vector).toEqual(vec(1));
    });
  });

  describe('MemoryApplyPath.decideNoop identical-content threshold (AC-07)', () => {
    afterEach(() => jest.restoreAllMocks());
    const run = async (active: Version | undefined) => {
      jest.replaceProperty(EMBEDDING_THRESHOLDS, 'v2', {
        ...EMBEDDING_THRESHOLDS.v2,
        'smartMemory.noopIdentical': 0.85,
      });
      const apply = new MemoryApplyPath({
        prisma: {} as any,
        memoriesRepo: { getOwned: jest.fn().mockResolvedValue({ id: 't1' }) } as any,
        memoryRelationsRepo: {} as any,
        embeddingsService: (active ? { activeVersion: active } : {}) as any,
        embeddingsRepo: {} as any,
        logger: new Logger('t'),
        label: 'save()',
        mode: 'save',
      });
      const similar = [{ id: 't1', title: 'T', content: 'old text', similarity: 0.9, owned: true }];
      return apply.decideNoop(
        'u1', 'tenant-1',
        { action: 'NOOP', targetMemoryId: 't1', confidence: 1, source: 'fallback' } as any,
        similar as any,
        'completely different text',
      );
    };

    it('v2 (0.85 < 0.9): strict identical check applies, different text is an ADD', async () => {
      expect((await run('v2')).kind).toBe('add');
    });

    it('v1 (0.97 > 0.9): the strict check does not apply, the NOOP stands', async () => {
      const r = await run('v1');
      expect(r.kind).toBe('noop');
    });

    it('no accessor (older seam) behaves as v1', async () => {
      expect((await run(undefined)).kind).toBe('noop');
    });
  });
});
