/**
 * ALY-37.6: SmartMemoryService.save() on the merged decision path
 * (MEMORY_SAVE_MERGED_DECISION=true). One decide() call replaces the resolver
 * and the relation classifier; relations are persisted AFTER the new row.
 */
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

const userId = 'user-1';
const ctx = { userId, activeTeamId: null as string | null, tenantId: 'tenant-1', teamIds: [] as string[] };
const dto = { title: 'Memory Title', content: 'Memory content', tags: ['tag-1'] };
const similar = [
  { id: 'mem-a', title: 'A', content: 'Alpha content', similarity: 0.85 },
  { id: 'mem-b', title: 'B', content: 'Beta content', similarity: 0.7 },
];

const add = (over: Record<string, unknown> = {}) => ({
  action: 'ADD',
  targetId: null,
  confidence: 0.9,
  relations: [] as Array<{ candidateId: string; type: string }>,
  source: 'llm',
  ...over,
});

describe('SmartMemoryService.save() merged decision path (ALY-37.6)', () => {
  let service: SmartMemoryService;
  let memoriesRepo: any;
  let classifier: { classifyAndLink: jest.Mock; linkDecided: jest.Mock };
  let resolver: { resolve: jest.Mock; decide: jest.Mock };
  let embeddingsRepo: any;
  let logSpy: jest.SpyInstance;

  async function build(flag: unknown) {
    memoriesRepo = {
      create: jest.fn().mockResolvedValue({ id: 'mem-new', title: dto.title, tags: dto.tags }),
      createUnlessExactDuplicate: jest.fn(async (u: string, data: any, _vector?: unknown, _teams?: unknown, opts?: any) => {
        // ALY-342 AC-22, as the real one: a replacement is a step of the insert transaction, and undoes it when it fails.
        if (opts?.replace) {
          return (service as any).prisma.$transaction(async (tx: unknown) => {
            const replaced = (await memoriesRepo.invalidate(tx, u, data.tenant_id, opts.replace.targetId, 'mem-new')) === 1;
            const memory = await memoriesRepo.create(u, 'tenant-1', data);
            await opts.replace.afterInsert(tx, memory.id, replaced);
            return { memory, deduplicated: false };
          });
        }
        return { memory: await memoriesRepo.create(u, 'tenant-1', data), deduplicated: false };
      }),
      getOwned: jest.fn(),
      getOwnedEmbeddingState: jest.fn().mockResolvedValue(null),
      findManyByIdsScoped: jest
        .fn()
        .mockImplementation(async (ids: string[], u: string) => ids.map((id) => ({ id, user_id: u }))),
      invalidate: jest.fn().mockResolvedValue(1),
      updateAggregatedLocked: jest.fn(),
    };
    classifier = {
      classifyAndLink: jest.fn().mockResolvedValue([]),
      linkDecided: jest.fn().mockResolvedValue([]),
    };
    resolver = {
      resolve: jest.fn().mockResolvedValue({ action: 'ADD', confidence: 1, source: 'fallback' }),
      decide: jest.fn().mockResolvedValue(add()),
    };
    embeddingsRepo = {
      searchSimilarMemories: jest.fn().mockResolvedValue(similar),
      updateMemoryEmbedding: jest.fn(),
    };
    const embeddingsService = {
      generateDocumentEmbedding: jest.fn().mockResolvedValue([0.1, 0.2, 0.3]),
      formatEmbeddingForPg: jest.fn().mockReturnValue('[0.1,0.2,0.3]'),
    };
    const module = await Test.createTestingModule({
      providers: [
        SmartMemoryService,
        { provide: MemoriesRepository, useValue: memoriesRepo },
        { provide: MemoryRelationsRepository, useValue: { createMany: jest.fn(), findOutgoing: jest.fn() } },
        { provide: RelationClassifierService, useValue: classifier },
        { provide: ConflictResolverService, useValue: resolver },
        {
          provide: PrismaService,
          useValue: { $transaction: jest.fn(async (cb: any) => cb({ __tx: true })) },
        },
        {
          provide: SectorClassifierService,
          useValue: {
            classifySector: jest.fn().mockResolvedValue({ sector: 'knowledge', confidence: 0, source: 'fallback' }),
          },
        },
        { provide: EmbeddingsService, useValue: embeddingsService },
        { provide: EmbeddingsRepository, useValue: embeddingsRepo },
        {
          provide: MemorySkillLinkService,
          useValue: { autoLinkSkills: jest.fn().mockResolvedValue(0) },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((k: string) => (k === 'MEMORY_SAVE_MERGED_DECISION' ? flag : undefined)),
          },
        },
        { provide: RerankerService, useValue: { rerank: jest.fn() } },
        { provide: MemoryAccessQueueService, useValue: { record: jest.fn() } },
      ],
    }).compile();
    service = module.get(SmartMemoryService);
    logSpy = jest.spyOn((service as any).logger, 'log');
  }

  const resolutionLog = () => {
    const raw = logSpy.mock.calls.map((c) => c[0]).find((m) => String(m).includes('memory_save_resolution'));
    return raw ? JSON.parse(raw) : undefined;
  };

  it.each([['1'], ['yes'], ['on']])('flag %p fails the boot (only true/false or unset)', async (flag) => {
    await expect(build(flag)).rejects.toThrow(/MEMORY_SAVE_MERGED_DECISION/);
  });

  it.each([[undefined], [false], ['false'], ['FALSE'], ['']])(
    'flag %p keeps the legacy resolver + classifier path',
    async (flag) => {
      await build(flag);
      await service.save(ctx as any, dto as any);
      expect(resolver.resolve).toHaveBeenCalledTimes(1);
      expect(resolver.decide).not.toHaveBeenCalled();
      expect(classifier.classifyAndLink).toHaveBeenCalledTimes(1);
      expect(classifier.linkDecided).not.toHaveBeenCalled();
    },
  );

  it.each([[true], ['true']])('flag %p issues one decide() and no classifier call', async (flag) => {
    await build(flag);
    const res = await service.save(ctx as any, dto as any);
    expect(resolver.decide).toHaveBeenCalledTimes(1);
    expect(resolver.resolve).not.toHaveBeenCalled();
    expect(classifier.classifyAndLink).not.toHaveBeenCalled();
    expect(res.action).toBe('created');
  });

  it('passes tenantId and userId (ids only) as the call context of decide()', async () => {
    await build(true);
    await service.save(ctx as any, dto as any);
    const [input, opts] = resolver.decide.mock.calls[0];
    // ALY-37.7 adds the remaining-deadline timeout and the abort signal.
    expect(opts.context).toEqual({ tenantId: 'tenant-1', userId });
    expect(opts.signal).toBeInstanceOf(AbortSignal);
    expect(opts.timeoutMs).toBeGreaterThan(0);
    expect(JSON.stringify(opts.context)).not.toContain(dto.content);
    expect(input.similar.map((c: any) => c.id)).toEqual(['mem-a', 'mem-b']);
  });

  it('no candidates: no LLM call at all', async () => {
    await build(true);
    embeddingsRepo.searchSimilarMemories.mockResolvedValue([]);
    const res = await service.save(ctx as any, dto as any);
    expect(resolver.decide).not.toHaveBeenCalled();
    expect(classifier.linkDecided).not.toHaveBeenCalled();
    expect(res.reason).toBe('No similar memories found');
  });

  it('persists the merged relations AFTER the new row exists, with the response shape unchanged', async () => {
    await build(true);
    resolver.decide.mockResolvedValue(
      add({ relations: [{ candidateId: 'mem-a', type: 'extends' }, { candidateId: 'mem-b', type: 'similar' }] }),
    );
    classifier.linkDecided.mockResolvedValue([
      { targetMemoryId: 'mem-a', targetTitle: 'A', relationType: 'extends', strength: 0.85, reason: 'Classified as extends' },
    ]);
    const res = await service.save(ctx as any, dto as any);

    const createOrder = memoriesRepo.createUnlessExactDuplicate.mock.invocationCallOrder[0];
    const linkOrder = classifier.linkDecided.mock.invocationCallOrder[0];
    expect(linkOrder).toBeGreaterThan(createOrder);
    expect(classifier.linkDecided).toHaveBeenCalledWith(
      expect.objectContaining({
        userId, tenantId: 'tenant-1',
        newMemoryId: 'mem-new',
        maxRelations: 5,
        relations: [
          { candidate: expect.objectContaining({ id: 'mem-a' }), relationType: 'extends' },
          { candidate: expect.objectContaining({ id: 'mem-b' }), relationType: 'similar' },
        ],
      }),
    );
    expect(res).toEqual(
      expect.objectContaining({
        action: 'created',
        memoryId: 'mem-new',
        links: [expect.objectContaining({ targetMemoryId: 'mem-a', relationType: 'extends' })],
        reason: 'Created with 1 memory link',
      }),
    );
  });

  it('a degraded decision creates the memory, writes NO relation and logs the distinct reason (D-38)', async () => {
    await build(true);
    resolver.decide.mockResolvedValue({
      ...add({ confidence: 1, source: 'fallback' }),
      degradeReason: 'merged_llm_timeout',
    });
    const res = await service.save(ctx as any, dto as any);
    expect(res.action).toBe('created');
    expect(res.links).toEqual([]);
    expect(classifier.linkDecided).not.toHaveBeenCalled();
    expect(resolutionLog()).toMatchObject({
      event: 'memory_save_resolution',
      action: 'created',
      reason: 'merged_llm_timeout',
      resolver: { action: 'ADD', source: 'fallback', confidence: 1 },
    });
  });

  it('SUPERSEDE: the target is applied as before and the relations cover the other candidates only', async () => {
    await build(true);
    resolver.decide.mockResolvedValue(
      add({
        action: 'SUPERSEDE',
        targetId: 'mem-a',
        relations: [{ candidateId: 'mem-b', type: 'similar' }],
      }),
    );
    const createMany = (service as any).memoryRelationsRepo.createMany;
    createMany.mockResolvedValue(1);
    const res = await service.save(ctx as any, dto as any);
    expect(res.action).toBe('superseded');
    expect(memoriesRepo.invalidate).toHaveBeenCalledWith({ __tx: true }, userId, 'tenant-1', 'mem-a', 'mem-new');
    expect(classifier.linkDecided).toHaveBeenCalledWith(
      expect.objectContaining({
        maxRelations: 4,
        relations: [{ candidate: expect.objectContaining({ id: 'mem-b' }), relationType: 'similar' }],
      }),
    );
  });

  it('a relation toward the handled target is never persisted twice', async () => {
    await build(true);
    resolver.decide.mockResolvedValue(
      add({
        action: 'SUPERSEDE',
        targetId: 'mem-a',
        relations: [{ candidateId: 'mem-a', type: 'similar' }, { candidateId: 'mem-b', type: 'similar' }],
      }),
    );
    (service as any).memoryRelationsRepo.createMany.mockResolvedValue(1);
    await service.save(ctx as any, dto as any);
    const call = classifier.linkDecided.mock.calls[0][0];
    expect(call.relations.map((r: any) => r.candidate.id)).toEqual(['mem-b']);
  });

  it('a failing relation persistence never fails the save', async () => {
    await build(true);
    resolver.decide.mockResolvedValue(add({ relations: [{ candidateId: 'mem-a', type: 'similar' }] }));
    classifier.linkDecided.mockRejectedValue(new Error('db boom'));
    const res = await service.save(ctx as any, dto as any);
    expect(res.action).toBe('created');
    expect(res.links).toEqual([]);
  });

  it('decide() rejecting still ends in a created memory (never throws out of save)', async () => {
    await build(true);
    resolver.decide.mockRejectedValue(new Error('decide boom'));
    const res = await service.save(ctx as any, dto as any);
    expect(res.action).toBe('created');
    expect(classifier.linkDecided).not.toHaveBeenCalled();
  });

  it('a NOOP toward a teammate row whose placement cannot be validated is ADD (ALY-37.7: the join exists)', async () => {
    await build(true);
    memoriesRepo.getOwned.mockResolvedValue(null);
    resolver.decide.mockResolvedValue(
      add({
        action: 'NOOP',
        targetId: 'mem-a',
        targetOwned: false,
        relations: [{ candidateId: 'mem-b', type: 'similar' }],
      }),
    );
    const res = await service.save(ctx as any, dto as any);
    expect(res.action).toBe('created');
    // The classifier mock answers with its tag heuristic: placement unknown.
    expect(resolutionLog()).toMatchObject({ reason: 'merged_noop_placement_unknown' });
    // D-38: the degrade writes no relation and makes no second LLM call.
    expect(classifier.linkDecided).not.toHaveBeenCalled();
    expect(classifier.classifyAndLink).not.toHaveBeenCalled();
    expect(resolver.decide).toHaveBeenCalledTimes(1);
  });

  it('UPDATE degraded at apply time (lock_timeout) writes no relation (D-38)', async () => {
    await build(true);
    memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-a', title: 'A', content: 'Alpha content', tags: [] });
    memoriesRepo.updateAggregatedLocked.mockResolvedValue({ kind: 'lock_timeout' });
    resolver.decide.mockResolvedValue(
      add({ action: 'UPDATE', targetId: 'mem-a', relations: [{ candidateId: 'mem-b', type: 'similar' }] }),
    );
    const res = await service.save(ctx as any, dto as any);
    expect(res.action).toBe('created');
    expect(resolutionLog()).toMatchObject({ reason: 'lock_timeout' });
    expect(classifier.linkDecided).not.toHaveBeenCalled();
    expect(classifier.classifyAndLink).not.toHaveBeenCalled();
  });

  it('UPDATE degraded at apply time (merged_over_cap) writes no relation (D-38)', async () => {
    await build(true);
    memoriesRepo.getOwned.mockResolvedValue({ id: 'mem-a', title: 'A', content: 'Alpha content', tags: [] });
    memoriesRepo.updateAggregatedLocked.mockResolvedValue({
      kind: 'skipped',
      reason: 'over_cap',
      row: { title: 'A' },
    });
    resolver.decide.mockResolvedValue(
      add({ action: 'UPDATE', targetId: 'mem-a', relations: [{ candidateId: 'mem-b', type: 'similar' }] }),
    );
    const res = await service.save(ctx as any, dto as any);
    expect(res.action).toBe('created');
    expect(resolutionLog()).toMatchObject({ reason: 'merged_over_cap' });
    expect(classifier.linkDecided).not.toHaveBeenCalled();
    expect(classifier.classifyAndLink).not.toHaveBeenCalled();
  });

  it('SUPERSEDE whose transaction throws fails the save: nothing is stored and no relation is written (ALY-342 AC-22, D-38)', async () => {
    await build(true);
    (service as any).prisma.$transaction.mockRejectedValue(new Error('tx boom'));
    resolver.decide.mockResolvedValue(
      add({ action: 'SUPERSEDE', targetId: 'mem-a', relations: [{ candidateId: 'mem-b', type: 'similar' }] }),
    );
    await expect(service.save(ctx as any, dto as any)).rejects.toMatchObject({ status: 503, response: { code: 'SAVE_BUSY' } });
    expect(memoriesRepo.create).not.toHaveBeenCalled();
    expect(classifier.linkDecided).not.toHaveBeenCalled();
    expect(classifier.classifyAndLink).not.toHaveBeenCalled();
    expect(resolver.decide).toHaveBeenCalledTimes(1);
  });

  it('SUPERSEDE whose invalidation did not apply (not the saver\'s) writes no relation (D-38)', async () => {
    await build(true);
    memoriesRepo.invalidate.mockResolvedValue(0);
    (service as any).memoryRelationsRepo.createMany.mockResolvedValue(1);
    resolver.decide.mockResolvedValue(
      add({ action: 'SUPERSEDE', targetId: 'mem-a', relations: [{ candidateId: 'mem-b', type: 'similar' }] }),
    );
    const res = await service.save(ctx as any, dto as any);
    expect(res.action).toBe('created');
    expect(resolutionLog()).toMatchObject({ reason: 'target_not_owned' });
    expect(classifier.linkDecided).not.toHaveBeenCalled();
    expect(classifier.classifyAndLink).not.toHaveBeenCalled();
  });

  describe('supersede telemetry (ALY-51.2, AC-02)', () => {
    const rawLine = () =>
      String(logSpy.mock.calls.map((c) => c[0]).find((m) => String(m).includes('memory_save_resolution')));

    const expectNoContent = () => {
      const line = rawLine();
      for (const text of [dto.title, dto.content, 'Alpha content', 'Beta content']) {
        expect(line).not.toContain(text);
      }
    };

    it('an applied supersede logs count 1 and reason applied', async () => {
      await build(true);
      resolver.decide.mockResolvedValue(add({ action: 'SUPERSEDE', targetId: 'mem-a' }));
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('superseded');
      expect(resolutionLog()).toMatchObject({ supersedeCount: 1, supersedeReasons: ['applied'] });
      expectNoContent();
    });

    it('a shrink-guarded supersede logs count 0 and guard_shrink, invalidates nothing', async () => {
      await build(true);
      resolver.decide.mockResolvedValue(add({ degradeReason: 'merged_supersede_shrink_guard' }));
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('created');
      expect(memoriesRepo.invalidate).not.toHaveBeenCalled();
      expect(resolutionLog()).toMatchObject({
        supersedeCount: 0,
        supersedeReasons: ['guard_shrink'],
        reason: 'merged_supersede_shrink_guard',
      });
      expectNoContent();
    });

    it('a target that is not the saver\'s logs count 0 and target_not_owned', async () => {
      await build(true);
      memoriesRepo.invalidate.mockResolvedValue(0);
      resolver.decide.mockResolvedValue(add({ action: 'SUPERSEDE', targetId: 'mem-a' }));
      await service.save(ctx as any, dto as any);
      expect(resolutionLog()).toMatchObject({ supersedeCount: 0, supersedeReasons: ['target_not_owned'] });
      expectNoContent();
    });

    it('a persist failure logs count 0 and persist_failed', async () => {
      await build(true);
      (service as any).prisma.$transaction.mockRejectedValue(new Error('tx boom'));
      resolver.decide.mockResolvedValue(add({ action: 'SUPERSEDE', targetId: 'mem-a' }));
      await expect(service.save(ctx as any, dto as any)).rejects.toMatchObject({ status: 503 });
      expect(resolutionLog()).toMatchObject({ supersedeCount: 0, supersedeReasons: ['persist_failed'] });
      expectNoContent();
    });

    it('legacy path: a guarded resolve() logs guard_shrink with count 0 and invalidates nothing', async () => {
      await build(false);
      resolver.resolve.mockResolvedValue({
        action: 'ADD',
        confidence: 1,
        source: 'llm',
        degradeReason: 'supersede_shrink_guard',
      });
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('created');
      expect(memoriesRepo.invalidate).not.toHaveBeenCalled();
      expect(resolutionLog()).toMatchObject({
        supersedeCount: 0,
        supersedeReasons: ['guard_shrink'],
        reason: 'supersede_shrink_guard',
      });
      expectNoContent();
    });

    it('a classifier supersedes downgraded by the guard is logged as guard_shrink, count 0', async () => {
      await build(false);
      resolver.resolve.mockResolvedValue({ action: 'ADD', confidence: 1, source: 'llm' });
      classifier.classifyAndLink.mockImplementation(async (_input: unknown, opts: any) => {
        opts.onSupersedeGuarded('mem-a');
        return [{ targetMemoryId: 'mem-a', targetTitle: 'A', relationType: 'contradicts', strength: 0.9, reason: 'r' }];
      });
      const res = await service.save(ctx as any, dto as any);
      expect(res.action).toBe('created');
      expect(resolutionLog()).toMatchObject({ supersedeCount: 0, supersedeReasons: ['guard_shrink'] });
      expectNoContent();
    });

    it('a classifier supersedes that invalidated its target counts as applied', async () => {
      await build(false);
      resolver.resolve.mockResolvedValue({ action: 'ADD', confidence: 1, source: 'llm' });
      classifier.classifyAndLink.mockResolvedValue([
        { targetMemoryId: 'mem-a', targetTitle: 'A', relationType: 'supersedes', strength: 0.9, reason: 'r' },
      ]);
      await service.save(ctx as any, dto as any);
      expect(resolutionLog()).toMatchObject({ supersedeCount: 1, supersedeReasons: ['applied'] });
    });

    it('a plain ADD carries no supersede fields', async () => {
      await build(true);
      await service.save(ctx as any, dto as any);
      expect(resolutionLog()).not.toHaveProperty('supersedeCount');
      expect(resolutionLog()).not.toHaveProperty('supersedeReasons');
    });
  });

  it('the exact-duplicate twin check still wins and writes no relation', async () => {
    await build(true);
    memoriesRepo.createUnlessExactDuplicate.mockResolvedValue({
      memory: { id: 'twin', title: dto.title },
      deduplicated: true,
    });
    resolver.decide.mockResolvedValue(add({ relations: [{ candidateId: 'mem-a', type: 'similar' }] }));
    const res = await service.save(ctx as any, dto as any);
    expect(res.action).toBe('noop');
    expect(classifier.linkDecided).not.toHaveBeenCalled();
  });
});
