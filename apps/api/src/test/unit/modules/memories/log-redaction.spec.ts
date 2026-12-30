/**
 * ALY-36.10 (AC-32, NFR-02): no memory path logs or throws memory content,
 * prompts, raw model output or tokens.
 *
 * Every upstream dependency throws an error whose message AND body contain a
 * distinctive memory text, a prompt fragment and a fake token. Every Nest
 * Logger call and the error that propagates are captured; none of the
 * distinctive strings may appear in either.
 */
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service';
import { RelocationService } from '../../../../modules/memories/relocation.service';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository';
import { RelationClassifierService } from '../../../../modules/memories/relation-classifier.service';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service';
import { SectorClassifierService } from '../../../../modules/memories/sector-classifier.service';
import { MemoriesService } from '../../../../modules/memories/memories.service';
import { PrismaService } from '../../../../database/prisma.service';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository';
import { EMBEDDING_PORT, EmbeddingError } from '../../../../modules/llm/ports/embedding.port';
import { LLM_PORT, LlmError } from '../../../../modules/llm/ports/llm.port';
import { createFakeEmbeddingPort, createFakeLlmPort, llmResultFromText } from '../../../mocks';
import { RerankerService } from '../../../../modules/memories/retrieval/reranker.service';

const SECRET_MEMORY = 'SECRET-MEMORY-TEXT-ZEPHYR-42';
const PROMPT_FRAGMENT = 'PROMPT-FRAGMENT-You are a memory conflict resolver';
const FAKE_TOKEN = 'sk-FAKE-TOKEN-abcdef0123456789';
const FORBIDDEN = [SECRET_MEMORY, PROMPT_FRAGMENT, FAKE_TOKEN];

const mockCohereRerank = jest.fn();
jest.mock('cohere-ai', () => ({
  CohereClient: jest.fn().mockImplementation(() => ({ rerank: mockCohereRerank })),
}));

// ALY-37.3 (AC-20): the real services run against port fakes; the failures a
// provider SDK would raise are injected as rejections of the port call.
const llmPort = createFakeLlmPort();
const embeddingPort = createFakeEmbeddingPort();

/** The adapter's view of a raw model text (parsed data or InvalidOutput). */
const modelText = (text: string) => async () => llmResultFromText(text);

/** An upstream failure shaped like the Gemini SDK's: status + a body quoting the request. */
function hostileUpstreamError(status = 500): Error {
  const body = `{"error":{"message":"bad request for content=${SECRET_MEMORY} prompt=${PROMPT_FRAGMENT}","key":"${FAKE_TOKEN}"}}`;
  return Object.assign(
    new Error(`[GoogleGenerativeAI Error]: ${body}`),
    { status, statusText: SECRET_MEMORY, errorDetails: [{ detail: body }], response: { body } },
  );
}

