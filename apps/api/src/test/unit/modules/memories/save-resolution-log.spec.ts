/**
 * ALY-37.8 (AC-18, NFR-04, D-37): the `memory_save_resolution` log line.
 *
 * Per-step durations, tokens, cost, requested/served model and a closed reason
 * for EVERY outcome, tenant/team running cost, and nothing that is memory
 * content, a prompt or an upstream message. Time is a fake clock: every step's
 * duration is advanced explicitly by the collaborator that "takes" it.
 */
import { Logger, ServiceUnavailableException, HttpException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { SmartMemoryService } from '../../../../modules/memories/smart-memory.service';
import { MemorySkillLinkService } from '../../../../modules/memories/memory-skill-link.service.js';
import { MemoriesRepository } from '../../../../modules/memories/infrastructure/memories.repository';
import { MemoryRelationsRepository } from '../../../../modules/memories/infrastructure/memory-relations.repository';
import { RelationClassifierService } from '../../../../modules/memories/relation-classifier.service';
import { ConflictResolverService } from '../../../../modules/memories/conflict-resolver.service';
import { SectorClassifierService } from '../../../../modules/memories/sector-classifier.service';
import { PrismaService } from '../../../../database/prisma.service';
import { EmbeddingsService } from '../../../../modules/embeddings/embeddings.service';
import { EmbeddingsRepository } from '../../../../modules/embeddings/infrastructure/embeddings.repository';
import { MemoryAccessQueueService } from '../../../../modules/memories/memory-access-queue.service.js';
import { RerankerService } from '../../../../modules/memories/retrieval/reranker.service';
import { RateLimitedHttpException } from '../../../../modules/llm/infrastructure/rate-limiter.js';
import { LLM_PORT, LlmError } from '../../../../modules/llm/ports/llm.port';
import { MEMORY_SAVE_RESOLUTION_REASONS } from '../../../../modules/memories/domain/save-resolution-reasons';
import {
  COST_AGGREGATOR_MAX_ENTRIES,
  SaveCostAggregator,
  SaveTelemetryCollector,
  buildStep,
  buildTotals,
  errorClassOf,
  observeLlmCall,
} from '../../../../modules/memories/domain/save-resolution-telemetry';
import { createFakeLlmPort, llmResultFromText } from '../../../mocks';

const userId = 'user-1';
const TEAM = 'team-1';
const TENANT = 'tenant-1';
const ctx = { userId, activeTeamId: TEAM as string | null, tenantId: TENANT, teamIds: [TEAM] };
const SECRET = 'SECRET-MEMORY-TEXT-ZEPHYR-42';
const dto = {
  title: 'Title-Zephyr-Unique',
  content: `Content ${SECRET} about the deploy pipeline`,
  tags: ['tag-zephyr'],
};
const similar = [
  { id: 'mem-a', title: 'A', content: 'Alpha content', similarity: 0.85 },
  { id: 'mem-b', title: 'B', content: 'Beta content', similarity: 0.7 },
];
const START = Date.UTC(2026, 9, 10, 12, 0, 0);
const tick = (ms: number) => jest.advanceTimersByTime(ms);

/** Thrown values whose inspection itself throws (getters, Proxy) or that cannot be mutated. */
const hostileThrown = (): unknown[] => {
  const getter: Record<string, unknown> = {};
  for (const k of ['kind', 'name', 'status', 'code', 'message', 'meta', 'constructor']) {
    Object.defineProperty(getter, k, {
      get() {
        throw new Error('getter boom');
      },
    });
  }
  const trap = () => {
    throw new Error('proxy boom');
  };
  const proxy = new Proxy(
    {},
    { get: trap, has: trap, ownKeys: trap, getPrototypeOf: trap, getOwnPropertyDescriptor: trap },
  );
  return [getter, proxy, Object.freeze({ message: SECRET })];
};

const llmSample = (over: Record<string, unknown> = {}) => ({
  requestedModel: 'google/gemini-2.5-flash',
  servedModel: 'google/gemini-2.5-flash',
  servedProvider: 'google-vertex',
  usage: { inputTokens: 1200, outputTokens: 80, reasoningTokens: 0, totalTokens: 1280 },
  costUsd: 0.0004,
  finishReason: 'stop',
  ...over,
});
const decision = (over: Record<string, unknown> = {}) => ({
  action: 'ADD',
  targetId: null,
  confidence: 0.9,
  relations: [] as Array<{ candidateId: string; type: string }>,
  source: 'llm',
  ...over,
});

describe('save resolution telemetry (ALY-37.8)', () => {
  // ------------------------------------------------------------------ pure
  describe('domain builders', () => {
    it('buildStep keeps closed enums and safe ids and drops everything else', () => {
      const hostile = buildStep({
        step: 'resolver',
        durationMs: -5,
        outcome: 'degraded',
        errorClass: `RateLimited\n{"leak":"${SECRET}"}`,
        llm: {
          requestedModel: `gpt-4"\n${SECRET}`,
          servedModel: 'x'.repeat(200),
          servedProvider: { toString: () => SECRET },
          usage: {
            inputTokens: Number.NaN,
            outputTokens: -3,
            reasoningTokens: Infinity,
            totalTokens: `${SECRET}`,
          },
          costUsd: -1,
          finishReason: `stop\n${SECRET}`,
        },
      });
      expect(hostile).toEqual({
        step: 'resolver',
        durationMs: 0,
        outcome: 'degraded',
        errorClass: 'Unexpected',
        requestedModel: 'invalid',
        servedModel: 'invalid',
        servedProvider: 'invalid',
        tokens: { input: null, output: null, reasoning: null, total: null },
        costUsd: null,
        finishReason: 'other',
      });
      expect(JSON.stringify(hostile)).not.toContain(SECRET);
    });

    it('buildStep passes a clean sample through; numbers are integers, cost finite >= 0', () => {
      expect(
        buildStep({
          step: 'relations',
          durationMs: 12.9,
          outcome: 'ok',
          llm: llmSample({ usage: { inputTokens: 10.7, outputTokens: 3, totalTokens: 14 } }),
        }),
      ).toEqual({
        step: 'relations',
        durationMs: 12,
        outcome: 'ok',
        errorClass: null,
        requestedModel: 'google/gemini-2.5-flash',
        servedModel: 'google/gemini-2.5-flash',
        servedProvider: 'google-vertex',
        tokens: { input: 10, output: 3, reasoning: null, total: 14 },
        costUsd: 0.0004,
        finishReason: 'stop',
      });
    });

    it('errorClassOf maps LlmError/EmbeddingError kinds and HTTP statuses, never a message', () => {
      expect(errorClassOf(new LlmError('Timeout'))).toBe('Timeout');
      expect(errorClassOf(new LlmError('QuotaExceeded'))).toBe('QuotaExceeded');
      expect(errorClassOf(new ServiceUnavailableException(SECRET))).toBe('Unavailable');
      expect(errorClassOf(new HttpException(SECRET, 429))).toBe('RateLimited');
      expect(errorClassOf(new Error(SECRET))).toBe('Unexpected');
      expect(errorClassOf(SECRET)).toBe('Unexpected');
      expect(errorClassOf({ kind: SECRET, name: 'LlmError' })).toBe('Unexpected');
      for (const h of hostileThrown()) expect(() => errorClassOf(h)).not.toThrow();
      for (const h of hostileThrown()) expect(errorClassOf(h)).toBe('Unexpected');
      // only a real LlmError/EmbeddingError is trusted for its kind
      expect(errorClassOf({ kind: 'Timeout' })).toBe('Unexpected');
    });

    it('observeLlmCall: success reports every field and returns the SAME result', async () => {
      const result = {
        data: { a: 1 },
        usage: { inputTokens: 11, outputTokens: 7, reasoningTokens: 3, totalTokens: 21 },
        costUsd: 0.0123,
        requestedModel: 'req/model',
        servedModel: 'srv/model',
        servedProvider: 'prov',
        finishReason: 'length',
      };
      const samples: unknown[] = [];
      const out = await observeLlmCall((s) => samples.push(s), async () => result);
      expect(out).toBe(result);
      expect(samples).toEqual([
        {
          requestedModel: 'req/model',
          servedModel: 'srv/model',
          servedProvider: 'prov',
          usage: { inputTokens: 11, outputTokens: 7, reasoningTokens: 3, totalTokens: 21 },
          costUsd: 0.0123,
          finishReason: 'length',
        },
      ]);
    });

    it('observeLlmCall: failure reports the closed class and rethrows the SAME error object', async () => {
      const err = new LlmError('Timeout');
      const samples: unknown[] = [];
      await expect(
        observeLlmCall((s) => samples.push(s), async () => {
          throw err;
        }),
      ).rejects.toBe(err);
      expect(samples).toEqual([{ errorClass: 'Timeout' }]);
    });

    it('observeLlmCall: a throwing observer never changes the outcome; no observer is a plain call', async () => {
      const result = { usage: null };
      expect(await observeLlmCall(() => { throw new Error('observer'); }, async () => result)).toBe(result);
      expect(await observeLlmCall(undefined, async () => result)).toBe(result);
    });

    it('buildTotals sums the steps; a field no step reported stays null', () => {
      const steps = [
        buildStep({ step: 'embedding', durationMs: 40, outcome: 'ok', llm: { servedModel: 'e-1' } }),
        buildStep({ step: 'resolver', durationMs: 300, outcome: 'ok', llm: llmSample() }),
        buildStep({
          step: 'relations',
          durationMs: 150,
          outcome: 'ok',
          llm: llmSample({ usage: { inputTokens: 900, outputTokens: 40 }, costUsd: 0.0002 }),
        }),
      ];
      expect(buildTotals(steps, 527)).toEqual({
        durationMs: 527,
        inputTokens: 2100,
        outputTokens: 120,
        reasoningTokens: 0,
        costUsd: 0.0006,
      });
      expect(
        buildTotals([buildStep({ step: 'embedding', durationMs: 1, outcome: 'ok', llm: { servedModel: 'e' } })], 1),
      ).toEqual({ durationMs: 1, inputTokens: null, outputTokens: null, reasoningTokens: null, costUsd: null });
    });

    it('collector orders steps canonically and never throws on a broken clock', () => {
      let t = 0;
      const c = new SaveTelemetryCollector(() => t);
      const a = c.start();
      t = 5;
      c.record('write', a, { outcome: 'ok' });
      c.record('embedding', a, { outcome: 'ok' });
      expect(c.steps().map((s) => s.step)).toEqual(['embedding', 'write']);
      const broken = new SaveTelemetryCollector(() => {
        throw new Error('clock');
      });
      expect(() => broken.record('write', broken.start(), { outcome: 'ok' })).not.toThrow();
      expect(broken.steps()).toEqual([]);
    });
  });

  describe('SaveCostAggregator', () => {
    it('adds per tenant and per team and returns the running day totals', () => {
      let now = START;
      const agg = new SaveCostAggregator({ now: () => now });
      expect(agg.record({ tenantId: 't1', teamId: 'm1', costUsd: 0.5 })).toEqual({
        day: '2026-10-10',
        tenant: { id: 't1', dayUsd: 0.5 },
        team: { id: 'm1', dayUsd: 0.5 },
      });
      expect(agg.record({ tenantId: 't1', teamId: 'm2', costUsd: 0.25 })).toEqual({
        day: '2026-10-10',
        tenant: { id: 't1', dayUsd: 0.75 },
        team: { id: 'm2', dayUsd: 0.25 },
      });
      // a null cost adds nothing but still reports the running totals
      expect(agg.record({ tenantId: 't1', teamId: 'm1', costUsd: null })).toEqual({
        day: '2026-10-10',
        tenant: { id: 't1', dayUsd: 0.75 },
        team: { id: 'm1', dayUsd: 0.5 },
      });
      // no team: tenant only
      expect(agg.record({ tenantId: 't1', teamId: null, costUsd: 0.25 }).team).toBeNull();
      now += 1;
    });

    it('resets at the UTC day change', () => {
      let now = Date.UTC(2026, 9, 10, 23, 59, 59);
      const agg = new SaveCostAggregator({ now: () => now });
      agg.record({ tenantId: 't1', teamId: 'm1', costUsd: 1 });
      now = Date.UTC(2026, 9, 11, 0, 0, 0);
      expect(agg.record({ tenantId: 't1', teamId: 'm1', costUsd: 0.1 })).toEqual({
        day: '2026-10-11',
        tenant: { id: 't1', dayUsd: 0.1 },
        team: { id: 'm1', dayUsd: 0.1 },
      });
    });

    it('is bounded: the least recently used ids are evicted past the cap', () => {
      const agg = new SaveCostAggregator({ now: () => START, maxEntries: 3 });
      for (let i = 0; i < 10; i++) agg.record({ tenantId: `t${i}`, teamId: null, costUsd: 1 });
      expect(agg.size).toBe(3);
      expect(COST_AGGREGATOR_MAX_ENTRIES).toBeGreaterThan(0);
      // the oldest tenant restarted from zero
      expect(agg.record({ tenantId: 't0', teamId: null, costUsd: 0.5 }).tenant).toEqual({ id: 't0', dayUsd: 0.5 });
    });

    it('ignores non-finite/negative costs and unsafe ids', () => {
      const agg = new SaveCostAggregator({ now: () => START });
      const r = agg.record({ tenantId: `t"\n${SECRET}`, teamId: 'm1', costUsd: Number.NaN });
      expect(r.tenant).toBeNull();
      expect(r.team).toEqual({ id: 'm1', dayUsd: 0 });
      expect(agg.record({ tenantId: 't1', teamId: null, costUsd: -4 }).tenant).toEqual({ id: 't1', dayUsd: 0 });
      expect(agg.size).toBe(0);
    });
  });

  // --------------------------------------------------------------- service
  describe('SmartMemoryService log line', () => {
    let service: SmartMemoryService;
    let memoriesRepo: any;
    let classifier: { classifyAndLink: jest.Mock; linkDecided: jest.Mock };
    let resolver: { resolve: jest.Mock; decide: jest.Mock };
    let sectorClassifier: { classifySector: jest.Mock };
    let embeddingsRepo: any;
    let embeddingsService: any;
    let allLogs: string[];
    let spies: jest.SpyInstance[];

    async function build(opts: { merged?: boolean; candidates?: any[]; teamRows?: any[] } = {}) {
      const merged = opts.merged ?? false;
      memoriesRepo = {
        create: jest.fn().mockResolvedValue({ id: 'mem-new', title: dto.title, tags: dto.tags }),
        createUnlessExactDuplicate: jest.fn(async (u: string, data: any, _vector?: unknown, _teams?: unknown, opts?: any) => {
          tick(12);
          // ALY-342 AC-22, as the real one: a replacement is a step of the insert transaction, and undoes it when it fails.
          if (opts?.replace) {
            return (service as any).prisma.$transaction(async (tx: unknown) => {
              const replaced = (await memoriesRepo.invalidate(tx, u, data.tenant_id, opts.replace.targetId, 'mem-new')) === 1;
              const memory = await memoriesRepo.create(u, data);
              await opts.replace.afterInsert(tx, memory.id, replaced);
              return { memory, deduplicated: false };
            });
          }
          return { memory: await memoriesRepo.create(u, data), deduplicated: false };
        }),
        getOwned: jest.fn().mockResolvedValue(null),
        getOwnedEmbeddingState: jest.fn().mockResolvedValue(null),
        findManyByIdsScoped: jest.fn().mockImplementation(async (ids: string[], u: string) =>
          (opts.teamRows ?? ids.map((id) => ({ id, user_id: u, team_id: null }))).filter((r: any) => ids.includes(r.id)),
        ),
        invalidate: jest.fn().mockResolvedValue(1),
        updateAggregatedLocked: jest.fn(),
      };
      classifier = {
        classifyAndLink: jest.fn().mockResolvedValue([]),
        linkDecided: jest.fn().mockResolvedValue([]),
      };
      resolver = {
        resolve: jest.fn().mockResolvedValue({ action: 'ADD', confidence: 1, source: 'llm' }),
        decide: jest.fn().mockResolvedValue(decision()),
      };
      sectorClassifier = {
        classifySector: jest.fn().mockResolvedValue({ sector: 'knowledge', confidence: 0, source: 'fallback' }),
      };
      embeddingsRepo = {
        searchSimilarMemories: jest.fn(async () => {
          tick(25);
          return opts.candidates ?? similar;
        }),
        updateMemoryEmbedding: jest.fn(),
      };
      embeddingsService = {
        generateDocumentEmbedding: jest.fn().mockResolvedValue([0.1, 0.2, 0.3]),
        generateEmbedding: jest.fn(async () => {
          tick(40);
          return { embedding: [0.1, 0.2, 0.3], model: 'gemini-embedding-001', dimensions: 3 };
        }),
        formatEmbeddingForPg: jest.fn().mockReturnValue('[0.1,0.2,0.3]'),
      };
      const module = await Test.createTestingModule({
        providers: [
          SmartMemoryService,
          { provide: MemoriesRepository, useValue: memoriesRepo },
          { provide: MemoryRelationsRepository, useValue: { createMany: jest.fn().mockResolvedValue(1), findOutgoing: jest.fn() } },
          { provide: RelationClassifierService, useValue: classifier },
          { provide: ConflictResolverService, useValue: resolver },
          { provide: PrismaService, useValue: { $transaction: jest.fn(async (cb: any) => cb({ __tx: true })) } },
          { provide: SectorClassifierService, useValue: sectorClassifier },
          { provide: EmbeddingsService, useValue: embeddingsService },
          { provide: EmbeddingsRepository, useValue: embeddingsRepo },
          { provide: MemorySkillLinkService, useValue: { autoLinkSkills: jest.fn().mockResolvedValue(0) } },
          {
            provide: ConfigService,
            useValue: { get: jest.fn((k: string) => (k === 'MEMORY_SAVE_MERGED_DECISION' && merged ? 'true' : undefined)) },
          },
          { provide: RerankerService, useValue: { rerank: jest.fn() } },
          { provide: MemoryAccessQueueService, useValue: { record: jest.fn() } },
        ],
      }).compile();
      service = module.get(SmartMemoryService);
    }

    const resolutionLines = () => allLogs.filter((l) => l.includes('memory_save_resolution'));
    const line = (): any => {
      const lines = resolutionLines();
      expect(lines).toHaveLength(1);
      return JSON.parse(lines[0]);
    };
    const stepOf = (l: any, step: string) => l.steps.find((s: any) => s.step === step);

    beforeEach(() => {
      jest.useFakeTimers({ now: START });
      allLogs = [];
      spies = (['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const).map((m) =>
        jest.spyOn(Logger.prototype, m).mockImplementation(((...args: unknown[]) => {
          allLogs.push(args.map((a) => String(a)).join(' '));
        }) as never),
      );
    });
    afterEach(() => {
      spies.forEach((s) => s.mockRestore());
      jest.useRealTimers();
    });

    /** The sector call as a real classifier would report it (no clock advance of its own). */
    const sectorCalls = (sample: Record<string, unknown> | null = llmSample({ usage: { inputTokens: 50, outputTokens: 5, reasoningTokens: 0, totalTokens: 55 }, costUsd: null })) =>
      sectorClassifier.classifySector.mockImplementation(async (_i: unknown, o: any) => {
        if (sample) o.onCall?.(sample);
        return { sector: 'decisions', confidence: 0.9, source: 'llm' };
      });

    it('created, legacy path: per-step golden, totals and the tenant/team running cost', async () => {
      await build({ merged: false });
      sectorCalls();
      resolver.resolve.mockImplementation(async (_i: unknown, o: any) => {
        tick(300);
        o.onCall(llmSample());
        return { action: 'ADD', confidence: 0.9, source: 'llm' };
      });
      classifier.classifyAndLink.mockImplementation(async (_i: unknown, o: any) => {
        tick(150);
        o.onCall(llmSample({ usage: { inputTokens: 900, outputTokens: 40, totalTokens: 940 }, costUsd: 0.0002 }));
        return [];
      });

      const res = await service.save(ctx as any, dto as any);

      expect(res.action).toBe('created');
      const l = line();
      expect(l).toEqual({
        event: 'memory_save_resolution',
        action: 'created',
        topSimilarity: 0.85,
        resolver: { action: 'ADD', source: 'llm', confidence: 0.9 },
        sector: { value: 'decisions', source: 'llm', confidence: 0.9 },
        memoryId: 'mem-new',
        targetMemoryId: null,
        reason: 'resolved_add',
        steps: [
          { step: 'embedding', durationMs: 40, outcome: 'ok', errorClass: null, requestedModel: null, servedModel: 'gemini-embedding-001', servedProvider: null, tokens: { input: null, output: null, reasoning: null, total: null }, costUsd: null, finishReason: null },
          { step: 'candidate_search', durationMs: 25, outcome: 'ok', errorClass: null },
          // concurrent with the embedding: settles on the same fake clock
          { step: 'sector', durationMs: 40, outcome: 'ok', errorClass: null, requestedModel: 'google/gemini-2.5-flash', servedModel: 'google/gemini-2.5-flash', servedProvider: 'google-vertex', tokens: { input: 50, output: 5, reasoning: 0, total: 55 }, costUsd: null, finishReason: 'stop' },
          { step: 'resolver', durationMs: 300, outcome: 'ok', errorClass: null, requestedModel: 'google/gemini-2.5-flash', servedModel: 'google/gemini-2.5-flash', servedProvider: 'google-vertex', tokens: { input: 1200, output: 80, reasoning: 0, total: 1280 }, costUsd: 0.0004, finishReason: 'stop' },
          { step: 'relations', durationMs: 150, outcome: 'ok', errorClass: null, requestedModel: 'google/gemini-2.5-flash', servedModel: 'google/gemini-2.5-flash', servedProvider: 'google-vertex', tokens: { input: 900, output: 40, reasoning: null, total: 940 }, costUsd: 0.0002, finishReason: 'stop' },
          { step: 'twin_check', durationMs: 12, outcome: 'ok', errorClass: null },
        ],
        totals: { durationMs: 527, inputTokens: 2150, outputTokens: 125, reasoningTokens: 0, costUsd: 0.0006 },
        costAggregate: {
          day: '2026-10-10',
          tenant: { id: TENANT, dayUsd: 0.0006 },
          team: { id: TEAM, dayUsd: 0.0006 },
        },
      });
      expect(MEMORY_SAVE_RESOLUTION_REASONS as readonly string[]).toContain(l.reason);
    });

    it('merged path: ONE resolver step carries the merged call; relations step is the persistence', async () => {
      await build({ merged: true });
      sectorCalls(null);
      resolver.decide.mockImplementation(async (_i: unknown, o: any) => {
        tick(500);
        o.onCall(llmSample({ usage: { inputTokens: 2000, outputTokens: 120, reasoningTokens: 30, totalTokens: 2150 }, costUsd: 0.0009 }));
        return decision({ relations: [{ candidateId: 'mem-b', type: 'similar' }] });
      });
      classifier.linkDecided.mockResolvedValue([]);

      await service.save(ctx as any, dto as any);

      const l = line();
      expect(stepOf(l, 'resolver')).toEqual(
        expect.objectContaining({
          durationMs: 500,
          outcome: 'ok',
          tokens: { input: 2000, output: 120, reasoning: 30, total: 2150 },
          costUsd: 0.0009,
        }),
      );
      expect(classifier.classifyAndLink).not.toHaveBeenCalled();
      expect(stepOf(l, 'relations')).toEqual({ step: 'relations', durationMs: 0, outcome: 'ok', errorClass: null });
      expect(l.totals.costUsd).toBe(0.0009);
      // unchanged s1/37.6 fields
      expect(l).toMatchObject({ action: 'created', resolver: { action: 'ADD', source: 'llm', confidence: 0.9 } });
    });

    it('merged path falls back to the decision result fields when the resolver reports no sample', async () => {
      await build({ merged: true });
      sectorCalls(null);
      resolver.decide.mockResolvedValue(
        decision({
          usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
          costUsd: 0.001,
          requestedModel: 'a/b',
          servedModel: 'a/c',
          finishReason: 'stop',
        }),
      );
      await service.save(ctx as any, dto as any);
      expect(stepOf(line(), 'resolver')).toMatchObject({
        requestedModel: 'a/b',
        servedModel: 'a/c',
        tokens: { input: 7, output: 3, reasoning: null, total: 10 },
        costUsd: 0.001,
      });
    });

    it('direct Gemini adapter: tokens from usage, cost null', async () => {
      await build({ merged: false });
      sectorCalls(null);
      resolver.resolve.mockImplementation(async (_i: unknown, o: any) => {
        o.onCall(llmSample({ costUsd: null, servedProvider: null, usage: { inputTokens: 100, outputTokens: 10 } }));
        return { action: 'ADD', confidence: 1, source: 'llm' };
      });
      await service.save(ctx as any, dto as any);
      const l = line();
      expect(stepOf(l, 'resolver')).toMatchObject({ costUsd: null, servedProvider: null, tokens: { input: 100, output: 10, reasoning: null, total: null } });
      expect(l.totals.costUsd).toBeNull();
      // a null cost adds nothing to the aggregate
      expect(l.costAggregate.tenant).toEqual({ id: TENANT, dayUsd: 0 });
    });

    it('sector cache hit: outcome cache_hit and no model fields', async () => {
      await build({ merged: false });
      sectorClassifier.classifySector.mockImplementation(async (_i: unknown, o: any) => {
        o.onCall({ cacheHit: true });
        return { sector: 'decisions', confidence: 0.9, source: 'llm' };
      });
      await service.save(ctx as any, dto as any);
      expect(stepOf(line(), 'sector')).toEqual({ step: 'sector', durationMs: 40, outcome: 'cache_hit', errorClass: null });
    });

    it('no candidates: no resolver step, plain add reason', async () => {
      await build({ candidates: [] });
      const res = await service.save({ ...ctx, activeTeamId: null } as any, { ...dto, sector: 'knowledge' } as any);
      expect(res.action).toBe('created');
      const l = line();
      expect(l.steps.map((s: any) => s.step)).toEqual(['embedding', 'candidate_search', 'twin_check']);
      expect(l.reason).toBe('resolved_add');
      expect(l.costAggregate.team).toBeNull();
    });

    it('contained noop: reason contained_noop, no resolver step', async () => {
      await build({
        candidates: [{ id: 'mem-a', title: 'A', content: `Notes first. ${dto.content} and some more trailing words`, similarity: 0.9 }],
      });
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-a', tags: dto.tags, invalidated_at: null });
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('noop');
      const l = line();
      expect(l).toMatchObject({ action: 'noop', reason: 'contained_noop' });
      expect(l.steps.find((s: any) => s.step === 'resolver')).toBeUndefined();
    });

    it('a sector call still in flight when the save ends early is recorded as aborted (it may still be billed)', async () => {
      await build({
        candidates: [{ id: 'mem-a', title: 'A', content: `Notes first. ${dto.content} and some more trailing words`, similarity: 0.9 }],
      });
      sectorClassifier.classifySector.mockImplementation(() => new Promise(() => undefined));
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-a', tags: dto.tags, invalidated_at: null });
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('noop');
      expect(stepOf(line(), 'sector')).toMatchObject({ step: 'sector', outcome: 'aborted', errorClass: null });
      expect(stepOf(line(), 'sector')).not.toHaveProperty('costUsd');
    });

    it('a failing telemetry sink never loses the original line nor breaks the save', async () => {
      await build();
      (service as any).costAggregator = {
        record: () => {
          throw new Error('aggregator down');
        },
      };
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('created');
      const l = line();
      expect(l).toMatchObject({ event: 'memory_save_resolution', action: 'created', memoryId: 'mem-new' });
      expect(l.steps).toBeUndefined();
    });

    it('resolver NOOP: reason resolved_noop', async () => {
      await build({ merged: false });
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-a', title: 'A', content: 'Alpha content', tags: [] });
      resolver.resolve.mockResolvedValue({ action: 'NOOP', targetMemoryId: 'mem-a', confidence: 0.95, source: 'llm' });
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('noop');
      expect(line()).toMatchObject({ action: 'noop', reason: 'resolved_noop', targetMemoryId: 'mem-a' });
    });

    it('twin deduped at write: reason twin_deduped, twin_check step ok', async () => {
      await build({ merged: false });
      memoriesRepo.createUnlessExactDuplicate.mockImplementation(async () => {
        tick(9);
        return { memory: { id: 'mem-twin', title: dto.title }, deduplicated: true };
      });
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('noop');
      const l = line();
      expect(l).toMatchObject({ action: 'noop', dedupedAtWrite: true, reason: 'twin_deduped' });
      expect(stepOf(l, 'twin_check')).toEqual({ step: 'twin_check', durationMs: 9, outcome: 'ok', errorClass: null });
    });

    it('UPDATE applied: write step, reason resolved_update', async () => {
      await build({ merged: true });
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-a', title: 'A', content: 'Alpha content', tags: [] });
      memoriesRepo.updateAggregatedLocked.mockImplementation(async () => {
        tick(33);
        return {
          kind: 'updated',
          row: { title: 'A', sector: 'knowledge', scope: 'personal', created_at: new Date() },
          updated: { title: 'A', content: 'merged', tags: [], updated_at: new Date(), vectorWritten: true },
        };
      });
      resolver.decide.mockResolvedValue(decision({ action: 'UPDATE', targetId: 'mem-a', targetOwned: true }));
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('updated');
      const l = line();
      expect(l).toMatchObject({ action: 'updated', reason: 'resolved_update', targetMemoryId: 'mem-a' });
      expect(stepOf(l, 'write')).toMatchObject({ step: 'write', outcome: 'ok', durationMs: expect.any(Number) });
      expect(stepOf(l, 'write').durationMs).toBeGreaterThanOrEqual(33);
      expect(l.steps.find((s: any) => s.step === 'twin_check')).toBeUndefined();
    });

    it('UPDATE degraded to ADD: write step degraded, the s1 reason kept', async () => {
      await build({ merged: true });
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-a', title: 'A', content: 'Alpha content', tags: [] });
      memoriesRepo.updateAggregatedLocked.mockResolvedValue({ kind: 'lock_timeout' });
      resolver.decide.mockResolvedValue(decision({ action: 'UPDATE', targetId: 'mem-a', targetOwned: true }));
      await service.save(ctx as any, dto as any);
      const l = line();
      expect(l.reason).toBe('lock_timeout');
      expect(stepOf(l, 'write').outcome).toBe('degraded');
    });

    it('SUPERSEDE: write step and reason resolved_supersede', async () => {
      await build({ merged: true });
      resolver.decide.mockResolvedValue(decision({ action: 'SUPERSEDE', targetId: 'mem-a', targetOwned: true }));
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('superseded');
      const l = line();
      expect(l).toMatchObject({ action: 'superseded', reason: 'resolved_supersede' });
      expect(stepOf(l, 'write')).toMatchObject({ step: 'write', outcome: 'ok' });
    });

    it('degraded merged ADD keeps its distinct reason and marks the resolver step degraded with the error class', async () => {
      await build({ merged: true });
      resolver.decide.mockImplementation(async (_i: unknown, o: any) => {
        o.onCall({ errorClass: 'RateLimited' });
        return { ...decision({ confidence: 1, source: 'fallback' }), degradeReason: 'merged_llm_rate_limited' };
      });
      await service.save(ctx as any, dto as any);
      const l = line();
      expect(l.reason).toBe('merged_llm_rate_limited');
      expect(stepOf(l, 'resolver')).toMatchObject({ outcome: 'degraded', errorClass: 'RateLimited' });
      // the relations the degrade dropped are visible as skipped (D-38)
      expect(stepOf(l, 'relations').outcome).toBe('skipped');
    });

    it('deadline already passed: resolver, sector and relations are recorded as skipped', async () => {
      await build({ merged: true });
      const res = await service.save({ ...ctx, requestStartedAt: Date.now() - 25000 } as any, dto as any);
      expect(res.action).toBe('created');
      const l = line();
      expect(l.reason).toBe('deadline_exceeded');
      for (const s of ['resolver', 'sector', 'relations']) {
        expect(stepOf(l, s)).toEqual({ step: s, durationMs: 0, outcome: 'skipped', errorClass: null });
      }
      expect(resolver.decide).not.toHaveBeenCalled();
      expect(stepOf(l, 'twin_check').outcome).toBe('ok');
    });

    it('deadline fires during the resolver: failed step with DeadlineExceeded, duration up to the deadline', async () => {
      await build({ merged: true });
      resolver.decide.mockImplementation(() => new Promise(() => undefined));
      const saving = service.save(ctx as any, dto as any);
      await jest.advanceTimersByTimeAsync(20000);
      const res = await saving;
      expect(res.action).toBe('created');
      const l = line();
      expect(l.reason).toBe('deadline_exceeded');
      expect(stepOf(l, 'resolver')).toMatchObject({ outcome: 'failed', errorClass: 'DeadlineExceeded' });
      expect(stepOf(l, 'resolver').durationMs).toBeGreaterThanOrEqual(19000);
    });

    it('deadline cuts a sector call that never answered: aborted, not skipped', async () => {
      await build({ merged: true });
      sectorClassifier.classifySector.mockImplementation(() => new Promise(() => undefined));
      resolver.decide.mockImplementation(() => new Promise(() => undefined));
      const saving = service.save(ctx as any, dto as any);
      await jest.advanceTimersByTimeAsync(20000);
      await saving;
      expect(stepOf(line(), 'sector')).toMatchObject({ outcome: 'aborted', errorClass: null });
    });

    // ------------------------------------------------------------- failures
    it('embedding 503: one failed line with the closed reason and error class, error untouched', async () => {
      await build();
      embeddingsService.generateEmbedding.mockRejectedValue(new Error(`bad ${SECRET}`));
      const thrown = await service.save(ctx as any, dto as any).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(ServiceUnavailableException);
      const l = line();
      expect(l).toMatchObject({ action: 'failed', reason: 'embedding_failed', errorClass: 'Unavailable', memoryId: null });
      expect(stepOf(l, 'embedding')).toMatchObject({ outcome: 'failed', errorClass: 'Unavailable' });
      // nothing after the embedding ran
      expect(l.steps.map((s: any) => s.step)).not.toEqual(expect.arrayContaining(['candidate_search']));
      expect(allLogs.join('\n')).not.toContain(SECRET);
    });

    it('embedding 429: reason embedding_rate_limited', async () => {
      await build();
      embeddingsService.generateEmbedding.mockRejectedValue(new RateLimitedHttpException(7));
      const thrown = await service.save(ctx as any, dto as any).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(RateLimitedHttpException);
      expect(line()).toMatchObject({ action: 'failed', reason: 'embedding_rate_limited', errorClass: 'RateLimited' });
    });

    it('twin lock timeout (SAVE_BUSY): one failed line, reason twin_lock_timeout', async () => {
      await build();
      memoriesRepo.createUnlessExactDuplicate.mockRejectedValue(Object.assign(new Error(`lock ${SECRET}`), { code: '55P03' }));
      const thrown = await service.save(ctx as any, dto as any).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(ServiceUnavailableException);
      const l = line();
      expect(l).toMatchObject({ action: 'failed', reason: 'twin_lock_timeout', errorClass: 'LockTimeout' });
      expect(stepOf(l, 'twin_check')).toMatchObject({ outcome: 'failed', errorClass: 'LockTimeout' });
      expect(allLogs.join('\n')).not.toContain(SECRET);
    });

    it('an unexpected failure is one failed line with the fixed reason, never the message', async () => {
      await build();
      embeddingsRepo.searchSimilarMemories.mockRejectedValue(new Error(`db ${SECRET}`));
      await expect(service.save(ctx as any, dto as any)).rejects.toThrow();
      const l = line();
      expect(l).toMatchObject({ action: 'failed', reason: 'save_unexpected_error', errorClass: 'Unexpected' });
      expect(JSON.stringify(l)).not.toContain(SECRET);
    });


    // ---------------------------------------------------- hostile throwables
    describe.each([
      ['candidate search', () => embeddingsRepo.searchSimilarMemories],
      ['twin check', () => memoriesRepo.createUnlessExactDuplicate],
    ])('a hostile thrown value at the %s is rethrown as the ORIGINAL', (_name, mockOf) => {
      it.each([0, 1, 2])('hostile shape #%i: same identity, failed line errorClass Unexpected', async (i) => {
        await build();
        const thrown = hostileThrown()[i] as object;
        mockOf().mockImplementation(async () => {
          throw thrown;
        });
        let caught: unknown;
        try {
          await service.save(ctx as any, dto as any);
        } catch (e) {
          caught = e;
        }
        expect(caught).toBe(thrown);
        const l = line();
        expect(l).toMatchObject({ action: 'failed', reason: 'save_unexpected_error', errorClass: 'Unexpected', persisted: false });
      });
    });

    it('a hostile value thrown by the UPDATE write is rethrown as the original', async () => {
      await build({ merged: true });
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-a', title: 'A', content: 'Alpha content', tags: [] });
      resolver.decide.mockResolvedValue(decision({ action: 'UPDATE', targetId: 'mem-a', targetOwned: true }));
      const thrown = hostileThrown()[1] as object;
      memoriesRepo.updateAggregatedLocked.mockImplementation(async () => {
        throw thrown;
      });
      // boxed: awaiting a Proxy would read `.then` on it
      const box = await service.save(ctx as any, dto as any).catch((e: unknown) => ({ e }));
      expect((box as { e: unknown }).e).toBe(thrown);
      expect(line()).toMatchObject({ action: 'failed', errorClass: 'Unexpected', persisted: false });
    });

    // ------------------------------------------------------------ persisted
    it('a failure AFTER the insert says persisted=true; before it, persisted=false', async () => {
      await build({ candidates: [] });
      // the insert committed; building the resolution line then throws
      memoriesRepo.create.mockResolvedValue({
        get id(): string {
          throw new Error('after the write');
        },
        title: dto.title,
        tags: dto.tags,
      });
      await expect(service.save(ctx as any, dto as any)).rejects.toThrow('after the write');
      expect(line()).toMatchObject({ action: 'failed', reason: 'save_unexpected_error', memoryId: null, persisted: true });

      allLogs.length = 0;
      await build();
      embeddingsService.generateEmbedding.mockRejectedValue(new Error('x'));
      await expect(service.save(ctx as any, dto as any)).rejects.toThrow();
      expect(line()).toMatchObject({ action: 'failed', reason: 'embedding_failed', persisted: false });
    });

    it('an UPDATE that committed and then failed building its response says persisted=true', async () => {
      await build({ merged: true });
      memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-a', title: 'A', content: 'Alpha content', tags: [] });
      resolver.decide.mockResolvedValue(decision({ action: 'UPDATE', targetId: 'mem-a', targetOwned: true }));
      memoriesRepo.updateAggregatedLocked.mockResolvedValue({
        kind: 'updated',
        row: { title: 'A', sector: 'knowledge', scope: 'personal', created_at: new Date() },
        updated: {
          title: 'A',
          get content(): string {
            throw new Error('after the commit');
          },
          tags: [],
          updated_at: new Date(),
          vectorWritten: true,
        },
      });
      await expect(service.save(ctx as any, dto as any)).rejects.toThrow('after the commit');
      expect(line()).toMatchObject({ action: 'failed', reason: 'save_unexpected_error', persisted: true });
    });

    it('a throw AFTER the resolution line was emitted: exactly one line, error rethrown unchanged', async () => {
      await build({ candidates: [] });
      const boom = new Error('after the line');
      memoriesRepo.create.mockResolvedValue({
        id: 'mem-new',
        title: dto.title,
        tags: dto.tags,
        // read when the response is built, AFTER the line went out
        get created_at(): Date {
          throw boom;
        },
      });
      const caught = await service.save(ctx as any, dto as any).catch((e: unknown) => e);
      expect(caught).toBe(boom);
      expect(resolutionLines()).toHaveLength(1);
      expect(line()).toMatchObject({ action: 'created', memoryId: 'mem-new' });
    });

    it('persisted appears on failed lines only', async () => {
      await build();
      await service.save(ctx as any, dto as any);
      expect(line().persisted).toBeUndefined();
    });

    // ----------------------------------------------------------- aggregates
    it('accumulates cost per tenant and team across saves and resets at UTC midnight', async () => {
      await build({ merged: true });
      const costly = (usd: number) =>
        resolver.decide.mockImplementation(async (_i: unknown, o: any) => {
          o.onCall(llmSample({ costUsd: usd }));
          return decision();
        });
      costly(0.5);
      await service.save(ctx as any, dto as any);
      allLogs.length = 0;
      costly(0.25);
      await service.save({ ...ctx, activeTeamId: 'team-2', teamIds: ['team-2'] } as any, dto as any);
      let l = line();
      expect(l.costAggregate).toEqual({
        day: '2026-10-10',
        tenant: { id: TENANT, dayUsd: 0.75 },
        team: { id: 'team-2', dayUsd: 0.25 },
      });
      allLogs.length = 0;
      jest.setSystemTime(Date.UTC(2026, 9, 11, 0, 0, 1));
      costly(0.1);
      await service.save(ctx as any, dto as any);
      l = line();
      expect(l.costAggregate).toEqual({
        day: '2026-10-11',
        tenant: { id: TENANT, dayUsd: 0.1 },
        team: { id: TEAM, dayUsd: 0.1 },
      });
    });

    // ------------------------------------------------------------ redaction
    it('hostile model/provider/finishReason from an adapter are sanitized; the line stays one safe JSON line', async () => {
      await build({ merged: true });
      sectorCalls(null);
      resolver.decide.mockImplementation(async (_i: unknown, o: any) => {
        o.onCall(
          llmSample({
            requestedModel: `m"\n{"event":"forged","c":"${SECRET}"}`,
            servedModel: `served by ${SECRET}`,
            servedProvider: `p\r\n${SECRET}`,
            finishReason: `stop"}${SECRET}`,
            usage: { inputTokens: `${SECRET}`, outputTokens: 1e30, reasoningTokens: -1, totalTokens: Number.NaN },
            costUsd: Number.POSITIVE_INFINITY,
          }),
        );
        return decision();
      });
      await service.save(ctx as any, dto as any);
      const raw = resolutionLines()[0];
      expect(raw).not.toContain(SECRET);
      expect(raw).not.toContain('\n');
      expect(raw).not.toContain('forged');
      const step = stepOf(JSON.parse(raw), 'resolver');
      expect(step).toMatchObject({
        requestedModel: 'invalid',
        servedModel: 'invalid',
        servedProvider: 'invalid',
        finishReason: 'other',
        costUsd: null,
        tokens: { input: null, output: 1000000000, reasoning: null, total: null },
      });
    });

    it('no title, content or tag reaches ANY log call on any outcome', async () => {
      const forbidden = [dto.title, SECRET, ...dto.tags, 'Alpha content'];
      const run = async (setup: () => void) => {
        allLogs.length = 0;
        await build({ merged: true });
        setup();
        await service.save(ctx as any, dto as any).catch(() => undefined);
        const text = allLogs.join('\n');
        for (const f of forbidden) expect(text).not.toContain(f);
        expect(resolutionLines().length).toBeGreaterThanOrEqual(1);
      };
      await run(() => undefined);
      await run(() => resolver.decide.mockResolvedValue(decision({ action: 'NOOP', targetId: 'mem-a', targetOwned: true })));
      await run(() => resolver.decide.mockResolvedValue(decision({ action: 'SUPERSEDE', targetId: 'mem-a', targetOwned: true })));
      await run(() => {
        memoriesRepo.createUnlessExactDuplicate.mockResolvedValue({ memory: { id: 'mem-twin', title: dto.title }, deduplicated: true });
      });
      await run(() => embeddingsService.generateEmbedding.mockRejectedValue(new Error(SECRET)));
      await run(() => resolver.decide.mockImplementation(async () => { throw new Error(`${SECRET} ${dto.title}`); }));
    });
  });

  // ----------------------------------------------------- real services path
  describe('hostile upstream failure at each step never reaches a log call', () => {
    const PROMPT = 'PROMPT-FRAGMENT-You are a memory conflict resolver';
    const TOKEN = 'sk-FAKE-TOKEN-abcdef0123456789';
    const FORBIDDEN = [SECRET, PROMPT, TOKEN];
    const hostile = (status = 500) =>
      Object.assign(new Error(`[Gen Error]: {"error":{"message":"content=${SECRET} prompt=${PROMPT}","key":"${TOKEN}"}}`), {
        status,
        statusText: SECRET,
        response: { body: `${SECRET} ${PROMPT} ${TOKEN}` },
      });
    let lines: string[];
    let spies: jest.SpyInstance[];

    beforeEach(() => {
      lines = [];
      spies = (['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const).map((m) =>
        jest.spyOn(Logger.prototype, m).mockImplementation(((...args: unknown[]) => {
          lines.push(args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : String(a))).join(' '));
        }) as never),
      );
    });
    afterEach(() => spies.forEach((s) => s.mockRestore()));

    async function build(over: {
      llm: ReturnType<typeof createFakeLlmPort>;
      embeddings?: unknown;
      memoriesRepo?: Record<string, unknown>;
      relationsRepo?: unknown;
    }) {
      const memoriesRepo = {
        createUnlessExactDuplicate: jest.fn().mockResolvedValue({
          memory: { id: 'mem-new', title: 'T', tags: [], created_at: new Date(), updated_at: new Date() },
          deduplicated: false,
        }),
        getOwned: jest.fn().mockResolvedValue(null),
        findManyByIdsScoped: jest.fn().mockResolvedValue([]),
        invalidate: jest.fn().mockResolvedValue(1),
        ...over.memoriesRepo,
      };
      const prisma = { $transaction: jest.fn(async (cb: any) => cb({})) };
      const relationsRepo = over.relationsRepo ?? { createMany: jest.fn().mockResolvedValue(1) };
      const module = await Test.createTestingModule({
        providers: [
          SmartMemoryService,
          ConflictResolverService,
          SectorClassifierService,
          RelationClassifierService,
          { provide: LLM_PORT, useValue: over.llm },
          { provide: MemorySkillLinkService, useValue: { autoLinkSkills: jest.fn().mockResolvedValue(0) } },
          { provide: MemoriesRepository, useValue: memoriesRepo },
          { provide: MemoryRelationsRepository, useValue: relationsRepo },
          { provide: PrismaService, useValue: prisma },
          {
            provide: EmbeddingsService,
            useValue: over.embeddings ?? {
              generateDocumentEmbedding: jest.fn().mockResolvedValue([0.1]),
              formatEmbeddingForPg: jest.fn().mockReturnValue('[0.1]'),
            },
          },
          {
            provide: EmbeddingsRepository,
            useValue: {
              searchSimilarMemories: jest.fn().mockResolvedValue([{ id: 'a', title: 'A', content: 'x', similarity: 0.8, scope: 'personal' }]),
              updateMemoryEmbedding: jest.fn().mockResolvedValue(undefined),
            },
          },
          { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(undefined) } },
          { provide: RerankerService, useValue: { rerank: jest.fn() } },
        ],
      }).compile();
      return module.get(SmartMemoryService);
    }
    const clean = () => {
      const text = lines.join('\n');
      for (const f of FORBIDDEN) expect(text).not.toContain(f);
    };
    const saveDto = { title: 'T', content: SECRET, tags: [] as string[] };
    const resolution = () => lines.filter((l) => l.includes('memory_save_resolution')).map((l) => JSON.parse(l));


    // ------------------------------------------------ REAL services, success
    describe('real resolver, relation and sector services report their port results', () => {
      const result = (data: unknown, tag: string, usage: Record<string, number>, costUsd: number | null) => ({
        data,
        usage,
        costUsd,
        requestedModel: `req/${tag}`,
        servedModel: `srv/${tag}`,
        servedProvider: `prov-${tag}`,
        finishReason: 'stop',
        durationMs: 5,
      });
      const bySector = result({ sector: 'decisions', confidence: 0.9 }, 'sector', { inputTokens: 10, outputTokens: 2, reasoningTokens: 1, totalTokens: 13 }, 0.001);
      const byLegacy = result({ action: 'ADD', confidence: 0.9, reason: 'new fact' }, 'resolver', { inputTokens: 200, outputTokens: 20, reasoningTokens: 5, totalTokens: 225 }, 0.002);
      const byRelations = result([], 'relations', { inputTokens: 300, outputTokens: 30, reasoningTokens: 0, totalTokens: 330 }, 0.003);
      // D-36: a served model that differs from the requested one is rejected
      const byMerged = {
        ...result(
          { action: 'ADD', targetIndex: null, confidence: 0.9, relations: [{ index: 1, relationType: 'none' }] },
          'merged',
          { inputTokens: 400, outputTokens: 40, reasoningTokens: 8, totalTokens: 448 },
          0.004,
        ),
        servedModel: 'req/merged',
      };
      const flat = (tag: string, usage: Record<string, number>, cost: number) => ({
        requestedModel: `req/${tag}`,
        servedModel: `srv/${tag}`,
        servedProvider: `prov-${tag}`,
        tokens: {
          input: usage.inputTokens,
          output: usage.outputTokens,
          reasoning: usage.reasoningTokens,
          total: usage.totalTokens,
        },
        costUsd: cost,
        finishReason: 'stop',
      });

      it('legacy path: resolver, relations and sector steps carry exactly the port usage, cost and models; totals sum them', async () => {
        const llm = createFakeLlmPort();
        llm.generateJson.mockImplementation(async (task: string) => {
          if (task === 'sector_classification') return bySector;
          if (task === 'conflict_resolution') return byLegacy;
          if (task === 'relation_classification') return byRelations;
          throw new Error(`unexpected task ${task}`);
        });
        const service = await build({ llm });
        const res = await service.save(ctx as any, { ...saveDto } as any);
        expect(res.action).toBe('created');
        const l = resolution()[0];
        const step = (n: string) => l.steps.find((x: any) => x.step === n);
        expect(step('sector')).toMatchObject({ outcome: 'ok', ...flat('sector', { inputTokens: 10, outputTokens: 2, reasoningTokens: 1, totalTokens: 13 }, 0.001) });
        expect(step('resolver')).toMatchObject({ outcome: 'ok', ...flat('resolver', { inputTokens: 200, outputTokens: 20, reasoningTokens: 5, totalTokens: 225 }, 0.002) });
        expect(step('relations')).toMatchObject({ outcome: 'ok', ...flat('relations', { inputTokens: 300, outputTokens: 30, reasoningTokens: 0, totalTokens: 330 }, 0.003) });
        expect(l.totals).toMatchObject({ inputTokens: 510, outputTokens: 52, reasoningTokens: 6, costUsd: 0.006 });
        clean();
      });

      it('merged path: the resolver step carries the merged decision usage, cost and models', async () => {
        const llm = createFakeLlmPort();
        llm.generateJson.mockImplementation(async (task: string) => {
          if (task === 'sector_classification') return bySector;
          if (task === 'merged_decision') return byMerged;
          throw new Error(`unexpected task ${task}`);
        });
        const service = await build({ llm });
        (service as any).mergedDecisionEnabled = true;
        const res = await service.save(ctx as any, { ...saveDto } as any);
        expect(res.action).toBe('created');
        const l = resolution()[0];
        expect(l.steps.find((x: any) => x.step === 'resolver')).toMatchObject({
          outcome: 'ok',
          ...flat('merged', { inputTokens: 400, outputTokens: 40, reasoningTokens: 8, totalTokens: 448 }, 0.004),
          servedModel: 'req/merged',
        });
        expect(l.totals).toMatchObject({ inputTokens: 410, outputTokens: 42, reasoningTokens: 9, costUsd: 0.005 });
        clean();
      });
    });

    it('embedding failure (503)', async () => {
      const llm = createFakeLlmPort();
      const service = await build({
        llm,
        embeddings: {
          generateDocumentEmbedding: jest.fn().mockRejectedValue(hostile()),
          formatEmbeddingForPg: jest.fn(),
        },
      });
      const thrown = await service.save(ctx as any, saveDto as any).catch((e: unknown) => e);
      expect(thrown).toBeInstanceOf(ServiceUnavailableException);
      expect(resolution()).toHaveLength(1);
      expect(resolution()[0]).toMatchObject({ action: 'failed', reason: 'embedding_failed' });
      clean();
    });

    it('resolver failure (legacy path), sector failure and relations failure all in one save', async () => {
      const llm = createFakeLlmPort();
      llm.generateJson.mockRejectedValue(hostile());
      const service = await build({ llm });
      const res = await service.save(ctx as any, { ...saveDto } as any);
      expect(res.action).toBe('created');
      const l = resolution();
      expect(l).toHaveLength(1);
      const byStep = Object.fromEntries(l[0].steps.map((s: any) => [s.step, s]));
      expect(byStep.sector).toMatchObject({ outcome: 'degraded', errorClass: 'Unexpected' });
      expect(byStep.resolver).toMatchObject({ outcome: 'degraded', errorClass: 'Unexpected' });
      expect(byStep.relations).toMatchObject({ outcome: 'degraded', errorClass: 'Unexpected' });
      clean();
    });

    it('LlmError kinds ride as closed error classes (port failure, 429)', async () => {
      const llm = createFakeLlmPort();
      llm.generateJson.mockRejectedValue(new LlmError('RateLimited', { httpStatus: 429 }));
      const service = await build({ llm });
      await service.save(ctx as any, { ...saveDto } as any);
      const l = resolution()[0];
      expect(l.steps.find((s: any) => s.step === 'resolver')).toMatchObject({ outcome: 'degraded', errorClass: 'RateLimited' });
      clean();
    });

    it('merged path resolver failure', async () => {
      const llm = createFakeLlmPort();
      llm.generateJson.mockRejectedValue(hostile(429));
      const service = await build({ llm });
      (service as any).mergedDecisionEnabled = true;
      await service.save(ctx as any, { ...saveDto, sector: 'knowledge' } as any);
      const l = resolution()[0];
      expect(l.reason).toBe('merged_llm_unexpected');
      expect(l.steps.find((s: any) => s.step === 'resolver')).toMatchObject({ outcome: 'degraded' });
      clean();
    });

    it('twin check failure', async () => {
      const llm = createFakeLlmPort();
      llm.generateJson.mockImplementation(async () => llmResultFromText('{"action":"ADD","confidence":1}'));
      const service = await build({
        llm,
        memoriesRepo: { createUnlessExactDuplicate: jest.fn().mockRejectedValue(hostile()) },
      });
      await expect(service.save(ctx as any, { ...saveDto, sector: 'knowledge' } as any)).rejects.toThrow();
      const l = resolution();
      expect(l).toHaveLength(1);
      expect(l[0]).toMatchObject({ action: 'failed', reason: 'save_unexpected_error', errorClass: 'Unexpected' });
      expect(l[0].steps.find((s: any) => s.step === 'twin_check')).toMatchObject({ outcome: 'failed' });
      clean();
    });
  });
});