const LOG_METHODS = ['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const;

function captureLogs() {
  const lines: string[] = [];
  const spies = LOG_METHODS.map((m) =>
    jest.spyOn(Logger.prototype, m).mockImplementation(((...args: unknown[]) => {
      lines.push(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(' '));
    }) as never),
  );
  return {
    lines,
    restore: () => spies.forEach((s) => s.mockRestore()),
  };
}

function errorText(e: unknown): string {
  if (e instanceof Error) {
    return `${e.name} ${e.message} ${e.stack ?? ''} ${JSON.stringify(e, Object.getOwnPropertyNames(e))}`;
  }
  return String(e);
}

function expectClean(text: string) {
  for (const f of FORBIDDEN) {
    expect(text).not.toContain(f);
  }
}

describe('log redaction (AC-32)', () => {
  let logs: ReturnType<typeof captureLogs>;

  beforeEach(() => {
    jest.clearAllMocks();
    llmPort.generateJson.mockReset();
    embeddingPort.embedDocument.mockReset();
    embeddingPort.embedQuery.mockReset();
    embeddingPort.embedDocuments.mockReset();
    logs = captureLogs();
  });

  afterEach(() => {
    logs.restore();
  });

  describe('Gemini callers', () => {
    it('sector classifier: a content-bearing STRING confidence reaches the log path and is not logged', async () => {
      const service = new SectorClassifierService(llmPort as any);
      llmPort.generateJson.mockImplementationOnce(
        modelText(JSON.stringify({ sector: 'decisions', confidence: `${SECRET_MEMORY} ${FAKE_TOKEN}` })),
      );
      const out = await service.classifySector({ title: 't', content: 'c', tags: [] });
      expect(out.source).toBe('fallback');
      const all = logs.lines.join('\n');
      expect(all).toContain('sector confidence invalid');
      expectClean(all);
    });

    it.each([500, 429])('conflict resolver: an upstream error (status %s) is neither logged nor thrown with content', async (status) => {
      llmPort.generateJson.mockRejectedValue(hostileUpstreamError(status));
      const service = new ConflictResolverService(llmPort as any);

      const result = await service.resolve({
        newTitle: 'T',
        newContent: SECRET_MEMORY,
        similar: [{ id: 'a', title: 'A', content: SECRET_MEMORY, similarity: 0.8 }],
      });

      expect(result.source).toBe('fallback');
      expect(llmPort.generateJson).toHaveBeenCalled();
      expect(logs.lines.length).toBeGreaterThan(0);
      expectClean(logs.lines.join('\n'));
      expectClean(JSON.stringify(result));
      expect(logs.lines.join('\n')).toContain(`status=${status}`);
    });

    it('conflict resolver: a normalised LlmError logs its closed kind and status, nothing else', async () => {
      llmPort.generateJson.mockRejectedValue(new LlmError('RateLimited', { httpStatus: 429, retryAfterMs: 2000 }));
      const service = new ConflictResolverService(llmPort as any);

      const result = await service.resolve({
        newTitle: 'T',
        newContent: SECRET_MEMORY,
        similar: [{ id: 'a', title: 'A', content: SECRET_MEMORY, similarity: 0.8 }],
      });

      expect(result.source).toBe('fallback');
      const all = logs.lines.join('\n');
      expect(all).toContain('LlmError kind=RateLimited status=429');
      expectClean(all);
    });

    it('conflict resolver: unparseable and invalid model output are not logged', async () => {
      const service = new ConflictResolverService(llmPort as any);
      for (const text of [
        `not json ${SECRET_MEMORY} ${FAKE_TOKEN}`,
        `{ broken ${SECRET_MEMORY}`,
        JSON.stringify({ action: 'UPDATE', targetMemoryId: 'a', confidence: 0.9, addendum: SECRET_MEMORY, reason: FAKE_TOKEN }),
        JSON.stringify({ action: SECRET_MEMORY, confidence: 0.9 }),
      ]) {
        llmPort.generateJson.mockImplementationOnce(modelText(text));
        await service.resolve({
          newTitle: 'T',
          newContent: 'c',
          similar: [{ id: 'a', title: 'A', content: 'x', similarity: 0.8 }],
        });
      }
      expectClean(logs.lines.join('\n'));
    });

    it('relation classifier: an upstream error falls back to embedding edges and is neither logged nor thrown with content', async () => {
      llmPort.generateJson.mockRejectedValue(hostileUpstreamError());
      const relationsRepo = { createMany: jest.fn(async (_a: string, _t: string, i: unknown[]) => i.length), findOutgoing: jest.fn() };
      const service = new RelationClassifierService(
        { $transaction: jest.fn() } as any,
        { invalidate: jest.fn() } as any,
        relationsRepo as any,
        llmPort as any,
      );

      let thrown: unknown;
      try {
        await service.classifyAndLink({
          userId: 'u', tenantId: 'tenant-1',
          newMemoryId: 'new',
          newTitle: SECRET_MEMORY,
          newContent: SECRET_MEMORY,
          similar: [{ id: 'a', title: SECRET_MEMORY, content: SECRET_MEMORY, similarity: 0.8 }],
        });
      } catch (e) {
        thrown = e;
      }

      expect(thrown).toBeUndefined();
      expect(relationsRepo.createMany).toHaveBeenCalled();
      expectClean(logs.lines.join('\n'));
    });

    it('relation classifier: invalid model output logs only the reason enum', async () => {
      llmPort.generateJson.mockImplementation(
        modelText(JSON.stringify([{ targetMemoryId: SECRET_MEMORY, relationType: FAKE_TOKEN, confidence: 0.9, reason: PROMPT_FRAGMENT }])),
      );
      const service = new RelationClassifierService(
        { $transaction: jest.fn() } as any,
        { invalidate: jest.fn() } as any,
        { createMany: jest.fn(async (_a: string, _t: string, i: unknown[]) => i.length), findOutgoing: jest.fn() } as any,
        llmPort as any,
      );
      await service.classifyAndLink({
        userId: 'u', tenantId: 'tenant-1',
        newMemoryId: 'new',
        newTitle: 't',
        newContent: 'c',
        similar: [{ id: 'a', title: 'A', content: 'x', similarity: 0.8 }],
      });
      const all = logs.lines.join('\n');
      expectClean(all);
      expect(all).toMatch(/reason=(invalid_output|not_in_candidates)/);
    });

    it('sector classifier: upstream error, unparseable output, out-of-taxonomy sector and bad confidence are not logged', async () => {
      const service = new SectorClassifierService(llmPort as any);
      llmPort.generateJson.mockRejectedValueOnce(hostileUpstreamError());
      llmPort.generateJson.mockImplementationOnce(modelText(`no json ${SECRET_MEMORY} ${FAKE_TOKEN}`));
      llmPort.generateJson.mockImplementationOnce(modelText(`{ "sector": ${SECRET_MEMORY} `));
      llmPort.generateJson.mockImplementationOnce(modelText(JSON.stringify({ sector: SECRET_MEMORY, confidence: 0.9 })));
      llmPort.generateJson.mockImplementationOnce(modelText(JSON.stringify({ sector: 'decisions', confidence: FAKE_TOKEN })));
      llmPort.generateJson.mockImplementationOnce(modelText(JSON.stringify([SECRET_MEMORY])));

      for (let i = 0; i < 6; i++) {
        const out = await service.classifySector({ title: SECRET_MEMORY, content: SECRET_MEMORY, tags: [] });
        expect(out.source).toBe('fallback');
      }
      expect(logs.lines.length).toBeGreaterThan(0);
      expectClean(logs.lines.join('\n'));
    });
  });

  describe('RerankerService (Cohere)', () => {
    afterEach(() => {
      delete process.env.COHERE_API_KEY;
    });

    it('a failing rerank call logs only class/status, never the query, memory text or token', async () => {
      process.env.COHERE_API_KEY = 'cohere-test';
      mockCohereRerank.mockRejectedValue(hostileUpstreamError(502));
      const service = new RerankerService();

      const result = await service.rerank(
        `QUERY-${SECRET_MEMORY}`,
        [
          { id: 'a', text: SECRET_MEMORY },
          { id: 'b', text: 'b' },
        ],
        1,
      );

      expect(result.source).toBe('fallback');
      expect(mockCohereRerank).toHaveBeenCalled();
      const all = logs.lines.join('\n');
      expectClean(all);
      expectClean(JSON.stringify(result));
      expect(all).toContain('status=502');
    });
  });

  describe('EmbeddingsService', () => {
    async function build() {
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          EmbeddingsService,
          { provide: EmbeddingsRepository, useValue: {} },
          { provide: EMBEDDING_PORT, useValue: embeddingPort },
        ],
      }).compile();
      const s = module.get(EmbeddingsService);
      return s;
    }

    it('generateEmbedding: the log line and the propagated error carry no content', async () => {
      embeddingPort.embedDocument.mockRejectedValue(hostileUpstreamError(503));
      const s = await build();

      const thrown = await s.generateEmbedding(SECRET_MEMORY).then(
        () => undefined,
        (e) => e,
      );

      expect(thrown).toBeInstanceOf(Error);
      expectClean(errorText(thrown));
      expect((thrown as { status?: number }).status).toBe(503);
      expect((thrown as { cause?: unknown }).cause).toBeUndefined();
      expectClean(logs.lines.join('\n'));
      expect(logs.lines.join('\n')).toContain('status=503');
    });

    it('batchGenerateEmbeddings: the log line and the propagated error carry no content', async () => {
      embeddingPort.embedDocuments.mockRejectedValue(hostileUpstreamError());
      const s = await build();

      const thrown = await s.batchGenerateEmbeddings([SECRET_MEMORY, 'b']).then(
        () => undefined,
        (e) => e,
      );

      expect(thrown).toBeInstanceOf(Error);
      expectClean(errorText(thrown));
      expectClean(logs.lines.join('\n'));
    });
  });

  describe('SmartMemoryService catch blocks', () => {
    const ctx = { userId: 'user-1', activeTeamId: 'team-1', tenantId: 'tenant-1', teamIds: ['team-1'] };
    const boom = () => hostileUpstreamError();

    async function build(over: {
      resolver?: unknown;
      classifier?: unknown;
      sector?: unknown;
      skills?: unknown;
      embeddings?: unknown;
      embeddingsRepo?: unknown;
      memoriesRepo?: Record<string, unknown>;
      prisma?: unknown;
    } = {}) {
      const memoriesRepo = {
        createUnlessExactDuplicate: jest.fn().mockResolvedValue({
          memory: { id: 'mem-new', title: 'T', tags: [], created_at: new Date(), updated_at: new Date() },
          deduplicated: false,
        }),
        getOwned: jest.fn().mockResolvedValue({ id: 'a', title: 'A', content: 'x', tags: [], sector: 'knowledge', scope: 'personal' }),
        findManyByIdsScoped: jest.fn().mockResolvedValue([]),
        updateAggregatedLocked: jest.fn(),
        invalidate: jest.fn().mockResolvedValue(1),
        incrementAccessForMany: jest.fn().mockResolvedValue({ count: 0 }),
        list: jest.fn().mockResolvedValue([]),
        ...over.memoriesRepo,
      };
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          SmartMemoryService,
          { provide: ConflictResolverService, useValue: over.resolver ?? { resolve: jest.fn().mockResolvedValue({ action: 'ADD', confidence: 1, source: 'fallback' }) } },
          { provide: RelationClassifierService, useValue: over.classifier ?? { classifyAndLink: jest.fn().mockResolvedValue([]) } },
          { provide: SectorClassifierService, useValue: over.sector ?? { classifySector: jest.fn().mockResolvedValue({ sector: 'knowledge', confidence: 0, source: 'fallback' }) } },
          { provide: MemorySkillLinkService, useValue: over.skills ?? { autoLinkSkills: jest.fn().mockResolvedValue(0) } },
          { provide: MemoriesRepository, useValue: memoriesRepo },
          { provide: MemoryRelationsRepository, useValue: { createMany: jest.fn().mockResolvedValue(1), findNeighborsForMemories: jest.fn().mockResolvedValue([]) } },
          { provide: PrismaService, useValue: over.prisma ?? { $transaction: jest.fn(async (cb: any) => cb({})) } },
          {
            provide: EmbeddingsService,
            useValue: over.embeddings ?? {
              generateDocumentEmbedding: jest.fn().mockResolvedValue([0.1]),
              formatEmbeddingForPg: jest.fn().mockReturnValue('[0.1]'),
            },
          },
          {
            provide: EmbeddingsRepository,
            useValue: over.embeddingsRepo ?? {
              searchSimilarMemories: jest.fn().mockResolvedValue([{ id: 'a', title: 'A', content: 'x', similarity: 0.8, scope: 'personal' }]),
              updateMemoryEmbedding: jest.fn().mockResolvedValue(undefined),
              searchMemoriesLight: jest.fn().mockResolvedValue([]),
              searchMemoriesFts: jest.fn().mockResolvedValue([]),
            },
          },
          { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
          { provide: RerankerService, useValue: { rerank: jest.fn() } },
        ],
      }).compile();
      return module.get(SmartMemoryService);
    }
    const dto = { title: 'T', content: SECRET_MEMORY, tags: [], sector: 'knowledge' } as any;

    it('save(): resolver, sector classifier, relation classifier and skill-link failures', async () => {
      const service = await build({
        resolver: { resolve: jest.fn().mockRejectedValue(boom()) },
        classifier: { classifyAndLink: jest.fn().mockRejectedValue(boom()) },
        sector: { classifySector: jest.fn().mockRejectedValue(boom()) },
        skills: { autoLinkSkills: jest.fn().mockRejectedValue(boom()) },
      });

      const result = await service.save(ctx, { ...dto, sector: undefined });

      expect(result.action).toBe('created');
      expect(logs.lines.length).toBeGreaterThanOrEqual(4);
      expectClean(logs.lines.join('\n'));
      expectClean(JSON.stringify(result));
    });

    it('save(): a failed SUPERSEDE persistence and a failed ownership lookup', async () => {
      const service = await build({
        resolver: { resolve: jest.fn().mockResolvedValue({ action: 'SUPERSEDE', targetMemoryId: 'a', confidence: 0.9, source: 'llm', reason: SECRET_MEMORY }) },
        prisma: { $transaction: jest.fn().mockRejectedValue(boom()) },
        embeddingsRepo: {
          searchSimilarMemories: jest.fn().mockResolvedValue([{ id: 'a', title: 'A', content: 'x', similarity: 0.8, scope: 'team' }]),
          updateMemoryEmbedding: jest.fn().mockResolvedValue(undefined),
        },
        memoriesRepo: { findManyByIdsScoped: jest.fn().mockRejectedValue(boom()) },
      });

      const result = await service.save(ctx, dto);

      expect(result.action).toBe('created');
      expectClean(logs.lines.join('\n'));
      expectClean(JSON.stringify(result));
    });

    it('save(): an UPDATE whose merge embedding fails (503, nothing written) and whose model reason carries content', async () => {
      const embeddings = {
        generateDocumentEmbedding: jest
          .fn()
          .mockResolvedValueOnce([0.1])
          .mockRejectedValue(boom()),
        formatEmbeddingForPg: jest.fn().mockReturnValue('[0.1]'),
      };
      const lockedWrite = jest.fn();
      const service = await build({
        embeddings,
        resolver: { resolve: jest.fn().mockResolvedValue({ action: 'UPDATE', targetMemoryId: 'a', confidence: 0.9, source: 'llm', reason: SECRET_MEMORY }) },
        skills: { autoLinkSkills: jest.fn().mockRejectedValue(boom()) },
        memoriesRepo: {
          // ALY-36.11: the merge is embedded BEFORE the lock, so a provider failure is the 503 and
          // the locked write never runs.
          getOwned: jest.fn().mockResolvedValue({ id: 'a', title: 'A', content: 'old', tags: [], invalidated_at: null }),
          updateAggregatedLocked: lockedWrite,
        },
      });

      const thrown = await service.save(ctx, dto).then(
        () => undefined,
        (e: unknown) => e,
      );

      expect(thrown).toBeInstanceOf(ServiceUnavailableException);
      expect(lockedWrite).not.toHaveBeenCalled();
      expectClean(logs.lines.join('\n'));
      expectClean(JSON.stringify((thrown as ServiceUnavailableException).getResponse()));
    });

    it('save(): an UPDATE whose skill link fails, and whose model reason carries content', async () => {
      const embeddings = {
        generateDocumentEmbedding: jest.fn().mockResolvedValue([0.1]),
        formatEmbeddingForPg: jest.fn().mockReturnValue('[0.1]'),
      };
      const service = await build({
        embeddings,
        resolver: { resolve: jest.fn().mockResolvedValue({ action: 'UPDATE', targetMemoryId: 'a', confidence: 0.9, source: 'llm', reason: SECRET_MEMORY }) },
        skills: { autoLinkSkills: jest.fn().mockRejectedValue(boom()) },
        memoriesRepo: {
          getOwned: jest.fn().mockResolvedValue({ id: 'a', title: 'A', content: 'old', tags: [], invalidated_at: null }),
          updateAggregatedLocked: jest.fn(async (_u: string, _t: string, _id: string, compute: any) => {
            const row = { id: 'a', title: 'A', content: 'old', tags: [], sector: 'knowledge', scope: 'personal', created_at: new Date() };
            const out = compute(row);
            return { kind: 'updated', row, updated: { title: 'A', content: out.content, tags: [], updated_at: new Date(), vectorWritten: true } };
          }),
        },
      });

      const result = await service.save(ctx, dto);

      expect(result.action).toBe('updated');
      expectClean(logs.lines.join('\n'));
      expectClean(JSON.stringify(result));
    });

    it('save(): a real EmbeddingsService failure rejects without content in the error or logs', async () => {
      embeddingPort.embedDocument.mockRejectedValue(hostileUpstreamError());
      const embeddingsModule = await Test.createTestingModule({
        providers: [EmbeddingsService, { provide: EmbeddingsRepository, useValue: {} }, { provide: EMBEDDING_PORT, useValue: embeddingPort }],
      }).compile();
      const real = embeddingsModule.get(EmbeddingsService);
      const service = await build({ embeddings: real });

      const thrown = await service.save(ctx, dto).then(
        () => undefined,
        (e) => e,
      );

      expect(thrown).toBeInstanceOf(Error);
      expectClean(errorText(thrown));
      expectClean(logs.lines.join('\n'));
    });

    it('search(): vector failure, text fallback, FTS and graph stream failures and a failed reinforce', async () => {
      const service = await build({
        embeddings: {
          generateDocumentEmbedding: jest.fn().mockRejectedValue(boom()),
          formatEmbeddingForPg: jest.fn(),
        },
      });
      await service.search(ctx, { query: SECRET_MEMORY } as any);
      expectClean(logs.lines.join('\n'));
      expect(logs.lines.length).toBeGreaterThan(0);
    });

    it('search(): reinforce failure', async () => {
      const service = await build({
        embeddingsRepo: {
          searchMemoriesLight: jest.fn().mockResolvedValue([
            { id: 'm1', title: 'T', tags: [], priority_score: 0.5, similarity: 0.9, sector: 'knowledge', scope: 'personal', created_at: new Date(), updated_at: new Date() },
          ]),
          searchMemoriesFts: jest.fn().mockResolvedValue([]),
        },
        memoriesRepo: {
          findManyByIdsScoped: jest.fn(async (ids: string[], userId: string) => ids.map((id) => ({ id, user_id: userId }))),
          incrementAccessForMany: jest.fn().mockRejectedValue(boom()),
        },
      });
      await service.search(ctx, { query: 'q' } as any);
      expectClean(logs.lines.join('\n'));
    });
  });

  describe('RelocationService catch blocks', () => {
    const ctx = { userId: 'user-1', activeTeamId: 'team-1', tenantId: 'tenant-1', teamIds: ['team-1'] };
    const boom = () => hostileUpstreamError();

    async function build(opts: {
      resolution: Record<string, unknown>;
      embeddingsFailAfterFirst?: boolean;
      prismaTx?: jest.Mock;
      relationsRepo?: unknown;
      userUpdate?: jest.Mock;
      lockedKind?: 'updated';
    }) {
      const memoriesRepo = {
        getOwned: jest.fn(async (_u: string, _t: string, id: string) =>
          id === 'mem-1'
            ? { id: 'mem-1', title: 'T', content: SECRET_MEMORY, tags: [], scope: 'personal' }
            : { id, tags: [] },
        ),
        findManyByIdsScoped: jest.fn().mockRejectedValue(boom()),
        relocateToTeam: jest.fn().mockResolvedValue({ id: 'mem-1' }),
        invalidate: jest.fn().mockResolvedValue(1),
        updateAggregatedLocked: jest.fn(async (_u: string, _t: string, _id: string, compute: any) => {
          const row = { id: 'team-mem', title: 'A', content: 'old', tags: [] };
          const out = compute(row);
          return { kind: 'updated', row, updated: { title: 'A', content: out.content, tags: [], updated_at: new Date() } };
        }),
      };
      const embeddingsService = {
        generateDocumentEmbedding: opts.embeddingsFailAfterFirst
          ? jest.fn().mockResolvedValueOnce([0.1]).mockRejectedValue(boom())
          : jest.fn().mockResolvedValue([0.1]),
        formatEmbeddingForPg: jest.fn().mockReturnValue('[0.1]'),
      };
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          RelocationService,
          { provide: PrismaService, useValue: { $transaction: opts.prismaTx ?? jest.fn(async (cb: any) => cb({})), user: { update: opts.userUpdate ?? jest.fn().mockResolvedValue({}) } } },
          { provide: MemoriesRepository, useValue: memoriesRepo },
          { provide: MemoryRelationsRepository, useValue: opts.relationsRepo ?? { createMany: jest.fn().mockResolvedValue(1) } },
          { provide: EmbeddingsRepository, useValue: { searchSimilarInTeam: jest.fn().mockResolvedValue([{ id: 'team-mem', title: 'A', content: 'old', similarity: 0.9, scope: 'team' }]), updateMemoryEmbedding: jest.fn() } },
          { provide: EmbeddingsService, useValue: embeddingsService },
          { provide: SectorClassifierService, useValue: { classifySector: jest.fn() } },
          { provide: ConflictResolverService, useValue: { resolve: jest.fn().mockResolvedValue(opts.resolution) } },
          { provide: MemoriesService, useValue: { requireOwned: jest.fn().mockResolvedValue({}) } },
        ],
      }).compile();
      return module.get(RelocationService);
    }

    const item = [{ memoryId: 'mem-1', sector: 'decisions' } as any];

    it('resolver failure path is covered by the real resolver; here the lookup, link, marker and invalidation catches', async () => {
      const service = await build({
        resolution: { action: 'NOOP', targetMemoryId: 'team-mem', confidence: 0.9, source: 'llm', reason: SECRET_MEMORY },
        prismaTx: jest.fn().mockRejectedValue(boom()),
        userUpdate: jest.fn().mockRejectedValue(boom()),
      });
      const results = await service.applyRelocations(ctx, item);
      expectClean(logs.lines.join('\n'));
      expectClean(JSON.stringify(results));
      expect(logs.lines.length).toBeGreaterThan(0);
    });

    it('SUPERSEDE persistence failure', async () => {
      const service = await build({
        resolution: { action: 'SUPERSEDE', targetMemoryId: 'team-mem', confidence: 0.9, source: 'llm', reason: SECRET_MEMORY },
        prismaTx: jest.fn().mockRejectedValue(boom()),
      });
      const results = await service.applyRelocations(ctx, item);
      expectClean(logs.lines.join('\n'));
      expectClean(JSON.stringify(results));
    });

    it('UPDATE: re-embed failure after the merge and a model reason carrying content', async () => {
      const service = await build({
        resolution: { action: 'UPDATE', targetMemoryId: 'team-mem', confidence: 0.9, source: 'llm', reason: SECRET_MEMORY },
        embeddingsFailAfterFirst: true,
      });
      const results = await service.applyRelocations(ctx, item);
      expect(results[0].action).toBe('merged');
      expectClean(logs.lines.join('\n'));
      expectClean(JSON.stringify(results));
    });

    it('linking failure toward a teammate target', async () => {
      const service = await build({
        resolution: { action: 'UPDATE', targetMemoryId: 'team-mem', confidence: 0.9, source: 'llm' },
        relationsRepo: { createMany: jest.fn().mockRejectedValue(boom()) },
      });
      // A target the caller does not own: updateAggregatedLocked -> not_found -> ADD + link.
      (service as any).memoriesRepo.updateAggregatedLocked = jest.fn().mockResolvedValue({ kind: 'not_found' });
      await service.applyRelocations(ctx, item);
      expectClean(logs.lines.join('\n'));
    });

    it('a resolver that throws inside relocation degrades to ADD without content in the log', async () => {
      const service = await build({ resolution: {} });
      (service as any).conflictResolver.resolve = jest.fn().mockRejectedValue(boom());
      const results = await service.applyRelocations(ctx, item);
      expect(results[0].action).toBe('relocated');
      expect(logs.lines.join('\n')).toContain('conflict resolver failed during relocation');
      expectClean(logs.lines.join('\n'));
    });
  });
});
